/**
 * Leveza por sessão (12/11/2026). Medido na c3 antes disto: cada sessão subia com 1013 ferramentas,
 * 147 servidores MCP (118 "failed"/"needs-auth"), 719 comandos de barra e 57 plugins — 5,6 s só até o
 * `init` e ~70k tokens de prefixo. Três fontes: plugins/skills sincronizados da conta claude.ai
 * (desligados em ~/.claude/settings.json: syncClaudeAiPlugins/syncClaudeAiSkills=false), conectores
 * claude.ai (Magnific 269 tools, higgsfield 169, Meta ADS 102…; aqui: só os liberados pelo projeto) e
 * uma cópia do MCP do GitHub por conta cadastrada (aqui: só a conta do projeto, via proxy local).
 * Funções puras no topo (tests/leveza.test.ts); disco/banco embaixo.
 */
import { execFile } from 'node:child_process';
import type { Pool } from 'pg';

/** "claude.ai Magnific (2)" → "claude_ai_Magnific_2": é assim que o CLI nomeia as tools (mcp__<slug>__<tool>). */
export function slugMcpClaudeAi(nome: string): string {
  return nome.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** disallowedTools pra esconder os conectores claude.ai que o projeto NÃO liberou (`mcp__<server>` cobre todas as tools dele). */
export function disallowConectores(todos: string[], permitidos: string[]): string[] {
  const ok = new Set(permitidos.map(slugMcpClaudeAi));
  return [...new Set(todos.map(slugMcpClaudeAi))].filter(s => s && !ok.has(s)).map(s => `mcp__${s}`);
}

/** Env da sessão: os conectores claude.ai só sobem quando o projeto liberou pelo menos um. */
export function envConectores(env: Record<string, string> | undefined, permitidos: string[]): Record<string, string> {
  const base = env ?? Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  return { ...base, ENABLE_CLAUDEAI_MCP_SERVERS: permitidos.length ? 'true' : 'false' };
}

/** Dono (owner) de um remote do GitHub, https ou ssh; null se não for GitHub. */
export function donoDoRemote(url: string | null | undefined): string | null {
  const m = url ? /github\.com[/:]([^/\s]+)(?:\/|$)/i.exec(url.trim()) : null;
  return m ? m[1].toLowerCase() : null;
}

/**
 * Variáveis do CLI que seguram o contexto por mensagem (medido em 12/11/2026: mediana de 348k tokens
 * de contexto por mensagem, p90 748k, porque com janela de 1M a compactação só vinha perto de 900k):
 * - CLAUDE_CODE_AUTO_COMPACT_WINDOW: janela que a compactação automática considera (texto do próprio
 *   CLI: "To enforce it, set CLAUDE_CODE_AUTO_COMPACT_WINDOW=<tokens>"); subido pra 500k em 26/11/2026
 *   (Danilo: 160k compactava cedo demais) à custa de contexto mais pesado por chamada.
 * - BASH_MAX_OUTPUT_LENGTH: janela de leitura da saída de Bash (o resto vai pra arquivo com prévia).
 * - MAX_MCP_OUTPUT_TOKENS: teto da saída de uma tool MCP (padrão do CLI 25k).
 * ponytail: valores fixos; se um projeto precisar de mais, vira meta do projeto.
 */
// 26/11/2026: REVERTIDO para o padrão do CLI (paridade com o plugin, pedido do Danilo). Com a janela em 160k a
// compactação passou de 2-3/dia para 162/dia (uma sessão compactou 108x em 70 turnos), cada uma perdendo contexto e
// cuspindo "This session is being continued…" na conversa. O custo por mensagem volta a ser o do plugin.
// 02/12/2026: só o modelo dos subagentes (Haiku). Exploração de código e buscas não precisam do modelo grande, e cada subagente
// relê seu próprio contexto; a compactação do CLI continua no padrão. `_FORCE` não: agente com modelo escolhido por quem o criou vale.
export const ENV_LEVE: Record<string, string> = { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' };
export function envLeve(env: Record<string, string>): Record<string, string> {
  return { ...env, ...ENV_LEVE };
}

export type GithubEscolha = number | 'auto' | 'nenhuma' | undefined;
/** `cofre`: navegador compartilhado (32 tools) só sobe em projeto que ligou (migração 017 liga quem usou nos últimos 30 dias). */
export type MetaLeveza = { conectores: string[]; github_conta: GithubEscolha; cofre: boolean };

/** Lê o que importa do `projects.meta` sem confiar na forma. */
export function metaLeveza(meta: unknown): MetaLeveza {
  const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
  const conectores = Array.isArray(m.conectores) ? m.conectores.filter((x): x is string => typeof x === 'string') : [];
  const g = m.github_conta;
  return { conectores, github_conta: g === 'nenhuma' || g === 'auto' ? g : typeof g === 'number' ? g : undefined, cofre: m.cofre === true };
}

/** Conta GitHub da sessão: id escolhido no projeto, 'nenhuma', ou (auto) a conta cujo login é o dono do remote origin. */
export function contaGithubDoProjeto<T extends { id: number; login: string }>(contas: T[], escolha: GithubEscolha, dono: string | null): T | null {
  if (escolha === 'nenhuma') return null;
  if (typeof escolha === 'number') return contas.find(c => c.id === escolha) ?? null;
  return dono ? contas.find(c => c.login.toLowerCase() === dono.toLowerCase()) ?? null : null;
}

export const TOOL_RESULT_MAX = 20_000;

/**
 * Corta tool_result acima de TOOL_RESULT_MAX na PERSISTÊNCIA (a sessão viu tudo; só o histórico encolhe).
 * Achado de 12/11/2026: tool_results eram 938 MB dos 1,5 GB de claude_events, e cada abertura de sessão
 * carregava isso. Nunca mexe no que não é tool_result.
 */
export function truncarToolResult<T>(payload: T, max = TOOL_RESULT_MAX): T {
  const p = payload as { type?: string; message?: { content?: unknown } } | null;
  if (!p || p.type !== 'user' || !Array.isArray(p.message?.content)) return payload;
  let mudou = false;
  const corta = (s: string) => {
    if (s.length <= max) return s;
    mudou = true;
    return `${s.slice(0, max)}\n… [cortado pelo Orion ao gravar: ${Math.round((s.length - max) / 1024)} KB a mais; a sessão viu o conteúdo inteiro]`;
  };
  const content = (p.message!.content as Array<Record<string, unknown>>).map(b => {
    if (!b || b.type !== 'tool_result') return b;
    if (typeof b.content === 'string') return { ...b, content: corta(b.content) };
    if (Array.isArray(b.content)) return { ...b, content: b.content.map((c: Record<string, unknown>) => c?.type === 'text' && typeof c.text === 'string' ? { ...c, text: corta(c.text) } : c) };
    return b;
  });
  return mudou ? ({ ...(p as object), message: { ...(p.message as object), content } } as T) : payload;
}

/** `git remote get-url origin` da pasta, ou null (sem git, sem remote, pasta sumida). 5 s de teto. */
export function remoteOrigin(path: string): Promise<string | null> {
  return new Promise(resolve => {
    execFile('git', ['-C', path, 'remote', 'get-url', 'origin'], { timeout: 5000 }, (err, out) => resolve(err ? null : String(out).trim() || null));
  });
}

/**
 * Nomes dos conectores claude.ai que a conta tem (fonte: o `init` mais recente que os listou; nada hardcoded).
 * Sessões com ENABLE_CLAUDEAI_MCP_SERVERS=false não os listam, por isso o EXISTS.
 */
export async function listarConectoresClaudeAi(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ nome: string }>(
    `SELECT DISTINCT m->>'name' AS nome
       FROM (SELECT payload FROM claude_events
              WHERE type = 'system' AND payload->>'subtype' = 'init'
                AND EXISTS (SELECT 1 FROM jsonb_array_elements(payload->'mcp_servers') x WHERE x->>'name' LIKE 'claude.ai %')
              ORDER BY ts DESC LIMIT 1) e, jsonb_array_elements(e.payload->'mcp_servers') m
      WHERE m->>'name' LIKE 'claude.ai %' ORDER BY 1`);
  return rows.map(r => r.nome);
}

/**
 * Arquivo de eventos (12/11/2026: claude_events com 1,57 GB / 496k linhas, +186 turnos/dia). Sessões
 * paradas há `dias` saem de claude_events para claude_events_arquivo (mesma forma, LIKE INCLUDING ALL),
 * `lote` sessões por chamada (o ciclo do inventário roda de hora em hora). Abrir ou retomar a sessão
 * traz tudo de volta (desarquivar) — o painel nunca lê o arquivo direto.
 */
export async function arquivarEventosAntigos(pool: Pool, dias = 30, lote = 20): Promise<{ sessoes: number; linhas: number }> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT s.id FROM claude_sessions s
      WHERE s.updated_at < now() - ($1::int * interval '1 day') AND s.status NOT IN ('running', 'waiting')
        AND EXISTS (SELECT 1 FROM claude_events e WHERE e.session_id = s.id)
      ORDER BY s.updated_at LIMIT $2`, [dias, lote]);
  let linhas = 0;
  for (const r of rows) {
    const m = await pool.query(`WITH m AS (DELETE FROM claude_events WHERE session_id = $1 RETURNING *) INSERT INTO claude_events_arquivo SELECT * FROM m`, [r.id]);
    linhas += m.rowCount ?? 0;
  }
  return { sessoes: rows.length, linhas };
}

/** Traz de volta os eventos arquivados de uma sessão (0 quando não havia nada no arquivo). */
export async function desarquivar(pool: Pool, sessionId: string): Promise<number> {
  const r = await pool.query(`WITH m AS (DELETE FROM claude_events_arquivo WHERE session_id = $1 RETURNING *) INSERT INTO claude_events SELECT * FROM m`, [sessionId]);
  return r.rowCount ?? 0;
}

/** JSON pro jsonb do Postgres sem NUL (saída de ferramenta com byte nulo derrubava o INSERT: "unsupported
 *  Unicode escape sequence", 2x em 30 dias, e o turno morria). Tira o caractere NUL de cada string ANTES
 *  do stringify: um regex no texto já serializado (versão antiga) cortava "\u0000" errado quando uma barra
 *  invertida vinha logo antes do NUL, sobrando barra solta e quebrando o JSON ("invalid input syntax for
 *  type json", 24/11/2026, turno morrendo toda hora porque o mesmo evento tentava regravar no resume). */
function semNul(v: unknown): unknown {
  if (typeof v === 'string') return v.includes('\0') ? v.replace(/\0/g, '') : v;
  if (Array.isArray(v)) return v.map(semNul);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, semNul(x)]));
  return v;
}
export function jsonSemNul(v: unknown): string {
  return JSON.stringify(semNul(v));
}

/**
 * Imagens dentro de tool_result (prints do navegador compartilhado, base64) são o que pesa numa sessão de
 * agente: 384 prints = 63 MB numa sessão de 155 MB (23/11/2026). A Timeline mostra essas imagens
 * (mapper.ts resultImages), então na LEITURA ficam só as dos turnos recentes; as antigas viram uma nota.
 * Nunca mexe no que está gravado. Devolve o mesmo objeto quando não há o que trocar.
 */
export function semImagensDeFerramenta<T>(payload: T): T {
  const p = payload as { type?: string; message?: { content?: unknown } } | null;
  if (!p || p.type !== 'user' || !Array.isArray(p.message?.content)) return payload;
  let mudou = false;
  const content = (p.message!.content as Array<Record<string, unknown>>).map(b => {
    if (!b || b.type !== 'tool_result' || !Array.isArray(b.content)) return b;
    const blocos = (b.content as Array<Record<string, unknown>>).map(c => {
      if (c?.type !== 'image') return c;
      mudou = true;
      const src = c.source as { data?: string } | undefined;
      const kb = Math.round(((typeof src?.data === 'string' ? src.data.length : 0) * 3) / 4 / 1024);
      return { type: 'text', text: `[imagem de ferramenta de um turno antigo (${kb} KB) não carregada: a sessão viu na hora]` };
    });
    return { ...b, content: blocos };
  });
  return mudou ? ({ ...(p as object), message: { ...(p.message as object), content } } as T) : payload;
}

/** Seq a partir do qual as imagens de ferramenta ficam ao abrir a sessão: o 3º prompt mais recente (menos que isso, fica tudo). */
export function limiarImagens(events: ReadonlyArray<{ type: string; seq: number }>, turnosComImagem = 3): number {
  const prompts = events.filter(e => e.type === 'user_prompt').map(e => e.seq);
  return prompts.length >= turnosComImagem ? prompts[prompts.length - turnosComImagem] : 0;
}

/** Campos de `tool_use_result` que o painel usa (mapper.ts parseAgentTaskUsage: mapa de agentes). O resto é cópia do tool_result. */
const TOOL_USE_RESULT_CAMPOS = ['status', 'totalTokens', 'totalToolUseCount', 'totalDurationMs'] as const;

/**
 * O SDK repete o resultado INTEIRO da ferramenta em `SDKUserMessage.tool_use_result` (print de 551 KB
 * duas vezes no mesmo evento; 26 dos 35 MB de uma sessão aberta, 23/11/2026). O painel só lê os 4
 * campos de contagem do subagente (Task). Fica só isso; vale na gravação e na leitura. Nunca muta.
 */
export function enxugarToolUseResult<T>(payload: T): T {
  const p = payload as { type?: string; tool_use_result?: unknown } | null;
  if (!p || p.type !== 'user' || !('tool_use_result' in p)) return payload;
  const r = p.tool_use_result;
  const resto: Record<string, unknown> = {};
  if (r && typeof r === 'object' && !Array.isArray(r)) for (const k of TOOL_USE_RESULT_CAMPOS) if (k in (r as object)) resto[k] = (r as Record<string, unknown>)[k];
  const { tool_use_result: _fora, ...sem } = p as Record<string, unknown>;
  return (Object.keys(resto).length ? { ...sem, tool_use_result: resto } : sem) as T;
}

/**
 * `system/task_progress` do SDK traz `workflow_progress`: um array de 272 KB repetido a cada tique de um
 * Workflow (27/11/2026: 2.373 linhas = 96 MB em UMA sessão em 7 dias; 430 MB na tabela; 201 MB ao abrir a
 * sessão). O painel não lê esse campo em lugar nenhum. Sai na gravação, no SSE e na leitura. Nunca muta.
 */
export function semWorkflowProgress<T>(payload: T): T {
  const p = payload as { type?: string; workflow_progress?: unknown } | null;
  if (!p || p.type !== 'system' || !('workflow_progress' in p)) return payload;
  const { workflow_progress: _fora, ...sem } = p as Record<string, unknown>;
  return sem as T;
}

/** Evento ao vivo com o `message` enxuto (SSE do painel e stream /eventos do runner); os outros tipos passam intactos. */
export function enxugarEventoAoVivo<T extends { type: string }>(e: T): T {
  if (e.type !== 'message') return e;
  const m = (e as { message?: unknown }).message;
  return { ...e, message: semWorkflowProgress(enxugarToolUseResult(m)) };
}
