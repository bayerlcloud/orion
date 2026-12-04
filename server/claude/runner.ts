import { COMPACTAR_PROMPT, contextoFinal } from './compactaNaVolta.js';
import { randomUUID } from 'node:crypto';
import { makePolicyHook, type BackupFn } from './policy.js';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { makeStopMemoriaHook, novoEstadoTurno, registrarToolUse, sessionStartMemoriaHook, type EstadoTurno } from './memoriaGatilhos.js';
import { readFile } from 'node:fs/promises';
import { arquivoDePlano, textoDoPlano } from './planoArquivo.js';
import type { McpServerConfig, Options, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKUserMessage, SdkPluginConfig, SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { dicaMemoria, isolamentoDaSessao, pararScopes, unidadeDaSessao } from './isolamento.js';

/** Evento vivo enviado aos assinantes (SSE) e, quando persistente, gravado no banco. */
export type LiveEvent =
  | { type: 'status'; status: SessionStatus }
  | { type: 'message'; message: SDKMessage }
  | { type: 'partial'; event: unknown }
  /**
   * `toolUseId`: o id real do SDK pro tool_use que gerou este pedido (`opts.toolUseID` do callback
   * `canUseTool`, campo documentado em `sdk.d.ts` — "Unique identifier for this specific tool call
   * within the assistant message"). Investigação de 28/09/2026 (Bayerl: "não é o mesmo padrão do
   * plugin"): esse campo existia no SDK mas era descartado aqui — o `pid` (id do pedido de permissão)
   * é um `randomUUID()` do próprio Orion, sem NENHUMA relação com o id do tool_use, então o mapper
   * nunca conseguia ligar o bloco de ferramenta (que já aparece na timeline assim que o SDK manda o
   * tool_use, status "running"/"executando…") ao pedido de permissão pendente pra ELE — o bloco da
   * ferramenta mostrava "executando…" antes mesmo do usuário aprovar. Ver PARIDADE.md e
   * `applyPendingToolWaitStatus` em web/src/claude/mapper.ts. Opcional: pode faltar em eventos
   * antigos, persistidos antes desta correção.
   */
  | { type: 'permission_request'; id: string; toolName: string; input: Record<string, unknown>; hasSuggestions: boolean; toolUseId?: string }
  | { type: 'permission_resolved'; id: string; decision: Decision; message?: string }
  | { type: 'error'; message: string }
  /**
   * Turno abortado manualmente (botão Parar) — distinto de 'error' de propósito (ver runner.stop()/
   * catch de run()): um erro genuíno do SDK continua emitindo só 'error' com status 'error'; um stop
   * do usuário emite só 'interrupted' com status 'idle', pra não conflitar os dois casos na tela nem
   * nos dados persistidos (bug corrigido em 28/09/2026, ver PARIDADE.md). `partialText`/`partialThinking`
   * é o que já tinha sido gerado no streaming até o abort (acumulado em `run()` a partir dos
   * `stream_event`) — sem isso, o texto parcial se perde pra sempre ao recarregar a página, porque
   * mensagens parciais nunca são persistidas em `claude_events` (só a mensagem completa seria, e ela
   * nunca chega quando o turno é interrompido no meio). `duringTool`: havia um pedido de permissão de
   * ferramenta pendente no momento do stop() — proxy pro que a extensão real distingue lendo o texto
   * literal "[Request interrupted by user for tool use]" (rótulo "Tool interrupted"; ver `Qw` no
   * webview decompilado) — aqui não existe esse sentinela (a interrupção é uma exceção de
   * AbortController, não um bloco de texto do SDK), então usamos o sinal equivalente que já temos.
   */
  | { type: 'interrupted'; message: string; duringTool: boolean; partialText: string; partialThinking: string }
  | { type: 'turn_end'; turns: number; ok: boolean }
  | { type: 'commands'; commands: SlashCommand[] }
  | { type: 'suggestion'; suggestion: string };

/** Tokens do TURNO a partir do result: `usage` (por turno; entrada = input + cache lido + cache criado, a
 * mesma conta do Dash em server/dash/qualidade.ts). `modelUsage` só como fallback: com o processo quente
 * (27/11/2026) ele é o ACUMULADO da sessão, e somá-lo a cada result inflava claude_sessions.*_tokens
 * (uma sessão real: 1,03 M de saída somados por turno em vez dos 28 a 4.513 reais). */
export type UsageResult = { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
export function resultTokens(m: { modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number }>; usage?: UsageResult | null }): { input: number; output: number } {
  const u = m.usage;
  if (u) return { input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0 };
  const mu = Object.values(m.modelUsage ?? {});
  return { input: mu.reduce((a, e) => a + (e.inputTokens ?? 0), 0), output: mu.reduce((a, e) => a + (e.outputTokens ?? 0), 0) };
}

/** Turno que acabou sem nenhum texto final (só ferramentas): o Orion pede uma vez o fechamento por escrito. */
export const CUTUCAO = 'Seu turno terminou sem nenhuma mensagem escrita. Resuma em poucas linhas o que foi feito e o que falta (ou a pergunta que você precisa que a gente responda).';

export type SessionStatus = 'running' | 'waiting' | 'idle' | 'error';
export type Decision = 'allow' | 'allow_always' | 'deny' | 'answer' | 'timeout';

export interface Store {
  appendEvent(sessionId: string, type: string, payload: unknown): Promise<void>;
  updateSession(sessionId: string, patch: {
    status?: SessionStatus; tokens?: { input: number; output: number }; turns?: number; lastError?: string | null; model?: string | null;
    /** Conta ativa e modelo real deste lote de tokens (ver TurnParams.claudeSlot) — grava claude_turn_usage junto do incremento. */
    claudeSlot?: string | null; turnModel?: string | null;
  }): Promise<void>;
  createApproval(a: { id: string; sessionId: string; toolName: string; input: unknown }): Promise<void>;
  decideApproval(id: string, decision: Decision, decidedBy: number | null): Promise<void>;
  /** Há "liberar root" humano nesta sessão dentro do prazo (policy.ts ROOT_LIBERADO_HORAS)? Opcional: sem ele, root sempre pergunta. */
  rootLiberado?(sessionId: string): Promise<boolean>;
}

export type QueryFn = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => Query | AsyncIterable<SDKMessage>;

/** Anexo já salvo em disco pelo endpoint de upload; o runner lê o caminho na hora de montar o prompt. */
export type Attachment = { kind: 'image' | 'file'; media_type: string; name: string; path: string };

/** Prompt de um turno: texto puro (comportamento antigo) ou texto + anexos. */
export type TurnPrompt = string | { text: string; attachments: Attachment[] };

/** Tipos de imagem que o modelo aceita como bloco base64 (Base64ImageSource do SDK). */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];
export type AttachmentImageBlock = { type: 'image'; source: { type: 'base64'; media_type: ImageMediaType; data: string } };

/**
 * Traduz anexos em blocos de conteúdo do SDK. Puro (recebe o leitor por injeção, para teste).
 * Imagens (png/jpeg/webp/gif) viram bloco `image` base64; os demais arquivos viram uma
 * linha anexada ao texto apontando o caminho no servidor (o modelo lê com ferramentas).
 */
export async function attachmentBlocks(
  attachments: Attachment[],
  read: (path: string) => Promise<Buffer> = readFile,
): Promise<{ blocks: AttachmentImageBlock[]; textSuffix: string }> {
  const blocks: AttachmentImageBlock[] = [];
  const notes: string[] = [];
  for (const a of attachments ?? []) {
    const mt = (a.media_type || '').toLowerCase();
    if ((IMAGE_MEDIA_TYPES as readonly string[]).includes(mt)) {
      const buf = await read(a.path);
      blocks.push({ type: 'image', source: { type: 'base64', media_type: mt as ImageMediaType, data: buf.toString('base64') } });
    } else {
      notes.push(`\n\n[arquivo anexado: ${a.name} em ${a.path} — use ferramentas para lê-lo]`);
    }
  }
  return { blocks, textSuffix: notes.join('') };
}

function normalizar(prompt: TurnPrompt): { text: string; attachments: Attachment[] } {
  return typeof prompt === 'string' ? { text: prompt, attachments: [] } : { text: prompt.text, attachments: prompt.attachments ?? [] };
}

/** Aviso único por processo quando o isolamento de cgroup não está disponível. */
let isolamentoAvisado = false;

/** Mensagem do usuário para o SDK: texto (com as notas dos arquivos) e imagens como blocos. */
async function mensagemUsuario(sessionId: string, text: string, attachments: Attachment[]): Promise<SDKUserMessage> {
  const { blocks, textSuffix } = await attachmentBlocks(attachments);
  const content = blocks.length || textSuffix ? [{ type: 'text', text: text + textSuffix }, ...blocks] : text;
  return { type: 'user', parent_tool_use_id: null, session_id: sessionId, message: { role: 'user', content } } as unknown as SDKUserMessage;
}

export type TurnParams = {
  sessionId: string;
  cwd: string;
  prompt: TurnPrompt;
  isNew: boolean;
  permissionMode: 'default' | 'acceptEdits' | 'plan' | 'auto';
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  systemAppend: string;
  /** Orçamento de tokens do turno (setting claude_task_budget_tokens); ausente = sem limite. */
  taskBudgetTokens?: number;
  env?: Record<string, string>;
  mcpServers?: Record<string, McpServerConfig>;
  /** Composição por pessoa (server/tools/skillPrefs.ts): plugins do catálogo ligados e skills bloqueadas. */
  plugins?: SdkPluginConfig[];
  disallowedTools?: string[];
  /**
   * Output style da sessão (coluna claude_sessions.output_style — ver server/tools/outputStyles.ts
   * e PARIDADE-marketplace.md). Vai pro SDK pela camada de settings de flag (`Options.settings`,
   * equivalente ao `--settings` do CLI), que aceita `outputStyle` — canal DIRETO, sem gambiarra de
   * systemAppend. Ausente = sem estilo (o "default" do CLI).
   */
  outputStyle?: string;
  /** Backup antes de SQL destrutivo aprovado (server/dbBackup.ts); ausente = projeto sem db_url. */
  backupSql?: BackupFn;
  /** Integração por turno (server/integracao/turno.ts): antes do SDK e no fim do turno (ok = terminou sem erro). */
  ganchos?: { antes?: () => Promise<void>; depois?: (ok: boolean) => Promise<void>; publicador?: unknown };
  /** Compactar antes de responder (volta de pausa com contexto grande, ver compactaNaVolta.ts): o runner roda `/compact` primeiro e deixa esta mensagem na fila. */
  compactarAntes?: boolean;
  /** Turno interno do Orion: não ecoa a mensagem na conversa. */
  semEco?: boolean;
  /** Piloto Laya (layaHook.ts), montado em routes/claude.ts (precisa de app.pool, que o Runner não tem). Ausente = sem triagem. */
  layaHook?: HookCallback;
  /** Conta Claude ('a'|'b'|'c'|'d', server/settings.ts) ativa quando este turno foi montado — grava
   * o uso por conta (claude_turn_usage) pra calcular gasto em USD só da chave de API, sem misturar
   * com o uso histórico da conta de login (ver claude/pricing.ts). */
  claudeSlot?: string;
  /** Monta de novo, com a credencial de agora, o pedido de retomada de um turno que morreu por acesso revogado ou vencido. */
  remontar?: () => Promise<TurnParams>;
};

/** Credencial que o processo do CLI recebe no ambiente ao abrir: ele não a troca depois. */
const credencialDe = (env?: Record<string, string>) => `${env?.CLAUDE_CODE_OAUTH_TOKEN ?? ''}|${env?.ANTHROPIC_API_KEY ?? ''}`;
const FALHA_DE_ACESSO = /Failed to authenticate|API Error: 401/;

/**
 * Entrada viva do query() (modo streaming do SDK): mensagem nova durante o turno entra direto no
 * CLI, que a encaixa entre rodadas de ferramenta, igual à extensão do VS Code/Antigravity. Guarda
 * promessas para o push ser síncrono mesmo com anexo ainda sendo lido.
 */
export function canal<T>() {
  const fila: Promise<T>[] = [];
  let acordar: (() => void) | null = null;
  let fechado = false;
  return {
    push(v: Promise<T>) { fila.push(v); acordar?.(); },
    fechar() { fechado = true; acordar?.(); },
    get fechado() { return fechado; },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (fila.length) { yield await fila.shift()!; continue; }
        if (fechado) return;
        await new Promise<void>(r => { acordar = r; });
        acordar = null;
      }
    },
  };
}
type Entrada = ReturnType<typeof canal<SDKUserMessage>>;

type Pending = { resolve: (r: PermissionResult) => void; suggestions?: PermissionUpdate[]; timer: NodeJS.Timeout; toolName: string; toolUseId?: string };

type Live = {
  status: SessionStatus;
  abort: AbortController | null;
  subscribers: Set<(e: LiveEvent) => void>;
  pending: Map<string, Pending>;
  queue: TurnParams[];
  stderr: string[];
  /** Últimos comandos de barra conhecidos (Query.supportedCommands() do SDK) — só em memória, como `pending`; some se o processo reiniciar (mesma limitação já aceita para permissões, ver mapper.ts/foldExpiredPermissions). */
  commands: SlashCommand[];
  /** `stop()` marca aqui se havia pedido(s) de permissão de ferramenta pendente(s) no momento do abort — lido uma única vez pelo catch de `run()` (evento 'interrupted') e resetado em seguida. */
  stopHadPendingTool: boolean;
  /**
   * A Query viva do turno atual — só existe entre o `queryFn(...)` de `run()` e o `finally` que a
   * fecha (null quando a sessão está ociosa entre turnos). Guardada aqui (e não só na variável local
   * `q` de dentro de `run()`, que já é usada pra `supportedCommands()` fire-and-forget) pra que
   * `setPermissionModeLive`/`setModelLive`/`setEffortLive` — chamados por uma rota HTTP a qualquer
   * momento, fora do `for await` do turno — consigam achar a Query certa. Mesma vida útil em memória
   * de `pending`/`commands`: some se o processo reiniciar (aceito, mesma limitação já documentada
   * pra permissões pendentes).
   */
  query: Query | null;
  /** Contexto (tokens) na última chamada do último turno e se a sugestão de próxima mensagem está pausada neste processo (ajustarSugestao). */
  ultCtx?: number; sugPausada?: boolean;
  /** Entrada viva do turno atual (null entre turnos); startTurn empurra aqui em vez de enfileirar. */
  entrada: Entrada | null;
  /** Estado do turno para os gatilhos de memória (memoriaGatilhos.ts): textos humanos e se a tool de memória rodou. */
  turno: EstadoTurno | null;
  /** Último arquivo de plano (~/.claude/plans/*.md) que o Claude escreveu nesta sessão: vai junto no pedido de ExitPlanMode. */
  planFile?: { file: string; text?: string };
  /** Estado do processo quente (um query() vivo atendendo vários turnos) — null sem processo. Ver Ciclo/run(). */
  ciclo: Ciclo | null;
};

/**
 * Processo quente (12/11/2026): antes cada mensagem subia um `claude` novo com --resume (2,8 s de
 * partida, reconexão dos MCPs, releitura do histórico, cache de prompt recriado). Agora o query()
 * fica vivo depois do result: a próxima mensagem entra pela mesma entrada e o CLI responde na hora.
 * O processo só fecha quando fica ocioso por `quenteMs` (ORION_PROCESSO_QUENTE_MS, padrão 10 min),
 * quando passa do teto de ociosos (`maxQuentes`, ORION_PROCESSOS_QUENTES_MAX, padrão 4 — fecha o
 * mais antigo), no Parar, ou no restart do serviço. Com quenteMs <= 0 volta ao comportamento antigo
 * (processo por turno) — é assim que os testes antigos de runner.test.ts rodam.
 * Um Ciclo = um processo; os campos de turno são zerados a cada turno (iniciarTurnoQuente).
 */
type Ciclo = {
  p: TurnParams;
  text: string;
  /** Objeto ÚNICO por processo (os hooks do SDK o capturam por closure): zerado com Object.assign a cada turno. */
  turno: EstadoTurno;
  emTurno: boolean;
  ok: boolean; turns: number; tokens?: { input: number; output: number }; semTexto: boolean; sucesso: boolean;
  /** Fim anormal do turno (catch de run()): 'interrupted' vira status idle, 'error' vira status error. */
  fim: null | { tipo: 'interrupted' | 'error'; msg: string };
  partialText: string; partialThinking: string;
  tarefasFundo: number;
  /** Id real do modelo que respondeu (de `system`/`init`, ver `m.model`) — usado pra precificar o uso por conta (claude/pricing.ts). */
  modelReal?: string;
  quenteTimer: NodeJS.Timeout | null;
  /** Ver credencialDe: processo com credencial diferente da do turno novo não é reaproveitado. */
  credencial: string;
  substituido?: boolean;
  rearmarWatchdog: () => void;
  pararWatchdog: () => void;
  /** O que o processo tem aplicado agora (opções do 1º turno + setters ao vivo): turno novo com valor diferente chama o control method. */
  aplicado: { permissionMode: TurnParams['permissionMode']; model?: string; effort?: TurnParams['effort']; outputStyle?: string };
};

/**
 * Semáforo simples: trava a quantidade de turnos (processos `claude` filhos) rodando ao mesmo tempo.
 * Sem isso, N sessões mandando mensagem junto sobem N processos de ~400 MB + MCPs cada, de uma vez
 * (achado da investigação de 12/11/2026: 9 GB de RSS, swap cheio, painel travando pra todo mundo).
 * O excedente só espera a vez — nenhum turno é recusado, só atrasado.
 */
class Semaforo {
  private emUso = 0;
  private fila: (() => void)[] = [];
  constructor(private limite: number) {}
  async pegar(): Promise<void> {
    if (this.emUso < this.limite) { this.emUso++; return; }
    await new Promise<void>((r) => this.fila.push(r));
    this.emUso++;
  }
  soltar(): void {
    this.emUso--;
    this.fila.shift()?.();
  }
}

/**
 * Sem nenhum evento do SDK por este tempo, o turno está travado (achado de 12/11/2026: subagente em
 * background que nunca termina, ou qualquer outro jeito do CLI emperrar, segurava a sessão em
 * 'running' pra sempre — só o botão Parar resolvia). Generoso de propósito: uma ferramenta única bem
 * lenta (build, clone grande) não emite mensagem nenhuma enquanto roda, então o valor não pode ser
 * curto a ponto de interromper trabalho real em andamento.
 */
const TURNO_OCIOSO_MS_PADRAO = 45 * 60_000;

export class Runner {
  private live = new Map<string, Live>();
  private globais = new Set<(sessionId: string, e: LiveEvent) => void>();
  private semaforo: Semaforo;
  private turnoOciosoMs: number;
  private quenteMs: number;
  private maxQuentes: number;
  /** Processos quentes OCIOSOS (sem turno), por sessão: pra fechar o mais antigo quando passa do teto. */
  private quentes = new Map<string, { desde: number; fechar: () => void }>();
  /** Serviço saindo (deploy/restart): o fim dos processos não é erro de turno. Ver encerrar(). */
  private encerrando = false;
  constructor(private deps: { queryFn: QueryFn; store: Store; permissionTimeoutMs?: number; log?: (msg: string) => void; maxTurnosConcorrentes?: number; turnoOciosoMs?: number; quenteMs?: number; maxQuentes?: number; /** Parar/watchdog: derruba o scope da sessão (filhos órfãos do claude). Injetável nos testes. */ pararScope?: (sessionId: string, env: Record<string, string>) => void }) {
    this.semaforo = new Semaforo(deps.maxTurnosConcorrentes ?? 3);
    this.turnoOciosoMs = deps.turnoOciosoMs ?? TURNO_OCIOSO_MS_PADRAO;
    const envNum = (k: string, dflt: number) => { const v = Number(process.env[k]); return Number.isFinite(v) && process.env[k] !== undefined ? v : dflt; };
    this.quenteMs = deps.quenteMs ?? envNum('ORION_PROCESSO_QUENTE_MS', 10 * 60_000);
    this.maxQuentes = deps.maxQuentes ?? envNum('ORION_PROCESSOS_QUENTES_MAX', 4);
  }

  /** Quantos processos quentes ociosos existem agora (observabilidade/testes). */
  quentesOciosos(): number { return this.quentes.size; }

  /**
   * Sugestão de próxima mensagem (a dica Tab) relê o histórico inteiro a cada fim de turno, e só ~10% são usadas
   * (140 de 1.413 em 6 dias, 02/12/2026). Em sessão grande ela custa de US$0,05 a US$0,20 cada: pausa a partir de
   * SUGESTAO_CTX_MAX tokens de contexto (ORION_SUGESTAO_CTX_MAX; 0 = sem pausa) e volta sozinha quando a sessão encolhe
   * (compactação). O estado é por processo do CLI: processo novo começa despausado, então reaplica a cada spawn/turno.
   */
  private async ajustarSugestao(l: Live): Promise<void> {
    const q = l.query as unknown as { setPromptSuggestionsPaused?: (p: boolean) => Promise<void> } | null;
    const e = process.env.ORION_SUGESTAO_CTX_MAX; const max = e !== undefined && Number.isFinite(Number(e)) ? Number(e) : 150_000;
    const pausar = max > 0 && (l.ultCtx ?? 0) >= max;
    if (!q?.setPromptSuggestionsPaused || (l.sugPausada ?? false) === pausar) return;
    try { await q.setPromptSuggestionsPaused(pausar); l.sugPausada = pausar; } catch { /* CLI sem o comando: segue gerando */ }
  }

  private get(id: string): Live {
    let l = this.live.get(id);
    if (!l) { l = { status: 'idle', abort: null, subscribers: new Set(), pending: new Map(), queue: [], stderr: [], commands: [], stopHadPendingTool: false, query: null, entrada: null, turno: null, ciclo: null }; this.live.set(id, l); }
    return l;
  }

  status(id: string): SessionStatus { return this.live.get(id)?.status ?? 'idle'; }
  pendingPermissions(id: string): { id: string; toolName: string }[] {
    return [...(this.live.get(id)?.pending ?? new Map()).entries()].map(([pid, p]) => ({ id: pid, toolName: p.toolName }));
  }
  /** Comandos de barra reais da sessão, do último `Query.supportedCommands()` (ou push `commands_changed`) que chegou — [] antes do primeiro turno rodar neste processo. */
  commandsFor(id: string): SlashCommand[] { return this.live.get(id)?.commands ?? []; }
  /** Sessões com estado em memória neste processo: hello do stream global do orion-runner (plano B1, T3). */
  vivas(): { id: string; status: SessionStatus; pending: { id: string; toolName: string }[] }[] {
    return [...this.live.keys()].map(id => ({ id, status: this.status(id), pending: this.pendingPermissions(id) }));
  }

  /**
   * Troca o modo de permissão AO VIVO, sem esperar a próxima mensagem — bug real reportado pelo
   * Bayerl em 28/09/2026 (sessão c4380a41-d263-408e-9543-4be08d1aea01, confirmado ao vivo no
   * Postgres de produção, read-only: `status: 'waiting'`, `permission_mode: 'acceptEdits'`, com um
   * `permission_request` pendente — a UI mostrava "Auto" selecionado, mas o Postgres nunca via a
   * troca, porque `onMode` só atualizava `useState` local em `ClaudePage.tsx`; o valor novo só seria
   * mandado ao servidor no PRÓXIMO `create`/`send`). Usa `Query.setPermissionMode()` do SDK — control
   * method que existe exatamente pra isso (`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`);
   * a extensão real faz o mesmo (webview decompilado: o `onSelect` do menu de modo chama
   * `connection.setPermissionMode(...)` na hora, nunca espera a próxima mensagem).
   *
   * Sem Query viva agora (sessão ociosa entre turnos, ou nunca rodou neste processo): não há o que
   * aplicar aqui — devolve `false` sem lançar. A rota (`server/routes/claude.ts`) sempre persiste o
   * modo novo no Postgres primeiro, então o PRÓXIMO turno já nasce certo de qualquer forma (mesmo
   * comportamento de antes desta correção, preservado). Mesma checagem defensiva de
   * `typeof === 'function'` já usada acima pra `supportedCommands()`: um fake de teste "burro" (ou
   * uma versão do CLI que não tenha esse control method) não deve derrubar o runner.
   *
   * @returns `true` quando havia uma Query viva e o método de controle foi chamado; `false` quando
   * não havia nada ao vivo pra atualizar (só a persistência no Postgres, feita pela rota, vale).
   */
  async setPermissionModeLive(sessionId: string, mode: TurnParams['permissionMode']): Promise<boolean> {
    const q = this.live.get(sessionId)?.query as unknown as Partial<Query> | undefined;
    if (!q || typeof q.setPermissionMode !== 'function') return false;
    await q.setPermissionMode(mode);
    return true;
  }

  /**
   * Troca o modelo AO VIVO — mesmo bug/mesma correção de `setPermissionModeLive` acima, aplicado ao
   * seletor de modelo do compositor (`onModel`/`setModel` em `ClaudePage.tsx`, implementado antes
   * desta rodada só como "vale pro próximo turno"). Usa `Query.setModel()` do SDK (mesmo arquivo
   * `sdk.d.ts`, mesma vizinhança de `setPermissionMode`); a extensão real também aplica na hora
   * (webview: `setModel` da classe de conexão chama o control method direto, sem esperar mensagem
   * nova). `undefined` = "sem override" (volta pro modelo padrão da sessão/conta), igual ao
   * `model?: string` do control method real.
   */
  async setModelLive(sessionId: string, model: string | undefined): Promise<boolean> {
    const q = this.live.get(sessionId)?.query as unknown as Partial<Query> | undefined;
    if (!q || typeof q.setModel !== 'function') return false;
    await q.setModel(model);
    return true;
  }

  /**
   * Troca o esforço de raciocínio AO VIVO. Diferente de modo/modelo, o SDK não tem um `setEffort()`
   * dedicado — o control method real é o genérico `Query.applyFlagSettings()`, que aceita
   * `effortLevel` entre as chaves que mescla na camada de settings da sessão (`sdk.d.ts`). Confirmado
   * que é exatamente esse o caminho que a extensão real usa, lendo o webview decompilado: o handler
   * `setEffortLevel` da classe de conexão chama `this.applySettings({ effortLevel: $ })` na hora, o
   * mesmo padrão "aplica agora" de modo/modelo — não "só no próximo turno" como se poderia supor por
   * não existir um método com nome dedicado. `effort` agora também é persistido por sessão no
   * Postgres (coluna `claude_sessions.effort`, migração `009_claude_effort` — trazido a paridade com
   * modo/modelo num follow-up de 28/09/2026), mas a persistência acontece na rota HTTP
   * (`server/routes/claude.ts`, mesmo padrão condicional de modo/modelo: só grava quando muda),
   * ANTES de chamar este método — este método aqui no Runner continua tendo só o lado "ao vivo".
   */
  async setEffortLive(sessionId: string, effort: TurnParams['effort']): Promise<boolean> {
    const q = this.live.get(sessionId)?.query as unknown as Partial<Query> | undefined;
    if (!q || typeof q.applyFlagSettings !== 'function') return false;
    await q.applyFlagSettings({ effortLevel: effort });
    return true;
  }

  /**
   * Troca o output style AO VIVO — mesmo desenho de `setEffortLive` acima: não existe um
   * `setOutputStyle()` dedicado no SDK, mas `Query.applyFlagSettings()` aceita `outputStyle` entre
   * as chaves de Settings que mescla na camada de flag da sessão (sdk.d.ts; é a MESMA camada que
   * `Options.settings` alimenta no início do turno — ver TurnParams.outputStyle). `null` = volta
   * pro padrão (sem estilo), semântica documentada do applyFlagSettings ("null restores neither a
   * query() option nor a settings-file value"). A persistência por sessão acontece na rota HTTP
   * (server/routes/claude.ts, POST /:id/output-style), ANTES desta chamada — mesmo contrato de
   * modo/modelo/esforço.
   */
  async setOutputStyleLive(sessionId: string, style: string | null): Promise<boolean> {
    const q = this.live.get(sessionId)?.query as unknown as Partial<Query> | undefined;
    if (!q || typeof q.applyFlagSettings !== 'function') return false;
    await q.applyFlagSettings({ outputStyle: style });
    return true;
  }

  /** Nota do Orion na conversa (integração, pasta da sessão): grava e mostra ao vivo, sem abrir turno. */
  aviso(id: string, texto: string): void {
    const m = { type: 'system', subtype: 'orion_aviso', text: texto, session_id: id } as unknown as SDKMessage;
    void this.deps.store.appendEvent(id, 'system', m).catch(() => {});
    this.emit(id, { type: 'message', message: m });
  }

  subscribe(id: string, fn: (e: LiveEvent) => void): () => void {
    const l = this.get(id); l.subscribers.add(fn);
    return () => { l.subscribers.delete(fn); };
  }

  /** Assinante de TODAS as sessões (stream global do orion-runner, plano B1 T3). */
  assinarTudo(fn: (sessionId: string, e: LiveEvent) => void): () => void {
    this.globais.add(fn);
    return () => { this.globais.delete(fn); };
  }

  private emit(id: string, e: LiveEvent) {
    for (const fn of this.get(id).subscribers) { try { fn(e); } catch { /* assinante morto */ } }
    for (const fn of this.globais) { try { fn(id, e); } catch { /* assinante morto */ } }
  }

  private async setStatus(id: string, status: SessionStatus, extra?: Parameters<Store['updateSession']>[1]) {
    const l = this.get(id);
    if (l.status !== status) { l.status = status; this.emit(id, { type: 'status', status }); }
    await this.deps.store.updateSession(id, { status, ...(extra ?? {}) });
  }

  /**
   * Começa um turno. Com turno rodando, a mensagem entra no bolo: vai pela entrada viva para o CLI,
   * que a encaixa entre ferramentas (igual à extensão). Só cai na fila se a entrada já fechou (o
   * turno está terminando). Retorna sem esperar o turno acabar.
   */
  startTurn(p: TurnParams): void {
    const l = this.get(p.sessionId);
    if (l.status === 'running' || l.status === 'waiting' || l.ciclo?.emTurno) {
      if (l.entrada && !l.entrada.fechado) {
        const { text, attachments } = normalizar(p.prompt);
        l.turno?.textos.push(text);
        void this.ecoUsuario(p.sessionId, text, attachments).catch((e) => this.deps.log?.(`sessão ${p.sessionId}: eco da mensagem falhou: ${e instanceof Error ? e.message : e}`));
        l.entrada.push(mensagemUsuario(p.sessionId, text, attachments).catch(() => mensagemUsuario(p.sessionId, `${text}\n\n[anexo não pôde ser lido]`, [])));
      } else l.queue.push(p);
      return;
    }
    if (p.compactarAntes) {
      this.aviso(p.sessionId, 'Histórico grande depois de uma pausa: compactando antes de continuar (menos tokens por mensagem).');
      l.queue.unshift({ ...p, compactarAntes: false });
      p = { ...p, prompt: COMPACTAR_PROMPT, compactarAntes: false, semEco: true, ganchos: undefined };
    }
    // Processo quente ocioso (Query viva, entrada aberta): o turno entra nele, sem subir outro claude.
    if (l.ciclo && l.entrada && !l.entrada.fechado && l.query) { void this.iniciarTurnoQuente(l, p); return; }
    void this.run(p);
  }

  /** Começa um turno num processo quente ocioso: mesma sequência de run() (status, eco, semáforo, gancho) e a mensagem vai pela entrada viva. */
  private async iniciarTurnoQuente(l: Live, p: TurnParams): Promise<void> {
    const c = l.ciclo!; const id = p.sessionId;
    // Conta trocada ou acesso renovado (o antigo é revogado na hora): abre outro processo, com resume.
    if (c.credencial !== credencialDe(p.env)) { this.descartarProcesso(id, l); void this.run({ ...p, isNew: false }); return; }
    const { text, attachments } = normalizar(p.prompt);
    // Sem este catch uma falha aqui (ex.: banco) era rejeição não tratada e derrubava o painel inteiro (27/11/2026).
    let pegou = false;
    try {
      await this.iniciarTurnoQuente2(l, p, c, id, text, attachments, () => { pegou = true; });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.deps.log?.(`sessão ${id}: início do turno quente falhou: ${msg}`);
      if (pegou) this.semaforo.soltar();
      c.emTurno = false;
      await this.deps.store.appendEvent(id, 'error', { message: msg }).catch(() => {});
      await this.setStatus(id, 'error', { lastError: msg }).catch(() => {});
    }
  }

  /** Solta o processo quente sem deixar o `finally` dele mexer no que vier depois. */
  private descartarProcesso(id: string, l: Live): void {
    const c = l.ciclo!; const entrada = l.entrada;
    c.substituido = true;
    if (c.quenteTimer) { clearTimeout(c.quenteTimer); c.quenteTimer = null; }
    this.quentes.delete(id);
    l.ciclo = null; l.query = null; l.abort = null; l.turno = null; l.entrada = null;
    entrada?.fechar();
  }

  /** Turno morreu por falha de acesso: se a credencial de agora é outra, enfileira a retomada. Mesma credencial = problema de verdade, o erro fica na tela. */
  private async retomarComAcessoNovo(id: string, l: Live, c: Ciclo): Promise<void> {
    const novo = await c.p.remontar?.().catch((e) => { this.deps.log?.(`sessão ${id}: remontar após falha de acesso falhou: ${e instanceof Error ? e.message : e}`); return null; });
    if (!novo || credencialDe(novo.env) === c.credencial) return;
    this.aviso(id, 'O acesso do Claude mudou no meio da resposta. Retomando de onde parou.');
    l.queue.push({ ...novo, isNew: false, semEco: true, compactarAntes: false });
  }

  private async iniciarTurnoQuente2(l: Live, p: TurnParams, c: Ciclo, id: string, text: string, attachments: Attachment[], pegou: () => void): Promise<void> {
    c.emTurno = true; c.p = p; c.text = text;
    Object.assign(c.turno, novoEstadoTurno(text));
    c.ok = false; c.turns = 0; c.tokens = undefined; c.semTexto = false; c.sucesso = false; c.fim = null;
    c.partialText = ''; c.partialThinking = '';
    if (c.quenteTimer) { clearTimeout(c.quenteTimer); c.quenteTimer = null; }
    this.quentes.delete(id);
    void this.ajustarSugestao(l);
    await this.setStatus(id, 'running', { lastError: null });
    if (!p.semEco) await this.ecoUsuario(id, text, attachments);
    await this.semaforo.pegar(); pegou();
    // Opções que mudam por turno e têm control method: aplica ao vivo quando o valor difere do que o processo tem.
    if (p.permissionMode !== c.aplicado.permissionMode && await this.setPermissionModeLive(id, p.permissionMode)) c.aplicado.permissionMode = p.permissionMode;
    if (p.model !== c.aplicado.model && await this.setModelLive(id, p.model)) c.aplicado.model = p.model;
    if (p.effort !== c.aplicado.effort && await this.setEffortLive(id, p.effort)) c.aplicado.effort = p.effort;
    if (p.outputStyle !== c.aplicado.outputStyle && await this.setOutputStyleLive(id, p.outputStyle ?? null)) c.aplicado.outputStyle = p.outputStyle;
    if (p.ganchos?.antes) await p.ganchos.antes().catch((e) => this.deps.log?.(`sessão ${id}: gancho antes falhou: ${e instanceof Error ? e.message : e}`));
    c.rearmarWatchdog();
    l.entrada!.push(mensagemUsuario(id, text, attachments).catch(() => mensagemUsuario(id, `${text}\n\n[anexo não pôde ser lido]`, [])));
  }

  /** Fecha os processos quentes ociosos além do teto, do mais antigo pro mais novo. */
  private aposentarExcedentes(): void {
    while (this.quentes.size > this.maxQuentes) {
      const [id, q] = [...this.quentes.entries()].sort((a, b) => a[1].desde - b[1].desde)[0];
      this.quentes.delete(id); q.fechar();
    }
  }

  /** Persiste e mostra a mensagem do usuário na hora em que ela chega. */
  private async ecoUsuario(id: string, text: string, attachments: Attachment[]): Promise<void> {
    // Nota compacta persistida: nomes + o bastante pra reexibir os anexos ao reabrir a sessão. `path`
    // (28/09/2026, popup de imagem/Lightbox — ver PARIDADE.md) já era devolvido ao navegador pelo
    // endpoint de upload (POST /api/claude/uploads) antes de chegar aqui, então não é uma exposição
    // nova; é o que permite `attachmentImageUrl` (web/src/claude/mapper.ts) montar a URL de
    // `GET /api/claude/attachments` e mostrar a miniatura clicável do anexo já enviado no histórico,
    // mesmo depois de recarregar a página (o arquivo em si nunca é apagado depois de usado num turno).
    const attachNote = attachments.map(a => ({ kind: a.kind, name: a.name, media_type: a.media_type, path: a.path }));
    await this.deps.store.appendEvent(id, 'user_prompt', { prompt: text, ...(attachNote.length ? { attachments: attachNote } : {}) });
    this.emit(id, { type: 'message', message: { type: 'user', message: { role: 'user', content: text, ...(attachNote.length ? { attachments: attachNote } : {}) }, parent_tool_use_id: null, session_id: id } as unknown as SDKMessage });
  }

  /**
   * Chamado no SIGTERM, ANTES de derrubar os processos: as sessões em turno continuam 'running'/'waiting'
   * no banco e a retomada do próximo boot as religa (antes viravam "exited with code 143" e ficavam paradas).
   */
  encerrar(): void {
    this.encerrando = true;
    for (const l of this.live.values()) l.queue = [];
  }

  async stop(id: string): Promise<void> {
    const l = this.get(id);
    l.queue = [];
    // Antes de negar as pendências (o que esvazia l.pending): se havia pedido(s) de permissão de
    // ferramenta esperando resposta, o catch de run() usa isso pra rotular a interrupção como "durante
    // uso de ferramenta" (ver LiveEvent 'interrupted').
    l.stopHadPendingTool = l.pending.size > 0;
    for (const [pid, p] of l.pending) { clearTimeout(p.timer); p.resolve({ behavior: 'deny', message: 'Sessão interrompida pelo usuário', interrupt: true }); l.pending.delete(pid); this.emit(id, { type: 'permission_resolved', id: pid, decision: 'deny' }); }
    // Processo quente ocioso: só fecha (sem turno não há o que marcar como interrompido).
    if (l.ciclo && !l.ciclo.emTurno) { this.quentes.delete(id); l.entrada?.fechar(); }
    l.abort?.abort();
  }

  async decide(sessionId: string, approvalId: string, decision: Exclude<Decision, 'timeout'>, decidedBy: number | null, message?: string): Promise<boolean> {
    const l = this.get(sessionId);
    const p = l.pending.get(approvalId);
    if (!p) return false;
    clearTimeout(p.timer); l.pending.delete(approvalId);
    // Grava a decisão ANTES de soltar a ferramenta: o helper root (deploy/root-run.py) confere a
    // aprovação no banco assim que o pedido chega, então ela precisa já estar lá.
    await this.deps.store.decideApproval(approvalId, decision, decidedBy);
    // Só no 'Elicitation' (nunca chega ao SDK): `answer` cru para o onElicitation preencher o campo digitado.
    if (decision === 'answer') p.resolve({ behavior: 'deny', message: `O usuário respondeu à sua pergunta: "${(message ?? '').trim()}". Continue a partir dessa escolha, sem repetir a pergunta.`, ...(p.toolName === 'Elicitation' ? { answer: (message ?? '').trim() } : {}) } as PermissionResult);
    else if (decision === 'deny') p.resolve({ behavior: 'deny', message: message?.trim() || 'Negado pelo usuário no painel Orion' });
    else p.resolve({ behavior: 'allow', ...(decision === 'allow_always' && p.suggestions ? { updatedPermissions: p.suggestions } : {}) });
    await this.deps.store.appendEvent(sessionId, 'permission_resolved', { id: approvalId, decision, message: message ?? null });
    // A mensagem (ex.: a resposta escolhida num AskUserQuestion) vai junto do evento ao vivo também,
    // não só do persistido — senão a tela não tem o que mostrar no bubble "Você respondeu" sem recarregar.
    this.emit(sessionId, { type: 'permission_resolved', id: approvalId, decision, ...(message !== undefined ? { message } : {}) });
    if (l.pending.size === 0 && l.status === 'waiting') await this.setStatus(sessionId, 'running');
    return true;
  }

  private async run(p: TurnParams): Promise<void> {
    const id = p.sessionId;
    const l = this.get(id);
    const abort = new AbortController();
    l.abort = abort; l.stderr = [];
    const { text, attachments } = normalizar(p.prompt);
    await this.setStatus(id, 'running', { lastError: null });
    if (!p.semEco) await this.ecoUsuario(id, text, attachments);

    const canUseTool: Options['canUseTool'] = async (toolName, inputSdk, opts) => {
      // ExitPlanMode chega sem o plano (o CLI lê do arquivo): anexa o texto para a tela mostrar.
      const input = toolName === 'ExitPlanMode' && typeof inputSdk.plan !== 'string'
        ? { ...inputSdk, ...(await textoDoPlano(l.planFile)) }
        : inputSdk;
      return new Promise<PermissionResult>((resolve) => {
      const pid = randomUUID();
      const timer = setTimeout(() => {
        l.pending.delete(pid);
        resolve({ behavior: 'deny', message: 'Sem resposta em 30 minutos; negado automaticamente' });
        void this.deps.store.decideApproval(pid, 'timeout', null);
        void this.deps.store.appendEvent(id, 'permission_resolved', { id: pid, decision: 'timeout' });
        this.emit(id, { type: 'permission_resolved', id: pid, decision: 'timeout' });
        if (l.pending.size === 0) void this.setStatus(id, 'running');
      }, this.deps.permissionTimeoutMs ?? 30 * 60_000);
      // O SDK abortou o pedido (turno cancelado, ferramenta abandonada): sai como 'deny' no painel também, igual ao
      // stop(); senão o espelho do MotorSocket (que só limpa no turn_end) e a tela ficavam com pendência fantasma.
      // Depois de stop()/decide()/timeout o pid já saiu de l.pending e nada é emitido de novo.
      opts.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        if (!l.pending.delete(pid)) return;
        void this.deps.store.decideApproval(pid, 'deny', null);
        void this.deps.store.appendEvent(id, 'permission_resolved', { id: pid, decision: 'deny' });
        this.emit(id, { type: 'permission_resolved', id: pid, decision: 'deny' });
      });
      // opts.toolUseID: id real do SDK pro tool_use (ver comentário de LiveEvent 'permission_request'
      // acima) — repassado pro evento persistido/ao vivo pra o mapper poder ligar o bloco de
      // ferramenta ao pedido de permissão que é dele de verdade, em vez de duas coisas soltas na tela.
      l.pending.set(pid, { resolve, suggestions: opts.suggestions, timer, toolName, toolUseId: opts.toolUseID });
      void this.deps.store.createApproval({ id: pid, sessionId: id, toolName, input });
      void this.deps.store.appendEvent(id, 'permission_request', { id: pid, toolName, input, toolUseId: opts.toolUseID });
      void this.setStatus(id, 'waiting');
      this.emit(id, { type: 'permission_request', id: pid, toolName, input, hasSuggestions: !!opts.suggestions?.length, toolUseId: opts.toolUseID });
      });
    };

    // Pedido de confirmação de um MCP (ex.: o GitHub pede o nome do repositório antes de apagar):
    // vira o mesmo cartão de aprovação, com toolName 'Elicitation'. Sem isto o SDK recusava sozinho.
    const onElicitation: Options['onElicitation'] = async (req, { signal }) => {
      if (req.mode === 'url') return null; // ponytail: login por URL de MCP não passa pelo painel
      const props = (req.requestedSchema?.properties ?? {}) as Record<string, { type?: string; default?: unknown; enum?: unknown[] }>;
      const campo = Object.keys(props).find(k => props[k].type === 'string' && props[k].default === undefined && !props[k].enum);
      const r = await canUseTool!('Elicitation', { servidor: req.displayName ?? req.serverName, mensagem: req.title ? `${req.title}\n${req.message}` : req.message, ...(campo ? { campo } : {}) }, { signal, suggestions: undefined, toolUseID: randomUUID() } as Parameters<NonNullable<Options['canUseTool']>>[2]);
      const answer = (r as { answer?: string } | null)?.answer;
      if (!r || (r.behavior === 'deny' && answer === undefined)) return { action: 'decline' };
      const content: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(props)) {
        if (k === campo) content[k] = answer ?? '';
        else if (v.default !== undefined) content[k] = v.default as string;
        else if (v.enum?.length) content[k] = v.enum[0] as string;
        else if (v.type === 'boolean') content[k] = true;
      }
      return { action: 'accept', content };
    };

    const turno = novoEstadoTurno(text);
    l.turno = turno;
    const iso = isolamentoDaSessao(id, p.env);
    if (iso && 'erro' in iso && !isolamentoAvisado) { isolamentoAvisado = true; this.deps.log?.(`sessões rodando dentro do cgroup do painel: ${iso.erro}`); }
    const options: Options = {
      cwd: p.cwd,
      permissionMode: p.permissionMode,
      canUseTool,
      onElicitation,
      // Política padrão (policy.ts): comum roda direto, sensível vira o botão do canUseTool, em qualquer modo.
      // Gatilhos de memória (memoriaGatilhos.ts): Stop cobra a gravação pedida; SessionStart lembra após compactar.
      hooks: {
        PreToolUse: [{ hooks: [makePolicyHook(p.backupSql, this.deps.store.rootLiberado ? () => this.deps.store.rootLiberado!(id) : undefined, !!p.ganchos?.publicador)] }],
        Stop: [{ hooks: [makeStopMemoriaHook(turno)] }],
        SessionStart: [{ matcher: 'compact', hooks: [sessionStartMemoriaHook] }],
        ...(p.layaHook ? { UserPromptSubmit: [{ hooks: [p.layaHook] }] } : {}),
      },
      abortController: abort,
      includePartialMessages: true,
      // Próximo prompt previsto (chega depois do result): vira placeholder do compositor, aceito com Tab.
      promptSuggestions: true,
      settingSources: ['user', 'project'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: p.systemAppend },
      // Sem orçamento por padrão; quando configurado é em tokens, nunca em US$ (pedido do Danilo, 30/09/2026).
      ...(p.taskBudgetTokens ? { taskBudget: { total: p.taskBudgetTokens } } : {}),
      stderr: (d) => { l.stderr.push(d); if (l.stderr.length > 40) l.stderr.shift(); },
      ...(p.isNew ? { sessionId: id } : { resume: id }),
      ...(p.model ? { model: p.model } : {}),
      ...(p.effort ? { effort: p.effort } : {}),
      // Processo claude num scope próprio do systemd --user, fora do cgroup do painel (ver isolamento.ts).
      ...(iso && 'env' in iso ? iso : p.env ? { env: p.env } : {}),
      ...(p.mcpServers ? { mcpServers: p.mcpServers } : {}),
      ...(p.plugins?.length ? { plugins: p.plugins } : {}),
      ...(p.disallowedTools?.length ? { disallowedTools: p.disallowedTools } : {}),
      ...(p.outputStyle ? { settings: { outputStyle: p.outputStyle } } : {}),
    };

    let watchdogDisparado = false;
    let watchdogTimer: NodeJS.Timeout | null = null;
    const c: Ciclo = {
      p, text, turno, emTurno: true, ok: false, turns: 0, tokens: undefined, semTexto: false, sucesso: false, fim: null,
      partialText: '', partialThinking: '', tarefasFundo: 0, quenteTimer: null, credencial: credencialDe(p.env),
      rearmarWatchdog: () => {
        if (watchdogTimer) clearTimeout(watchdogTimer);
        watchdogTimer = setTimeout(() => { watchdogDisparado = true; abort.abort(); }, this.turnoOciosoMs);
      },
      pararWatchdog: () => { if (watchdogTimer) clearTimeout(watchdogTimer); watchdogTimer = null; },
      aplicado: { permissionMode: p.permissionMode, model: p.model, effort: p.effort, outputStyle: p.outputStyle },
    };
    l.ciclo = c;
    // Trava a quantidade de turnos rodando ao mesmo tempo nesta instância; o excedente espera aqui
    // mesmo, antes de subir o processo (ver classe Semaforo acima).
    await this.semaforo.pegar();
    let entrada: Entrada | null = null;
    let q: Query | AsyncIterable<SDKMessage> | null = null;
    try {
      // Gancho de início (integração por turno: traz a base para a worktree). Erro só vira log.
      if (p.ganchos?.antes) await p.ganchos.antes().catch((e) => this.deps.log?.(`sessão ${id}: gancho antes falhou: ${e instanceof Error ? e.message : e}`));
      entrada = canal<SDKUserMessage>();
      entrada.push(Promise.resolve(await mensagemUsuario(id, text, attachments)));
      l.entrada = entrada;
      q = this.deps.queryFn({ prompt: entrada, options });
      // Guardada em l.query (não só na variável local `q`) pra que setPermissionModeLive/setModelLive/
      // setEffortLive — chamados por uma rota HTTP a qualquer momento, fora deste for-await — consigam
      // achar a Query certa enquanto o processo está vivo. Limpa no finally, junto de l.abort.
      l.query = q as unknown as Query;
      l.sugPausada = undefined; // processo novo do CLI começa com a sugestão ligada
      void this.ajustarSugestao(l);
      c.rearmarWatchdog();
      for await (const m of q as AsyncIterable<SDKMessage>) {
        if (c.emTurno) c.rearmarWatchdog();
        if (m.type === 'stream_event') {
          const se = (m.event ?? {}) as { type?: string; content_block?: { type?: string }; delta?: { type?: string; text?: string; thinking?: string } };
          if (se.type === 'message_start') { c.partialText = ''; c.partialThinking = ''; }
          else if (se.type === 'content_block_start') {
            if (se.content_block?.type === 'text') c.partialText = '';
            else if (se.content_block?.type === 'thinking') c.partialThinking = '';
          } else if (se.type === 'content_block_delta') {
            if (se.delta?.type === 'text_delta') c.partialText += se.delta.text ?? '';
            else if (se.delta?.type === 'thinking_delta') c.partialThinking += se.delta.thinking ?? '';
          }
          this.emit(id, { type: 'partial', event: m.event });
          continue;
        }
        if (m.type === 'system' && m.subtype === 'init') {
          c.modelReal = m.model;
          await this.deps.store.updateSession(id, { model: m.model });
          // Lista real de comandos de barra (/clear, /compact, skills, comandos de projeto em
          // .claude/commands/*.md, etc.) — só existe depois que a Query começou; um fake de teste sem
          // controle (fakeQuery em runner.test.ts) não tem esse método, daí a checagem defensiva.
          // Fire-and-forget: não atrasa o processamento das mensagens do turno.
          const withCommands = q as unknown as Partial<Query>;
          if (typeof withCommands.supportedCommands === 'function') {
            withCommands.supportedCommands()
              .then(commands => { l.commands = commands; this.emit(id, { type: 'commands', commands }); })
              .catch(() => { /* melhor esforço: sem lista real, o front cai no fallback fixo */ });
          }
        }
        // Push do SDK quando a lista muda no meio da sessão (skill descoberta em subpasta, etc.) —
        // mesma forma (SlashCommand[]) do supportedCommands(), sem precisar pedir de novo.
        if (m.type === 'system' && m.subtype === 'commands_changed' && Array.isArray((m as any).commands)) {
          l.commands = (m as any).commands;
          this.emit(id, { type: 'commands', commands: l.commands });
        }
        if (m.type === 'system' && (m as { subtype?: string }).subtype === 'background_tasks_changed') {
          const tasks = (m as { tasks?: unknown }).tasks;
          c.tarefasFundo = Array.isArray(tasks) ? tasks.length : 0;
        }
        if ((m as { type: string }).type === 'prompt_suggestion') {
          const suggestion = String((m as { suggestion?: unknown }).suggestion ?? '').trim();
          if (suggestion) {
            await this.deps.store.appendEvent(id, 'prompt_suggestion', { suggestion });
            this.emit(id, { type: 'suggestion', suggestion });
          }
          continue;
        }
        if (m.type === 'assistant') {
          const content = (m as { message?: { content?: unknown } }).message?.content;
          registrarToolUse(c.turno, content);
          l.planFile = arquivoDePlano(content) ?? l.planFile;
        }
        await this.deps.store.appendEvent(id, m.type, m);
        this.emit(id, { type: 'message', message: m });
        // Mensagem completa: mesmo reset que o lado cliente faz em pushMessage() ao ver 'assistant'/
        // 'result' — o que estava acumulado em partialText/partialThinking já virou (ou vai virar)
        // conteúdo definitivo dessa mensagem, não sobra parcial órfão pro próximo bloco.
        if (m.type === 'assistant' || m.type === 'result') { c.partialText = ''; c.partialThinking = ''; }
        if (m.type === 'result') {
          c.ok = !m.is_error; c.semTexto = c.ok && typeof (m as { result?: unknown }).result === 'string' && !(m as { result: string }).result.trim();
          // Mensagem que entrou no bolo depois da última rodada vira mais um result no mesmo query(): soma.
          l.ultCtx = contextoFinal((m as unknown as { usage?: Parameters<typeof contextoFinal>[0] }).usage, (m as { num_turns?: number }).num_turns);
          const t = resultTokens(m); c.tokens = { input: (c.tokens?.input ?? 0) + t.input, output: (c.tokens?.output ?? 0) + t.output }; c.turns += m.num_turns ?? 0;
          if (m.is_error) l.stderr.push(m.subtype);
          // Nada mais na fila do CLI e nenhum subagente em background: o turno acabou. Com processo
          // quente a entrada fica aberta esperando a próxima mensagem (ou o timer de ocioso); sem
          // (quenteMs <= 0) fecha a entrada e o query() termina, como sempre foi. Com subagente vivo, a
          // entrada fica aberta: o CLI abre sozinho o turno da notificação quando ele termina e manda
          // outro result, que chega aqui com `background_tasks_changed` já em zero.
          // ponytail: subagente que nunca termina deixa a sessão em 'running' até o Stop do usuário.
          const temFila = (m as { queued_turn_count?: number }).queued_turn_count! > 0;
          if (!temFila && c.tarefasFundo === 0) {
            if (m.is_error && !l.queue.length && FALHA_DE_ACESSO.test(String((m as { result?: unknown }).result))) await this.retomarComAcessoNovo(id, l, c);
            await this.fecharTurno(id, l, entrada, c);
          }
          else if (!temFila) this.deps.log?.(`sessão ${id}: result com ${c.tarefasFundo} subagente(s) em background; entrada segue aberta`);
        }
      }
    } catch (e: any) {
      if (this.encerrando) { /* saindo: nada a gravar */ } else if (c.emTurno) {
        const interrupted = abort.signal.aborted;
        const msg = interrupted
          ? (watchdogDisparado ? `Turno sem nenhuma atividade por ${Math.round(this.turnoOciosoMs / 60_000)} min; interrompido automaticamente` : 'Interrompido pelo usuário')
          : dicaMemoria(`${e?.message ?? e}\n${l.stderr.slice(-5).join('\n')}`.trim());
        this.deps.log?.(`sessão ${id}: ${msg}`);
        if (interrupted) {
          // Stop manual do usuário: evento e persistência PRÓPRIOS ('interrupted'), nunca 'error' — ver
          // LiveEvent.interrupted e PARIDADE.md ("Mensagem interrompida", corrigido 28/09/2026). Carrega
          // o texto parcial já gerado (senão ele se perde ao recarregar) e se havia ferramenta pendente.
          const duringTool = l.stopHadPendingTool; l.stopHadPendingTool = false;
          await this.deps.store.appendEvent(id, 'interrupted', { message: msg, duringTool, partialText: c.partialText, partialThinking: c.partialThinking });
          this.emit(id, { type: 'interrupted', message: msg, duringTool, partialText: c.partialText, partialThinking: c.partialThinking });
        } else {
          await this.deps.store.appendEvent(id, 'error', { message: msg });
          this.emit(id, { type: 'error', message: msg });
        }
        c.fim = { tipo: interrupted ? 'interrupted' : 'error', msg };
      } else if (!abort.signal.aborted) {
        this.deps.log?.(`sessão ${id}: processo quente caiu ocioso: ${e?.message ?? e}`);
      }
    } finally {
      // Processo acabou com turno aberto (CLI terminou sem result, erro, Parar): fecha o turno aqui.
      if (c.emTurno) await this.encerrarTurno(id, l, c);
      // SÓ no caminho abortado (Parar ou watchdog): o TERM do SDK mata o claude, mas um filho dele (ex.
      // build) ficava vivo no scope; parar o scope por glob mata e coleta tudo. No fim normal nunca:
      // um `npm run dev` em background pedido pelo usuário morreria. ponytail: o glob pega qualquer
      // scope da sessão; um turno novo da mesma sessão nos ~50 ms do systemctl cairia junto.
      if (abort.signal.aborted && iso && 'env' in iso) (this.deps.pararScope ?? ((sid, env) => void pararScopes(`${unidadeDaSessao(sid)}-*`, env, this.deps.log)))(id, iso.env);
      c.pararWatchdog();
      if (c.quenteTimer) clearTimeout(c.quenteTimer);
      if (!c.substituido) this.quentes.delete(id);
      // close() libera os MCPs em processo e os callbacks da Query mais cedo (sdk.d.ts); o processo
      // `claude` em si e seus filhos stdio o próprio SDK encerra ao drenar o generator — o reaper
      // (orion-prisma-reaper.timer) cobre o que ainda assim fica órfão.
      if (q && typeof (q as unknown as { close?: () => void }).close === 'function') {
        try { (q as unknown as { close: () => void }).close(); } catch { /* já fechada */ }
      }
      // Só limpa o que é DESTE processo: um turno novo pode já ter subido outro (entrada fechada pelo
      // timer de ocioso e mensagem chegando no mesmo instante).
      if (l.query === (q as unknown as Query)) { l.query = null; l.abort = null; l.turno = null; l.ciclo = null; }
      if (l.entrada === entrada) { entrada?.fechar(); l.entrada = null; }
      if (!l.ciclo && !c.substituido && !this.encerrando) {
        const next = l.queue.shift();
        if (next) void this.run({ ...next, isNew: false });
        else if (c.sucesso && c.semTexto && !c.text.includes(CUTUCAO)) void this.run({ ...c.p, isNew: false, prompt: `[Orion] ${CUTUCAO}` });
      }
    }
  }

  /** Fim de um turno (result final): status, turn_end, semáforo, pendências e gancho de fim. Uma vez por turno. */
  private async encerrarTurno(id: string, l: Live, c: Ciclo): Promise<void> {
    c.emTurno = false;
    c.pararWatchdog();
    if (this.encerrando) return;
    const ok = c.fim ? false : c.ok;
    const status: SessionStatus = c.fim ? (c.fim.tipo === 'interrupted' ? 'idle' : 'error') : (ok ? 'idle' : 'error');
    const lastError = c.fim ? c.fim.msg : (ok ? null : (l.stderr.slice(-3).join('\n') || 'erro'));
    await this.setStatus(id, status, { tokens: c.tokens, turns: c.turns, lastError, claudeSlot: c.p.claudeSlot ?? null, turnModel: c.modelReal ?? c.p.model ?? null });
    this.emit(id, { type: 'turn_end', turns: c.turns, ok });
    c.sucesso = ok;
    this.semaforo.soltar();
    for (const [pid, pend] of l.pending) { clearTimeout(pend.timer); l.pending.delete(pid); }
    // Gancho de fim (commit e fila de integração): roda também em turno interrompido ou com erro,
    // e antes do próximo turno, para não disputar o git da mesma worktree.
    if (c.p.ganchos?.depois) await c.p.ganchos.depois(c.sucesso).catch((e) => this.deps.log?.(`sessão ${id}: gancho depois falhou: ${e instanceof Error ? e.message : e}`));
  }

  /** Result final de um turno: encerra e decide o que o processo faz — próximo da fila, cutucão, ficar quente ou fechar. */
  private async fecharTurno(id: string, l: Live, entrada: Entrada, c: Ciclo): Promise<void> {
    await this.encerrarTurno(id, l, c);
    if (this.encerrando) return;
    if (this.quenteMs <= 0) { entrada.fechar(); return; } // modo antigo: processo por turno (o finally cuida da fila/cutucão)
    const next = l.queue.shift();
    if (next) { void this.iniciarTurnoQuente(l, next); return; }
    if (c.sucesso && c.semTexto && !c.text.includes(CUTUCAO)) { void this.iniciarTurnoQuente(l, { ...c.p, isNew: false, prompt: `[Orion] ${CUTUCAO}` }); return; }
    // Ocioso e quente: fecha sozinho depois de quenteMs, ou antes se passar do teto de ociosos.
    const fechar = () => { if (c.quenteTimer) clearTimeout(c.quenteTimer); c.quenteTimer = null; if (!c.emTurno) entrada.fechar(); };
    c.quenteTimer = setTimeout(() => { this.quentes.delete(id); fechar(); }, this.quenteMs);
    this.quentes.set(id, { desde: Date.now(), fechar });
    this.aposentarExcedentes();
  }
}
