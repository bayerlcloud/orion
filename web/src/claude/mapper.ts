import type { AgentTask, AgentTaskUsage, AgentToolCall, ConvEvent, HookEntry, SdkContentBlock, SdkMessage, SessionGroupInfo, SessionSummary, ToolStatus } from './types';
import { matchModelAlias, MODEL_LABEL } from './api';

type Rec = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Como a ferramenta aparece na linha de resumo: nome em negrito + descrição secundária. */
export function describeTool(name: string, input: unknown): { label: string; description?: string; inputText?: string } {
  const i = (input ?? {}) as Rec;
  // Confirmação pedida por um MCP (runner.ts, onElicitation): inputText = nome do campo a digitar ('' se só Sim/Não).
  if (name === 'Elicitation') return { label: String(i.servidor ?? 'MCP'), description: String(i.mensagem ?? ''), inputText: String(i.campo ?? '') };
  const mcp = name.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
  if (mcp) {
    const server = mcp[1].charAt(0).toUpperCase() + mcp[1].slice(1);
    return { label: `${server} [${mcp[2]}]`, inputText: JSON.stringify(input ?? {}, null, 2) };
  }
  switch (name) {
    case 'Bash': return { label: 'Bash', description: str(i.description) ?? str(i.command), inputText: str(i.command) };
    case 'Read': return { label: 'Read', description: str(i.file_path) };
    case 'Write': return { label: 'Write', description: str(i.file_path), inputText: str(i.content) };
    case 'Edit': return { label: 'Edit', description: str(i.file_path), inputText: str(i.new_string) };
    case 'Grep': return { label: 'Grep', description: [str(i.pattern), str(i.path)].filter(Boolean).join(' em ') };
    case 'Glob': return { label: 'Glob', description: str(i.pattern) };
    case 'WebFetch': return { label: 'Web Fetch', description: str(i.url) };
    case 'WebSearch': return { label: 'Web Search', description: str(i.query) };
    case 'Agent': return { label: 'Agent', description: str(i.description) };
    case 'Task': {
      // Nome real da tool no SDK é "Task" (confirmado em webview/index.js v2.1.282: `var RE="Task"`;
      // schema real `AgentInput` em @anthropic-ai/claude-agent-sdk/sdk-tools.d.ts: description/prompt/
      // subagent_type). A extensão mapeia esse nome internamente pro renderer "Agent"
      // (`$==="Task"?"Agent":$`) e mostra "Agent: {description}" no cabeçalho (`class jD1{name="Agent"}`),
      // com o prompt como corpo IN e sem OUT — aqui só o rótulo/descrição/inputText; a renderização
      // dedicada (com status rodando/concluído) fica em Timeline.tsx.
      return { label: 'Agent', description: str(i.description), inputText: str(i.prompt) };
    }
    case 'TodoWrite': {
      // Cabeçalho real é sempre o texto fixo "Update Todos" (`class wD1{name=Vw;header(){...}}`,
      // webview/index.js v2.1.282) — nunca dinâmico. Preview em PT-BR (mesma convenção de
      // AskUserQuestion → "Pergunta"); a lista em si é renderizada à parte em Timeline.tsx.
      const todos = parseTodos(input);
      const n = todos.length;
      return { label: 'Lista de tarefas', description: n ? `${n} ${n === 1 ? 'item' : 'itens'}` : undefined };
    }
    case 'AskUserQuestion': {
      // Resumo legível das perguntas (nunca o JSON cru): usado como fallback de inputText quando não
      // há resposta formatada ainda — evita o bubble "Você respondeu: {...json...}" se algo além do
      // fluxo normal cair nesse caminho (ver toConvEvents, que prioriza a resposta de fato).
      const qs = Array.isArray(i.questions) ? (i.questions as { question?: string; header?: string }[]) : [];
      const summary = qs.map(q => q.header || q.question).filter(Boolean).join(' · ');
      return { label: 'Pergunta', description: 'o Claude quer que você escolha', inputText: summary || undefined };
    }
    case 'ExitPlanMode': return { label: 'Plano', description: typeof i.planFilePath === 'string' ? i.planFilePath : undefined, inputText: typeof i.plan === 'string' ? i.plan : '' };
    default: return { label: name, inputText: JSON.stringify(input ?? {}, null, 2) };
  }
}

function resultText(content: SdkContentBlock & { type: 'tool_result' }): string {
  if (typeof content.content === 'string') return content.content;
  return (content.content ?? []).flatMap(b => b.type === 'text' ? [b.text] : []).join('\n');
}

function resultImages(content: SdkContentBlock & { type: 'tool_result' }): string[] | undefined {
  if (typeof content.content === 'string') return undefined;
  const imgs = (content.content ?? []).flatMap(b => b.type === 'image' && b.source?.type === 'base64' && b.source.data && /^image\/[\w.+-]+$/.test(b.source.media_type ?? '')
    ? [`data:${b.source.media_type};base64,${b.source.data}`] : []);
  return imgs.length ? imgs : undefined;
}

/** Reduz a lista de mensagens do SDK ao modelo de eventos da tela. Pura e idempotente. */
export function reduceSdkMessages(messages: SdkMessage[]): ConvEvent[] {
  const out: ConvEvent[] = [];
  const toolIndex = new Map<string, number>();
  let sawInit = false;
  let n = 0;
  const nid = () => `e${++n}`;

  let prevWhen: number | undefined;
  for (const m of messages) {
    // `_when` (live.ts pushMessage): ts real da linha no histórico, instante de chegada ao vivo. A
    // distância pra mensagem anterior é a duração do thinking desta mensagem ("Pensou por 20 s").
    const mWhen = (m as { _when?: unknown })._when;
    const durMs = typeof mWhen === 'number' && prevWhen !== undefined && mWhen > prevWhen ? mWhen - prevWhen : undefined;
    if (typeof mWhen === 'number') prevWhen = mWhen;
    // Mensagem de SUBAGENTE (`parent_tool_use_id` = o tool_use da tool `Task` pai — campo real do
    // SDK, ver types.ts): nunca entra na timeline principal. Antes desta rodada (29/09/2026, ver
    // PARIDADE-agentmap.md) o campo era ignorado e o transcript inteiro do subagente vazava misturado
    // na conversa principal (texto, thinking e tool calls dele apareciam como se fossem do agente
    // raiz) — a extensão real roteia essas mensagens só pro transcript do próprio agente; aqui elas
    // alimentam `noteAgentTask` (tool calls aninhadas em `AgentTask.toolCalls`).
    if ((m.type === 'assistant' || m.type === 'user') && m.parent_tool_use_id) continue;
    if (m.type === 'system') {
      if (m.subtype === 'orion_aviso') { out.push({ id: nid(), kind: 'aviso', text: String((m as { text?: unknown }).text ?? '') }); continue; }
      if (m.subtype === 'init' && !sawInit) {
        sawInit = true;
        const parts = ['Sessão iniciada'];
        if (m.model) parts.push(`modelo ${m.model}`);
        if (m.cwd) parts.push(`pasta ${m.cwd}`);
        out.push({ id: nid(), kind: 'system', text: parts.join(' · ') });
      }
      // Hook UserPromptSubmit rejeitou o prompt (ver ConvEvent 'blocked' em types.ts): a extensão real
      // mostra o texto do bloqueio em vermelho; aqui além disso fica o botão Reenviar.
      else if ((m as Record<string, unknown>).prevent_continuation === true && typeof (m as Record<string, unknown>).content === 'string') {
        const last = [...out].reverse().find(e => e.kind === 'user');
        const u = last?.kind === 'user' ? last : undefined;
        out.push({ id: nid(), kind: 'blocked', reason: hookBlockReason((m as Record<string, unknown>).content as string), prompt: u?.text ?? '', attachments: u?.attachments });
      }
      continue;
    }
    if (m.type === 'assistant') {
      for (const b of m.message.content) {
        if (b.type === 'text' && b.text.trim()) out.push({ id: nid(), kind: 'text', text: b.text });
        else if (b.type === 'thinking' && b.thinking.trim()) out.push({ id: nid(), kind: 'thinking', text: b.thinking, ...(durMs !== undefined ? { durationMs: durMs } : {}) });
        else if (b.type === 'tool_use') {
          const d = describeTool(b.name, b.input);
          toolIndex.set(b.id, out.length);
          out.push({ id: nid(), kind: 'tool', toolUseId: b.id, name: b.name, label: d.label, description: d.description, input: b.input, inputText: d.inputText, status: 'running' });
        }
      }
      continue;
    }
    if (m.type === 'user') {
      const c = m.message.content;
      const attachments = m.message.attachments;
      const when = typeof mWhen === 'number' ? mWhen : undefined;
      const pending = (m as { _pending?: boolean })._pending ? true : undefined;
      if (typeof c === 'string') {
        if (isCompactSummary(c)) { out.push({ id: nid(), kind: 'compact', summary: c }); continue; }
        if (c.trim() || attachments?.length) out.push({ id: nid(), kind: 'user', text: c, attachments, when, pending }); continue;
      }
      for (const b of c) {
        if (b.type === 'text' && isCompactSummary(b.text)) out.push({ id: nid(), kind: 'compact', summary: b.text });
        else if (b.type === 'text' && b.text.trim()) out.push({ id: nid(), kind: 'user', text: b.text, attachments, when });
        else if (b.type === 'tool_result') {
          const idx = toolIndex.get(b.tool_use_id);
          if (idx === undefined) continue;
          const ev = out[idx];
          if (ev.kind !== 'tool') continue;
          const status: ToolStatus = b.is_error ? 'failure' : 'success';
          out[idx] = { ...ev, output: resultText(b), images: resultImages(b), isError: !!b.is_error, status };
        }
      }
      continue;
    }
    if (m.type === 'result') {
      // `usage` é do turno (entrada = input + cache lido + cache criado); `modelUsage` é o acumulado da sessão com o
      // processo quente (27/11/2026), por isso só entra sem `usage`. Mesma conta de resultTokens no runner.
      const tok = m.usage
        ? { input: (m.usage.input_tokens ?? 0) + (m.usage.cache_read_input_tokens ?? 0) + (m.usage.cache_creation_input_tokens ?? 0), output: m.usage.output_tokens ?? 0 }
        : sumModelUsage(m.modelUsage);
      out.push({ id: nid(), kind: 'result', ok: !m.is_error && m.subtype === 'success', durationMs: m.duration_ms, turns: m.num_turns, inputTokens: tok?.input, outputTokens: tok?.output, error: m.is_error ? (m.result ?? m.subtype) : undefined });
      continue;
    }
    // stream_event: parciais; a tela ao vivo trata separadamente
  }
  return out;
}

/** Estimativa grosseira de tokens: ~4 caracteres por token (como a extensão exibe no thinking). */
/**
 * Motivo curto de um bloqueio de hook. O SDK manda
 * "UserPromptSubmit operation blocked by hook:\n[<comando inteiro do hook>]: <motivo>\n\nOriginal prompt: ..."
 * — fica só o <motivo>. ponytail: o `]: ` final antes de "Original prompt" é o separador; se um
 * comando de hook tiver "]: " dentro, o motivo vem com um pedaço a mais (nunca some).
 */
export function hookBlockReason(content: string): string {
  const semPrompt = content.split('\n\nOriginal prompt:')[0];
  const i = semPrompt.lastIndexOf(']: ');
  const motivo = (i >= 0 ? semPrompt.slice(i + 3) : semPrompt.replace(/^UserPromptSubmit operation blocked by hook:\s*/, '')).trim();
  return motivo.length > 400 ? motivo.slice(0, 400) + '…' : motivo;
}

/** Rótulo do bloco de thinking: "Pensando…" enquanto streama; "Pensou por 20 s" (ou só "Pensou", sem duração) depois. */
export function thinkingLabel(streaming: boolean, durationMs?: number): string {
  if (streaming) return 'Pensando…';
  return durationMs !== undefined ? `Pensou por ${formatDuration(durationMs)}` : 'Pensou';
}

export const TOOL_NAO_TERMINOU = 'Não terminou: a sessão parou antes de a ferramenta responder (parada manual ou reinício do servidor).';
export const TOOL_CORTADA_DEPLOY = 'Interrompida pela publicação do Orion, que deu certo (o reinício derruba a sessão; ela foi retomada logo abaixo).';
/** Mesmo texto de DEPLOY_OK_MARCA em server/routes/claude.ts (tests/resume.test.ts garante que batem). */
export const DEPLOY_OK_MARCA = 'Publicação do Orion: deu certo';

/**
 * Ferramenta ainda "executando…" que NUNCA vai responder: o processo do SDK morreu (deploy reinicia o
 * orion-central: 25 vezes em 2026-09-29) ou foi parado. Antes ficava piscando pra sempre. Vira aviso
 * quando a sessão parou, ou quando já existe uma mensagem depois dela (a retomada pós-restart roda com a
 * sessão 'running', e a ferramenta velha continuaria piscando). Se essa mensagem é a retomada contando
 * que a publicação deu certo, fica neutra: foi o próprio deploy que cortou, não um erro.
 */
export function markUnfinishedTools(events: ConvEvent[], status: string): ConvEvent[] {
  const parada = status !== 'running' && status !== 'waiting';
  let depois: string | null = parada ? '' : null; // texto da próxima mensagem do usuário (null = nenhuma e sessão rodando)
  const out = [...events];
  for (let k = out.length - 1; k >= 0; k--) {
    const e = out[k];
    if (e.kind === 'user') { depois = e.text; continue; }
    if (depois === null || e.kind !== 'tool' || (e.status !== 'running' && e.status !== 'waiting')) continue;
    out[k] = depois.includes(DEPLOY_OK_MARCA)
      ? { ...e, status: 'success' as ToolStatus, isError: false, output: e.output ?? TOOL_CORTADA_DEPLOY }
      : { ...e, status: 'warning' as ToolStatus, isError: true, output: e.output ?? TOOL_NAO_TERMINOU };
  }
  return out.every((e, k) => e === events[k]) ? events : out;
}

/** Mensagem sintética que o CLI injeta depois de compactar o contexto (texto fixo do Claude Code). */
export const COMPACT_PREFIX = 'This session is being continued from a previous conversation';
/** Separa o prefixo "[Nome] " que o servidor põe na mensagem do usuário. `sintetica`: autoria do próprio Orion (não é digitada por gente, sem Editar/Reenviar). */
export function semPrefixoNome(texto: string): { nome?: string; texto: string; sintetica: boolean } {
  const m = /^\[([^\]\n]{1,40})\]\s*/.exec(texto);
  return m ? { nome: m[1], texto: texto.slice(m[0].length), sintetica: m[1] === 'Orion' } : { texto, sintetica: false };
}

export function isCompactSummary(text: string): boolean {
  return text.trimStart().startsWith(COMPACT_PREFIX);
}

export function estimateTokens(text: string): number {
  return Math.ceil((text?.length ?? 0) / 4);
}

/** Soma tokens de entrada/saída de todos os modelos usados no turno (campo modelUsage do result). */
export function sumModelUsage(mu?: Record<string, { inputTokens?: number; outputTokens?: number }>): { input: number; output: number } | undefined {
  if (!mu) return undefined;
  const entries = Object.values(mu);
  if (!entries.length) return undefined;
  let input = 0, output = 0;
  for (const e of entries) { input += e.inputTokens ?? 0; output += e.outputTokens ?? 0; }
  return { input, output };
}

export function formatTokens(n?: number): string {
  if (n === undefined) return '—';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export type DiffLine = { type: 'ctx' | 'add' | 'del'; text: string };
/** Diff unificado simples por linhas (LCS). Usado no bloco da ferramenta Edit. */
export function unifiedDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split('\n'), b = newText.split('\n');
  const n = a.length, m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: 'ctx', text: a[i] }); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i++; }
    else { out.push({ type: 'add', text: b[j] }); j++; }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return out;
}

export type CharSpan = { type: 'ctx' | 'add' | 'del'; text: string };

function mergeCharSpans(spans: CharSpan[]): CharSpan[] {
  const out: CharSpan[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && last.type === s.type) last.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

/**
 * Diff de caracteres entre duas linhas (LCS por code point — `Array.from` em vez de `split('')` pra
 * não quebrar par substituto/emoji no meio). Espelha a granularidade real da extensão: ela roda o
 * editor de diff completo do Monaco por baixo (achado em webview/index.js v2.1.282, junto de
 * `diff-review-row`/`line-insert`/`line-delete` — ou seja, é o widget inteiro, não um highlight
 * caseiro), e as decorações `char-insert`/`char-delete` marcam INTERVALOS DE CARACTERES dentro da
 * linha (confirmado no CSS: `.char-insert{background-color:var(--vscode-diffEditor-insertedTextBackground)}`,
 * `.char-delete,.inline-deleted-text{background-color:...removedTextBackground}`,
 * `.inline-deleted-text{text-decoration:line-through}` na view inline/unificada — a mesma forma que
 * a nossa `EditDiff` já usa). Reimplementamos só a granularidade (caractere, via LCS), não o widget
 * inteiro do Monaco (gutters, minimapa, linhas de revisão de acessibilidade) — fora de escopo, ver
 * PARIDADE.md. Devolve os trechos da linha ANTIGA (ctx/del) e da NOVA (ctx/add) separadamente, pra
 * cada uma ser renderizada na sua própria linha do diff unificado que já temos.
 */
export function charDiff(oldLine: string, newLine: string): { oldParts: CharSpan[]; newParts: CharSpan[] } {
  const a = Array.from(oldLine), b = Array.from(newLine);
  const n = a.length, m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const oldRaw: CharSpan[] = [], newRaw: CharSpan[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { oldRaw.push({ type: 'ctx', text: a[i] }); newRaw.push({ type: 'ctx', text: b[j] }); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) { oldRaw.push({ type: 'del', text: a[i] }); i++; }
    else { newRaw.push({ type: 'add', text: b[j] }); j++; }
  }
  while (i < n) oldRaw.push({ type: 'del', text: a[i++] });
  while (j < m) newRaw.push({ type: 'add', text: b[j++] });
  return { oldParts: mergeCharSpans(oldRaw), newParts: mergeCharSpans(newRaw) };
}

function commonPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}
function commonSuffixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

/**
 * Decide se vale a pena destacar caracteres num par de linhas del/add — ou seja, se as duas são "a
 * mesma linha, editada" e não duas linhas diferentes que calharam de ficar vizinhas no diff. Usa
 * prefixo+sufixo comum (não a contagem de contexto do LCS de `charDiff`): o LCS por caractere sozinho
 * super-estima semelhança entre linhas sem relação nenhuma, porque caracteres soltos (espaço, letras
 * comuns) casam de qualquer jeito em qualquer posição; prefixo/sufixo comum é o sinal de que existe
 * de fato uma região contígua igual, que é o padrão de uma edição real de código. Limiar: pelo menos
 * 30% da linha mais longa tem que ser prefixo/sufixo compartilhado. Linhas vazias (add/del puro, não
 * uma edição) ou muito longas (custo do LCS O(n·m)) ficam de fora.
 */
export function charDiffIfSimilar(oldLine: string, newLine: string): { oldParts: CharSpan[]; newParts: CharSpan[] } | undefined {
  if (!oldLine || !newLine) return undefined;
  const maxLen = Math.max(oldLine.length, newLine.length);
  if (maxLen === 0 || maxLen > 500) return undefined;
  const prefix = commonPrefixLen(oldLine, newLine);
  const suffix = Math.min(commonSuffixLen(oldLine, newLine), maxLen - prefix);
  if ((prefix + suffix) / maxLen < 0.3) return undefined;
  return charDiff(oldLine, newLine);
}

export type DiffLineWithParts = DiffLine & { parts?: CharSpan[] };

/**
 * Anota o diff de linha (`unifiedDiff`) com destaque de caracteres nos pares del/add que são, de
 * fato, a mesma linha reescrita (ver `charDiffIfSimilar`) — camada por cima, sem mudar `unifiedDiff`
 * (mantém os testes de linha existentes intactos, igual à extensão real, que roda diff de linha do
 * Monaco + innerChanges de caractere só quando as duas linhas são uma edição da mesma linha). Pareia
 * cada corrida contígua de del com a corrida de add que vem logo depois, 1 a 1 na ordem (sobra de um
 * lado fica sem parts — era add/del puro mesmo, não uma edição). Pura: devolve uma lista nova, não
 * muda `lines`.
 */
export function annotateCharDiffs(lines: DiffLine[]): DiffLineWithParts[] {
  const out: DiffLineWithParts[] = lines.map(l => ({ ...l }));
  let i = 0;
  while (i < out.length) {
    if (out[i].type !== 'del') { i++; continue; }
    let delEnd = i;
    while (delEnd < out.length && out[delEnd].type === 'del') delEnd++;
    let addEnd = delEnd;
    while (addEnd < out.length && out[addEnd].type === 'add') addEnd++;
    const pairCount = Math.min(delEnd - i, addEnd - delEnd);
    for (let k = 0; k < pairCount; k++) {
      const delLine = out[i + k], addLine = out[delEnd + k];
      const d = charDiffIfSimilar(delLine.text, addLine.text);
      if (d) { delLine.parts = d.oldParts; addLine.parts = d.newParts; }
    }
    i = addEnd;
  }
  return out;
}

export type TodoStatus = 'pending' | 'in_progress' | 'completed';
export type TodoItem = { content: string; status: TodoStatus };

/**
 * Lê `input.todos` de um TodoWrite de forma defensiva (nunca lança). Schema real: `TodoWriteInput` em
 * `@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts` — `{ todos: { content: string; status: "pending" |
 * "in_progress" | "completed"; activeForm: string }[] }`. A extensão real só usa `content` e `status`
 * na tela (função `gG0` + checkbox `J65` em webview/index.js v2.1.282): `activeForm` existe no schema
 * mas não aparece na UI, então não carregamos ele adiante.
 */
export function parseTodos(input: unknown): TodoItem[] {
  const i = (input ?? {}) as Rec;
  if (!Array.isArray(i.todos)) return [];
  return i.todos.map((t): TodoItem => {
    const r = (t ?? {}) as Rec;
    const status: TodoStatus = r.status === 'in_progress' || r.status === 'completed' ? r.status : 'pending';
    return { content: typeof r.content === 'string' ? r.content : '', status };
  });
}

/**
 * Rótulo de status de um Task/Agent (subagente) na linha do tempo. A extensão real não expõe esse
 * texto exato (ela tem telemetria ao vivo — tempo decorrido, tokens, contagem de tool calls do
 * subagente — funções `iU0`/`lU0` no webview; exigiria um stream de progresso por tarefa que o Orion
 * não tem hoje); aqui é o texto de progresso mínimo a partir do `ToolStatus` que já temos.
 * `'waiting'` (ver `applyPendingToolWaitStatus`) precisa do próprio caso — sem ele caía no `else`
 * final e um Task ainda aguardando aprovação aparecia rotulado "Concluído", o oposto do que é
 * verdade (bug que essa correção evita reintroduzir, achado na mesma investigação de 28/09/2026 do
 * "padrão de mensagens diferente do plugin" — ver PARIDADE.md).
 */
export function taskStatusLabel(status: ToolStatus): string {
  if (status === 'running') return 'Executando…';
  if (status === 'waiting') return 'Aguardando permissão…';
  if (status === 'failure') return 'Falhou';
  return 'Concluído';
}

/**
 * Rótulo amigável de um turno interrompido manualmente (botão Parar) — espelha o mapeamento real da
 * extensão (tabela `Qw` no webview decompilado v2.1.282: `"[Request interrupted by user]"` →
 * `"Interrupted"`, `"[Request interrupted by user for tool use]"` → `"Tool interrupted"`), traduzido
 * pro PT-BR do resto da tela. A extensão real distingue as duas variantes lendo o texto literal que o
 * próprio CLI grava no bloco de conteúdo interrompido (a última coisa da mensagem, se for exatamente
 * um desses dois sentinelas). O runner do Orion não tem esse sentinela — a interrupção aqui é uma
 * exceção de AbortController capturada no catch de `run()`, não um bloco de texto do SDK — então
 * `duringTool` vem de um sinal equivalente que já temos: havia pedido de permissão de ferramenta
 * pendente no momento do `stop()` (ver `Runner.stop`/`stopHadPendingTool` em server/claude/runner.ts).
 */
export function interruptedLabel(duringTool: boolean): string {
  return duringTool ? 'Ferramenta interrompida' : 'Interrompido';
}

/**
 * Indicador "pensando" (ícone + palavra em inglês pulsando/trocando) — mostrado enquanto o turno
 * está rodando de verdade, sem pedido de permissão pendente (ver `toConvEvents` em `live.ts`, evento
 * sintético `kind:'busy'` quando `status==='running'`). Reportado ao vivo pelo Bayerl (28/09/2026):
 * "aquela animaçãozinha... quando está pensando que fica trocando a palavra com asterisco pulsando".
 *
 * Espelha o componente real `Re` (spinner) do webview decompilado v2.1.282
 * (`/srv/orion-reference/vscode-extension/extension/webview/index.js`), lido função por função antes
 * de implementar qualquer coisa — achados completos em PARIDADE.md:
 * - **Ícone**: 6 glifos, do menor ao maior — `var sU0=["·","✢","*","✶","✻","✽"]` (inclui o asterisco
 *   literal, exatamente o que o Bayerl descreveu) — ciclados num vai-e-volta de 12 passos
 *   (`oU0=[...sU0,...[...sU0].reverse()]`) via `setInterval(...,120)`: cresce do ponto até a maior
 *   estrela e volta, em loop contínuo — é isso que dá a impressão de "pulsar" de tamanho.
 * - **Palavra**: lista real `VA1`, 84 verbos/gerúndios inventados em inglês ("Pondering",
 *   "Marinating", "Percolating", "Discombobulating", "Flibbertigibbeting" etc. — extraída do bundle
 *   via `json.loads`, não digitada à mão, pra não errar nenhuma). Sorteada sem evitar repetição
 *   (mesma função real `_e($){return $[Math.floor(Math.random()*$.length)]}`) e trocada num
 *   cronograma fixo: 2s depois de montar, +3s (5s), +5s (10s), e a cada 5s dali em diante — tabela
 *   real `[2000,3000,5000]` (índice 3+ cai no default 5000) dentro do hook `rx`/`Cq0`.
 * - **Quando aparece**: a extensão condiciona a `visiblyBusy && !permissionRequests.value.length`
 *   (arquivo real, não suposição) — ou seja, ela NÃO some no instante em que o 1º token/tool_use
 *   chega; ela fica visível a sessão inteira do turno "rodando" (inclusive com texto/ferramentas já
 *   streamando acima dela na tela), e só some quando: (a) um pedido de permissão aparece (o card de
 *   permissão toma o lugar), ou (b) o turno termina. Isso bate 1:1 com o `status` que o Orion já
 *   mantém: `'waiting'` é exatamente "há permissão pendente" e `'running'` é exatamente "rodando sem
 *   pendência" — não precisou de nenhum estado novo no runner, só ler `status` em `toConvEvents`.
 * Mantidos em **inglês** de propósito (mesma convenção já usada pra "Agent"/"Task"/"Fable"/nomes de
 * modelo neste arquivo): é a personalidade "Claude-y" do produto, e boa parte da lista são
 * portmanteaus inventados sem equivalente natural em PT-BR.
 *
 * Diferente da extensão real — que roda um efeito de "decodificação" caractere a caractere a cada
 * troca de palavra (função `A85` no webview: cursor de bloco + flicker de 2-3 caracteres com
 * `requestAnimationFrame` a cada ~40ms até assentar no texto final) — a implementação aqui troca a
 * palavra com um fade CSS simples (`key={word}` + `@keyframes cc-fade-in` em `claude.css`, ver
 * `ThinkingIndicator` em `Timeline.tsx`): mesma ideia (a troca não é um corte seco), sem reimplementar
 * o motor de scramble inteiro — decisão de escopo documentada em PARIDADE.md, mesmo espírito da
 * decisão já tomada pro diff de caractere (granularidade replicada, não o motor completo).
 */
export const SPINNER_GLYPHS = ['·', '✢', '*', '✶', '✻', '✽'] as const;
/** Sequência vai-e-volta dos glifos (12 passos: cresce do menor ao maior e volta) — `oU0` real. */
export const SPINNER_GLYPH_SEQUENCE: readonly string[] = [...SPINNER_GLYPHS, ...[...SPINNER_GLYPHS].reverse()];
/** Intervalo entre passos do ciclo de glifo, em ms — confirmado no webview (`setInterval(...,120)`). */
export const SPINNER_GLYPH_INTERVAL_MS = 120;

/** Glifo do passo N do ciclo (aceita qualquer inteiro, inclusive negativo — módulo sempre positivo). */
export function spinnerGlyphAt(step: number): string {
  const n = SPINNER_GLYPH_SEQUENCE.length;
  return SPINNER_GLYPH_SEQUENCE[((step % n) + n) % n];
}

/**
 * Lista real de palavras (função `VA1` do webview decompilado v2.1.282) — 84 verbos/gerúndios em
 * inglês, extraída do bundle com `json.loads` (não digitada à mão). Ordem alfabética, igual ao real.
 */
export const SPINNER_WORDS: readonly string[] = [
  // Tradução 1:1 das 84 palavras da extensão real (pedido do Bayerl, 2026-09-29): mesma ordem, mesma quantidade.
  'Realizando', 'Acionando', 'Concretizando', 'Assando', 'Bipando', 'Fermentando', 'Calculando', 'Cerebrando',
  'Canalizando', 'Batendo', 'Claudeando', 'Coalescendo', 'Cogitando', 'Computando', 'Combobulando', 'Maquinando',
  'Considerando', 'Contemplando', 'Cozinhando', 'Lapidando', 'Criando', 'Mastigando', 'Decifrando', 'Deliberando',
  'Determinando', 'Descombobulando', 'Fazendo', 'Efetuando', 'Elucidando', 'Encantando', 'Vislumbrando', 'Improvisando',
  'Tagarelando', 'Forjando', 'Formando', 'Brincando', 'Gerando', 'Germinando', 'Chocando', 'Pastoreando',
  'Buzinando', 'Ideando', 'Imaginando', 'Incubando', 'Inferindo', 'Manifestando', 'Marinando', 'Serpenteando',
  'Perambulando', 'Remoendo', 'Reunindo', 'Meditando', 'Rabiscando', 'Percolando', 'Perscrutando', 'Filosofando',
  'Pontificando', 'Ponderando', 'Processando', 'Ajeitando', 'Cismando', 'Reticulando', 'Ruminando', 'Tramando',
  'Carregando', 'Rebolando', 'Fervilhando', 'Amassando', 'Explorando', 'Girando', 'Refogando', 'Sacando',
  'Sintetizando', 'Pensando', 'Fuçando', 'Transmutando', 'Desdobrando', 'Desemaranhando', 'Curtindo', 'Vagando',
  'Zumbindo', 'Balançando', 'Trabalhando', 'Domando',
];

/**
 * Atraso (ms) antes da N-ésima troca de palavra (N a partir de 0, contando desde o momento em que o
 * indicador aparece) — espelha o agendamento real do hook `rx`/`Cq0` no componente `Re`: 2000ms antes
 * da 1ª troca, 3000ms antes da 2ª (5s desde o início), 5000ms antes da 3ª (10s), e 5000ms dali em
 * diante (a cada 5s) — tabela literal `let K=[2000,3000,5000];return B<K.length?K[B]:5000` no webview.
 */
export function spinnerWordDelayMs(callIndex: number): number {
  const table = [2000, 3000, 5000];
  return callIndex < table.length ? table[callIndex] : 5000;
}

/**
 * Sorteia uma palavra da lista (mesma função real `_e`: sem evitar repetição — pode repetir a mesma
 * palavra em trocas seguidas, de propósito, fiel ao original). `rand` injetável pra teste
 * determinístico (produção usa `Math.random`).
 */
export function pickSpinnerWord(words: readonly string[] = SPINNER_WORDS, rand: () => number = Math.random): string {
  if (words.length === 0) return '';
  return words[Math.floor(rand() * words.length)] ?? words[0];
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${s % 60} s`;
}

export type UsageRow = { tokens_5h: string | number; tokens_7d: string | number; tokens_total: string | number };
/** `pctLabel`: texto mostrado no lugar de "{pct}%" (ex.: "US$ 3,42") — ausente usa o padrão. */
export type UsageBar = { key: string; label: string; pct: number; pctLabel?: string; sub?: string; resetText?: string };
/** `/api/claude/usage.cost_usd`: só vem preenchido quando a conta ativa é de chave de API (sem % real — ver realUsage.ts). */
export type CostUsage = { usd_5h: number; usd_7d: number; budget_weekly: number | null } | null | undefined;

/** Uma janela de limite real (rate_limits.* do result do SDK): % de uso 0-100 e reset ISO 8601; qualquer um pode vir null. */
export type RealRateLimitWindow = { utilization: number | null; resets_at: string | null } | null | undefined;
/** Entrada de rate_limits.model_scoped[]: mesma janela, mais o rótulo que o servidor manda (ex.: "Fable"). */
export type RealModelScopedWindow = { display_name: string; utilization: number | null; resets_at: string | null };
/**
 * Formato de `rate_limits` do result do SDK (`SDKResultMessage.rate_limits` em
 * `@anthropic-ai/claude-agent-sdk`), só vem preenchido quando `rate_limits_available` é true.
 * Na prática (28/09/2026) nunca vem — ver nota "% real do limite do plano" em PARIDADE.md.
 */
export type RealRateLimits = {
  five_hour?: RealRateLimitWindow;
  seven_day?: RealRateLimitWindow;
  seven_day_sonnet?: RealRateLimitWindow;
  model_scoped?: RealModelScopedWindow[];
} | null | undefined;
/** O que `/api/claude/usage` devolve quando encontrou um result recente com limites reais. */
export type RealUsage = { subscription_type: string | null; rate_limits: RealRateLimits } | null | undefined;

/**
 * Texto "em Xm/Xh/Xd" a partir de um reset ISO 8601 real — espelha a função de formatação de reset
 * da extensão real (`b$5` no webview decompilado v2.1.282: minutos se < 1h, horas se < 24h, senão
 * dias; "em breve" se já passou). Só deve ser chamada com um `resets_at` que a API de fato mandou —
 * nunca para inventar um reset para o proxy por custo.
 */
export function formatResetIn(resetsAtIso: string | null | undefined, now = Date.now()): string | undefined {
  if (!resetsAtIso) return undefined;
  const t = Date.parse(resetsAtIso);
  if (Number.isNaN(t)) return undefined;
  const diffMs = t - now;
  if (diffMs <= 0) return 'em breve';
  const min = Math.floor(diffMs / 60_000);
  if (min < 1) return 'em breve';
  if (min < 60) return `em ${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `em ${h}h`;
  return `em ${Math.floor(h / 24)}d`;
}

/**
 * Barras de uso a partir dos limites REAIS da conta, quando `/api/claude/usage` encontrou um result
 * com `rate_limits_available: true`. Espelha a lista exata da extensão real (função `L$5` do webview
 * decompilado v2.1.282): "Sessão (5h)" ← five_hour, "Semanal (7 dias)" ← seven_day, "Semanal Sonnet"
 * ← seven_day_sonnet (só quando o plano é max/team/desconhecido — mesma condição da extensão), e uma
 * barra "Semanal {display_name}" por entrada de `model_scoped` (é daí que vem o rótulo "Fable" da
 * captura de tela). Janelas com `utilization` null são puladas, igual à extensão. Sem % nem reset
 * inventados — só o que a API mandou.
 */
export function computeRealUsageBars(real: RealRateLimits, subscriptionType: string | null | undefined, now = Date.now()): UsageBar[] {
  if (!real) return [];
  const sonnetEligible = subscriptionType === 'max' || subscriptionType === 'team' || subscriptionType == null;
  const entries: { key: string; label: string; window: RealRateLimitWindow }[] = [
    { key: '5h', label: 'Sessão (5h)', window: real.five_hour },
    { key: '7d', label: 'Semanal (7 dias)', window: real.seven_day },
    ...(sonnetEligible ? [{ key: '7d-sonnet', label: 'Semanal Sonnet', window: real.seven_day_sonnet }] : []),
    ...(real.model_scoped ?? []).map((m, i) => ({ key: `model-${i}`, label: `Semanal ${m.display_name}`, window: { utilization: m.utilization, resets_at: m.resets_at } as RealRateLimitWindow })),
  ];
  const bars: UsageBar[] = [];
  for (const e of entries) {
    if (!e.window || e.window.utilization === null || e.window.utilization === undefined) continue;
    const pct = Math.round(Math.min(100, Math.max(0, e.window.utilization)));
    bars.push({ key: e.key, label: e.label, pct, resetText: formatResetIn(e.window.resets_at, now) });
  }
  return bars;
}

/**
 * Barras de uso a partir dos tokens por janela (proxy), usado quando a API não devolveu limites
 * reais — hoje é sempre o caso (ver `computeUsageBars`/PARIDADE.md). O plano não expõe o % real nem
 * o horário de reset nesse caso; a extensão real também nunca mostra valor em dólar aqui (só
 * "Resets in Xh" quando tem o dado, ou nada), então deixamos sem legenda em vez de mostrar um número
 * que a extensão de verdade não mostra.
 */
function computeProxyUsageBars(rows: UsageRow[]): UsageBar[] {
  const sum = (k: keyof UsageRow) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const t5 = sum('tokens_5h'), t7 = sum('tokens_7d'), tt = sum('tokens_total');
  const bar = (key: string, label: string, tokens: number, ref: number): UsageBar =>
    ({ key, label, pct: Math.round(Math.min(100, Math.max(0, ref > 0 ? (tokens / ref) * 100 : 0))) });
  // ponytail: referências chutadas (o plano não expõe o teto em tokens); só valem sem limite real da API.
  return [
    bar('5h', 'Sessão (5h)', t5, 2_000_000),
    bar('7d', 'Semanal (7 dias)', t7, 20_000_000),
    bar('total', 'Limite Fable', tt, 100_000_000),
  ];
}

/**
 * Monta a resposta de um AskUserQuestion pronta pra mandar como `message` da decisão 'answer':
 * texto legível pro Claude continuar, nunca o JSON cru das perguntas/opções. Uma pergunta só → só o
 * valor escolhido; várias perguntas → uma linha "header ou pergunta: valor" por pergunta (perguntas
 * sem escolha ficam de fora). `picks[i]` é a lista de labels marcados (multiSelect) ou um texto livre.
 */
export function formatAskAnswer(questions: { header?: string; question: string }[], picks: (string[] | string)[]): string {
  const lines: string[] = [];
  questions.forEach((q, i) => {
    const p = picks[i];
    const val = Array.isArray(p) ? p.join(', ') : (p ?? '').trim();
    if (!val) return;
    lines.push(questions.length > 1 ? `${q.header || q.question}: ${val}` : val);
  });
  return lines.join('\n');
}

/**
 * Colapsa pedidos de permissão expirados consecutivos (2+) num único bubble com contagem.
 * O Runner guarda o estado de pedidos pendentes só em memória (o Map de `pending`, junto do timer
 * de 30 min e do resolve da promise); um restart do processo no meio de um pedido pendente órfa
 * esse pedido pra sempre (nem o usuário consegue responder, nem o timeout automático dispara — o
 * timer some com o processo). Numa janela de restarts seguidos (deploy), vários pedidos órfãos
 * assim se acumulam e, como a linha do tempo lista as permissões numa cauda (ver toConvEvents),
 * aparecem em sequência como uma fileira repetida de "Pedido expirado"/"Pergunta expirada".
 */
/**
 * Modo compacto da timeline (menu ⋮ > "Só pergunta e resposta"): esconde os passos do turno
 * (ferramentas e pensamento) e deixa só a mensagem da pessoa e todo texto do Claude.
 *
 * Achado pelo Danilo (13/10/2026): a versão antiga tentava adivinhar qual texto era "narração"
 * descartável (texto seguido de ferramenta antes do próximo texto). Quando uma ferramenta roda NO
 * MEIO de uma resposta só (ex.: checa algo, continua escrevendo), a heurística comia a primeira
 * metade real da resposta. Sem jeito confiável de diferenciar "vou olhar X…" de conteúdo de
 * verdade, melhor nunca comer texto: mostra todo texto do Claude, só esconde ferramenta/pensamento.
 */
export function compactarTurno(turn: ConvEvent[]): ConvEvent[] {
  return turn.filter(e => e.kind !== 'tool' && e.kind !== 'thinking');
}

/** Janela de renderização da timeline: só os últimos `visiveis` eventos (o fim, onde chegam os novos e o indicador "pensando"). */
export const JANELA_EVENTOS = 400;
export function janelaDeEventos(events: ConvEvent[], visiveis: number): { visiveis: ConvEvent[]; escondidos: number } {
  let n = Math.max(0, events.length - Math.max(1, visiveis));
  // Recua até o `user` mais próximo (tolerância de 80): a chave do 1º turno é o id do 1º evento, e cortar
  // no meio de um turno remontava o turno parcial inteiro a cada evento novo do streaming.
  for (let i = n; i > n - 80 && i > 0; i--) if (events[i].kind === 'user') { n = i; break; }
  return n === 0 ? { visiveis: events, escondidos: 0 } : { visiveis: events.slice(n), escondidos: n };
}

export function foldExpiredPermissions(events: ConvEvent[]): ConvEvent[] {
  const out: ConvEvent[] = [];
  let i = 0;
  while (i < events.length) {
    const e = events[i];
    if (e.kind === 'permission' && e.decision === 'timeout') {
      let j = i + 1;
      while (j < events.length) {
        const f = events[j];
        if (f.kind !== 'permission' || f.decision !== 'timeout') break;
        j++;
      }
      const count = j - i;
      out.push(count > 1 ? { ...e, expiredGroupCount: count } : e);
      i = j;
      continue;
    }
    out.push(e);
    i++;
  }
  return out;
}

/**
 * Qual pedido de permissão mostrar no card **docado** acima do compositor (fora da `cc-timeline` que
 * rola — ver `ClaudePage.tsx`/`Timeline.tsx`/PARIDADE.md, "Card de permissão docado"). `undefined`
 * quando não há nenhum pendente agora (o card some).
 *
 * **Por que só um, e por que o primeiro**: `server/claude/runner.ts` guarda os pedidos pendentes num
 * `Map<string, Pending>` (`l.pending`) sem NENHUMA serialização — cada chamada de `canUseTool` do SDK
 * ganha sua própria entrada (`pid = randomUUID()`); nada no runner impede duas chamadas ficarem
 * pendentes ao mesmo tempo, se o SDK despachar tool_use independentes em paralelo no mesmo turno
 * (confirmado na prática, não só por leitura de código — ver teste "duas chamadas de canUseTool... "
 * em `tests/runner.test.ts`). A extensão real tem exatamente essa mesma forma de dado — o estado
 * `permissionRequests` dela também é uma LISTA — e resolve isso sempre lendo só o primeiro elemento:
 * confirmado lendo `webview/index.js` v2.1.282 (extensão extraída em
 * `/srv/orion-reference/vscode-extension/extension/webview/`), dentro do componente que monta
 * `inputContainer`: `N=$.permissionRequests.value[0]`, e o card só é montado quando
 * `h8=dx($)` é verdadeiro, onde `function dx($){return $.permissionRequests.value.length>0&&
 * !$.promptInputActive.value}` — ou seja, SEMPRE o primeiro da lista; os demais ficam na fila,
 * invisíveis, até o primeiro ser decidido (nunca dois cards ao mesmo tempo). Reproduzido aqui: o
 * primeiro evento `kind:'permission'` ainda sem `decision` nenhuma (nem `'timeout'` — esses ficam na
 * timeline, ver `foldExpiredPermissions` acima), na ordem em que aparece no array — mesma ordem de
 * `s.pending` em `live.ts` (FIFO: o pedido mais antigo ainda esperando é o que decide primeiro).
 */
export function currentPermission(events: ConvEvent[]): Extract<ConvEvent, { kind: 'permission' }> | undefined {
  return events.find((e): e is Extract<ConvEvent, { kind: 'permission' }> => e.kind === 'permission' && e.decision === undefined);
}

/**
 * Rótulo do estado "em andamento" de um bloco de ferramenta genérico (`Tool` em Timeline.tsx) —
 * "aguardando permissão…" para um tool_use cujo pedido de permissão ainda está pendente (status
 * `'waiting'`, ver `applyPendingToolWaitStatus`), "executando…" pro caso comum. Achado numa
 * investigação de "o padrão de mensagens tá diferente do plugin" (Bayerl, ao vivo, 28/09/2026; ver
 * PARIDADE.md): antes desta rodada, TODO tool_use que precisava de aprovação já mostrava
 * "executando…" na própria linha, assim que o SDK mandava o `tool_use` — antes mesmo do usuário
 * clicar Sim, e mesmo que ele acabasse clicando Não (o comando nunca chegou a rodar). Raiz do
 * problema: `server/claude/runner.ts` descartava `opts.toolUseID` (campo real do `canUseTool` do SDK,
 * documentado em `sdk.d.ts`: "Unique identifier for this specific tool call within the assistant
 * message") ao criar o pedido de permissão — sem esse id, não havia como ligar o bloco de ferramenta
 * (que vem de `reduceSdkMessages`, a partir do `tool_use` bruto) ao pedido de permissão pendente que
 * é dele de verdade. Corrigido: `runner.ts` agora repassa `opts.toolUseID` pro evento persistido/ao
 * vivo, e `applyPendingToolWaitStatus` usa esse id real (não um heurístico por nome/input) pra marcar
 * o bloco certo como `'waiting'`.
 */
export function toolRunningLabel(status: ToolStatus): string {
  return status === 'waiting' ? 'aguardando permissão…' : 'executando…';
}

/**
 * Corrige o status de um evento `tool` que `reduceSdkMessages` já marcou como `'running'` (o SDK manda
 * o `tool_use` e a timeline mostra "executando…" na hora — antes de qualquer decisão de permissão)
 * mas que na verdade tem um pedido de permissão pendente pra ELE MESMO, ligado pelo `toolUseId` real
 * do SDK (`opts.toolUseID` do `canUseTool`, repassado por `server/claude/runner.ts` — ver
 * `toolRunningLabel`). Pura: devolve uma lista nova só quando algo muda (mesma referência de volta
 * quando `pendingToolUseIds` está vazio ou não bate com nada — evita re-render à toa); nunca mexe em
 * eventos que não são `tool`, que já têm `output`, ou cujo status não é `'running'` (uma ferramenta já
 * `success`/`failure`/`warning` não regride pra `'waiting'` só porque calhou de aparecer aqui).
 */
export function applyPendingToolWaitStatus(events: ConvEvent[], pendingToolUseIds: ReadonlySet<string> | readonly string[]): ConvEvent[] {
  const ids = pendingToolUseIds instanceof Set ? pendingToolUseIds : new Set(pendingToolUseIds);
  if (ids.size === 0) return events;
  let changed = false;
  const out = events.map(e => {
    if (e.kind === 'tool' && e.status === 'running' && ids.has(e.toolUseId)) { changed = true; return { ...e, status: 'waiting' as ToolStatus }; }
    return e;
  });
  return changed ? out : events;
}

const fmtUsd = (v: number) => `US$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Barras de uso quando a conta ativa é de chave de API (C/D, server/settings.ts): a Anthropic não dá
 * % real pra chave de API (só pra login OAuth), então mostra o gasto estimado em dólar (calculado a
 * partir dos tokens que o Orion já registra, com o preço público por modelo — server/claude/pricing.ts),
 * contra um teto semanal que o Danilo define nas Configurações (sem Admin API não tem como saber o
 * teto real da organização). Sem teto definido: mostra só o valor, sem barra de progresso (pct fica 0).
 */
export function computeApiKeyUsageBars(cost: CostUsage): UsageBar[] {
  if (!cost) return [];
  const pct7d = cost.budget_weekly ? Math.round(Math.min(100, Math.max(0, (cost.usd_7d / cost.budget_weekly) * 100))) : 0;
  return [
    { key: '5h', label: 'Sessão (5h)', pct: 0, pctLabel: fmtUsd(cost.usd_5h) },
    {
      key: '7d', label: 'Semanal (7 dias)', pct: pct7d,
      pctLabel: cost.budget_weekly ? `${fmtUsd(cost.usd_7d)} de ${fmtUsd(cost.budget_weekly)}` : fmtUsd(cost.usd_7d),
    },
  ];
}

/**
 * Barras de uso da barra lateral: usa o gasto em dólar quando a conta ativa é de chave de API
 * (`computeApiKeyUsageBars`); senão os limites reais da conta, quando `/api/claude/usage` os
 * encontrou (`computeRealUsageBars`); cai para o proxy por custo (`computeProxyUsageBars`) quando
 * não há dado real — que é o caso hoje, com o token de `claude setup-token` (ver PARIDADE.md).
 */
export function computeUsageBars(rows: UsageRow[], real?: RealUsage, now = Date.now(), costUsd?: CostUsage): UsageBar[] {
  if (costUsd) return computeApiKeyUsageBars(costUsd);
  const realBars = real ? computeRealUsageBars(real.rate_limits, real.subscription_type, now) : [];
  if (realBars.length) return realBars;
  return computeProxyUsageBars(rows);
}

/** Linha de `by_model` de GET /api/claude/usage: tokens somados (7 dias) por id de modelo da coluna `claude_sessions.model`. */
export type ModelCostRow = { model: string | null; tokens: string | number };
export type ModelAttribution = { name: string; pct: number };
/**
 * Breakdown "% do uso" por modelo da tela Conta e Uso — paridade com o bloco de atribuição da
 * extensão real (string "% of usage", classes `attribution*_QET5Ow`, componente `J11` no webview
 * v2.1.283; ver PARIDADE-seletor.md). Lá a fonte é telemetria de atribuição do servidor deles; aqui
 * o proxy são os tokens por modelo que o Orion já tem (`claude_sessions.model` + `input_tokens`/`output_tokens`, janela de
 * 7 dias agregada no servidor). Ids de modelo diferentes com o mesmo alias conhecido são somados sob
 * o rótulo do seletor (ex.: claude-sonnet-* → "Sonnet", via `matchModelAlias`/`MODEL_LABEL`); id sem
 * alias conhecido fica com o id cru; sessão sem modelo resolvido (null) é pulada — sem rótulo não há
 * o que atribuir. Ordena por % desc (mesma `iW0` real) e arredonda como a real (`Math.round`).
 * Lista vazia quando não há token nenhum — o bloco não aparece (sem % inventado de divisão por zero).
 */
export function computeModelAttribution(rows: ModelCostRow[] | null | undefined): ModelAttribution[] {
  const byName = new Map<string, number>();
  for (const r of rows ?? []) {
    if (!r.model) continue;
    const alias = matchModelAlias(r.model);
    const name = alias !== 'default' ? MODEL_LABEL[alias] : r.model;
    byName.set(name, (byName.get(name) ?? 0) + (Number(r.tokens) || 0));
  }
  let total = 0;
  for (const v of byName.values()) total += v;
  if (total <= 0) return [];
  return [...byName.entries()]
    .map(([name, tokens]) => ({ name, pct: Math.round((tokens / total) * 100) }))
    .sort((a, b) => b.pct - a.pct);
}

export function relativeTime(ts: number, now = Date.now()): string {
  const d = Math.max(0, now - ts);
  const min = Math.round(d / 60_000);
  if (min < 1) return 'agora';
  if (min < 60) return `${min}m`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** Filtro combinado da lista de sessões: termo (título ou projeto), projeto exato e só-ativas. Pura. */
export type SessionFilter = { term?: string; project?: string; activeOnly?: boolean; userId?: number };
export function filterSessions(sessions: SessionSummary[], f: SessionFilter): SessionSummary[] {
  const term = (f.term ?? '').trim().toLowerCase();
  return sessions.filter(s => {
    if (f.project && s.project !== f.project) return false;
    if (f.activeOnly && s.status !== 'running' && s.status !== 'waiting') return false;
    if (f.userId !== undefined && s.userId !== f.userId) return false;
    if (term) {
      const hit = s.title.toLowerCase().includes(term)
        || (s.project ?? '').toLowerCase().includes(term)
        || (s.projectName ?? '').toLowerCase().includes(term);
      if (!hit) return false;
    }
    return true;
  });
}

/**
 * Como a extensão agrupa a lista lateral: nenhum agrupamento (um grupo só), por projeto, por
 * recência, ou por pasta nomeada manual (`'folder'`, ver PARIDADE.md item 12 da seção 13). Os três
 * primeiros são automáticos, derivados só das sessões (nunca persistidos — `useState` local em
 * Sidebar.tsx, reseta a cada reload); `'folder'` é o modo ADICIONAL novo, que lê uma lista à parte
 * de pastas persistidas (`folders`, 4º parâmetro de `groupSessions` abaixo) — não substitui os
 * outros três, que continuam funcionando exatamente como antes.
 */
export type GroupBy = 'none' | 'project' | 'recency' | 'folder';
export type SessionGroup = { key: string; label: string; sessions: SessionSummary[] };

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * `folders`: só usado pelo critério `'folder'` — lista de pastas nomeadas persistidas (`GET
 * /api/claude/session-groups`), na ordem em que foram criadas (`createdAt` ascendente; sem
 * reordenação manual nesta rodada, ver PARIDADE.md). Parâmetro novo, opcional (default `[]`) — não
 * quebra nenhuma chamada existente com `'none'`/`'project'`/`'recency'`.
 */
export function groupSessions(sessions: SessionSummary[], groupBy: GroupBy, now = Date.now(), folders: SessionGroupInfo[] = []): SessionGroup[] {
  if (groupBy === 'folder') {
    // Diferente de 'project' (grupo só existe se alguma sessão tiver aquele projeto): uma pasta é uma
    // entidade persistida à parte das sessões, então aparece mesmo vazia (usuário acabou de criar,
    // ainda não moveu nada pra dentro) — ordenada pela ordem de criação, nunca alfabética.
    const byId = new Map(folders.map(f => [f.id, f] as const));
    const out: SessionGroup[] = [...folders].sort((a, b) => a.createdAt - b.createdAt)
      .map(f => ({ key: `folder:${f.id}`, label: f.name, sessions: [] as SessionSummary[] }));
    const byKey = new Map(out.map(g => [g.key, g] as const));
    const ungrouped: SessionSummary[] = [];
    for (const s of sessions) {
      // Sem groupId, ou groupId de uma pasta que não existe mais na lista atual (apagada) — cai em
      // "Sem pasta" em vez de sumir da lateral (nunca perde uma sessão de vista).
      const g = s.groupId ? byKey.get(`folder:${s.groupId}`) : undefined;
      if (g && byId.has(s.groupId!)) g.sessions.push(s); else ungrouped.push(s);
    }
    out.push({ key: 'ungrouped', label: 'Sem pasta', sessions: ungrouped });
    return out;
  }
  if (groupBy === 'project') {
    const byKey = new Map<string, SessionGroup>();
    for (const s of sessions) {
      const key = s.project ?? '__sem_projeto__';
      const label = s.projectName ?? s.project ?? 'Sem projeto';
      if (!byKey.has(key)) byKey.set(key, { key, label, sessions: [] });
      byKey.get(key)!.sessions.push(s);
    }
    return [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label, 'pt-BR'));
  }
  if (groupBy === 'recency') {
    const today = startOfDay(now);
    const dayMs = 86_400_000;
    const buckets: Record<'today' | 'yesterday' | 'week' | 'older', SessionSummary[]> = { today: [], yesterday: [], week: [], older: [] };
    for (const s of sessions) {
      const diffDays = Math.round((today - startOfDay(s.updatedAt)) / dayMs);
      if (diffDays <= 0) buckets.today.push(s);
      else if (diffDays === 1) buckets.yesterday.push(s);
      else if (diffDays <= 7) buckets.week.push(s);
      else buckets.older.push(s);
    }
    return ([
      { key: 'today', label: 'Hoje', sessions: buckets.today },
      { key: 'yesterday', label: 'Ontem', sessions: buckets.yesterday },
      { key: 'week', label: 'Esta semana', sessions: buckets.week },
      { key: 'older', label: 'Mais antigas', sessions: buckets.older },
    ] satisfies SessionGroup[]).filter(g => g.sessions.length > 0);
  }
  return [{ key: 'all', label: 'Sem grupo', sessions }];
}

/**
 * Histórico de mensagens do usuário nesta sessão, mais recente primeiro — espelha `cx()` no webview
 * decompilado v2.1.282 da extensão real: filtra os eventos `kind: 'user'`, pega o texto, descarta
 * vazio/só espaço, e inverte (a lista de eventos é cronológica, mais antiga primeiro; o recall quer o
 * oposto — item [0] é o último enviado). Alimenta o ciclo ArrowUp/ArrowDown do compositor
 * (ver `cycleMessageIndex`).
 */
export function messageHistory(events: ConvEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.kind !== 'user') continue;
    const t = e.text.trim();
    if (t) out.push(t);
  }
  return out.reverse();
}

/** Estado do ciclo de recall de mensagens: índice atual no histórico (-1 = fora do ciclo) e o rascunho original salvo antes de começar a ciclar. */
export type CycleState = { index: number; saved: string };
export type CycleResult = { index: number; saved: string; text: string };

/**
 * Passo puro do ciclo ArrowUp(-1)/ArrowDown(1) pelo histórico de mensagens — mesma lógica de
 * `cycleMessage` (a função `q`, dentro do hook `Cq0`) no webview decompilado v2.1.282: na 1ª
 * ArrowUp guarda o texto atual em `saved` e mostra o item mais recente (índice 0); ArrowUp de novo
 * avança pro item seguinte mais antigo; no item mais antigo, ArrowUp não dá a volta — retorna null
 * (deixa o comportamento padrão da tecla acontecer). ArrowDown volta em direção ao mais recente e,
 * a partir do índice 0, restaura `saved` — o rascunho **original**, exatamente como estava antes de
 * começar a ciclar (mesmo que o meio do ciclo tenha sido editado: só o texto salvo no início conta).
 * ArrowDown fora de um ciclo (index -1) não faz nada — null. Sem histórico, sempre null. A checagem
 * de "o cursor está no início/fim do texto" (só aí a tecla vira recall) é responsabilidade de quem
 * chama, não desta função — aqui é só o índice.
 */
export function cycleMessageIndex(direction: -1 | 1, state: CycleState, history: string[], currentInput: string): CycleResult | null {
  if (history.length === 0) return null;
  if (direction === -1) {
    if (state.index === -1) return { index: 0, saved: currentInput, text: history[0] };
    if (state.index < history.length - 1) return { index: state.index + 1, saved: state.saved, text: history[state.index + 1] };
    return null;
  }
  if (state.index === -1) return null;
  if (state.index > 0) return { index: state.index - 1, saved: state.saved, text: history[state.index - 1] };
  return { index: -1, saved: state.saved, text: state.saved };
}

/**
 * URL pra buscar de volta a imagem de um anexo já enviado — alimenta a miniatura clicável do
 * histórico (`Attachments` em Timeline.tsx) e o popup de imagem (`Lightbox.tsx`, 28/09/2026, pedido
 * ao vivo do Bayerl: "a thumbnail de imagem... copia a regra, UI... do plugin de claude code pra
 * ficar 100% igual" — ver PARIDADE.md pro achado completo no webview decompilado da extensão real).
 * Só imagens: `kind !== 'image'`, ou faltando `path`/`media_type` (anexo persistido ANTES desta
 * rodada, quando a nota compacta só guardava kind/name/media_type — ver `UserAttachment` em
 * types.ts), devolve `undefined` — quem chama cai pro chip de sempre (ícone + nome, sem link), nunca
 * um `<img>` quebrado apontando pra uma URL sem sentido. O arquivo em si já existe no servidor desde
 * o upload (`server/routes/claude.ts`, endpoint `POST /api/claude/uploads` salva em
 * `<uploadRoot>/<user_id>/<uuid>-<nome>` e NUNCA apaga depois de usado num turno) — só faltava uma
 * rota pra servir de volta; `GET /api/claude/attachments` (mesmo arquivo) é essa rota, `type` restrito
 * à lista real de mídia de imagem que o SDK aceita (`IMAGE_MEDIA_TYPES`, mesma constante de
 * `attachmentBlocks` em runner.ts) pra nunca refletir um Content-Type arbitrário vindo da query.
 */
export function attachmentImageUrl(a: { kind: 'image' | 'file'; media_type?: string; path?: string }): string | undefined {
  if (a.kind !== 'image' || !a.path || !a.media_type) return undefined;
  return `/api/claude/attachments?path=${encodeURIComponent(a.path)}&type=${encodeURIComponent(a.media_type)}`;
}

/**
 * "Mapa de agentes" (Agent map) — pedido ao vivo do Bayerl 28/09/2026, retomando o que a rodada de
 * Task/Agent (ver `taskStatusLabel` acima) tinha deixado de fora de propósito: telemetria de tempo
 * decorrido e tokens por subagente. Achados completos, com citações do webview decompilado real
 * (v2.1.282 e v2.1.283) e do `.d.ts` do Agent SDK, em PARIDADE.md — resumo aqui:
 * - A extensão real tem um painel de verdade (`title:"Agent map"`) com uma árvore raiz→agentes.
 * - Duração de cada agente (`b85`/`v85` no webview real): enquanto roda, `Date.now()-startTime`
 *   (`startTime` é observado no CLIENTE no instante em que o `tool_use` chega, não um timestamp de
 *   servidor — a extensão real faz exatamente isso também); depois de terminar, prefere
 *   `usage.durationMs` (quando `status==="finished"`) sobre o `endTime-startTime` computado; abaixo
 *   de 1s, não mostra nada.
 * - Tokens (`usage.totalTokens`): vêm de um campo REAL do SDK, `SDKUserMessage.tool_use_result`
 *   (`sdk.d.ts`: "Structured tool output... For the Agent/Task tool the completed shape is the
 *   subagent's final report... plus run totals — render from it instead of parsing the tool_result
 *   text"), forma `AgentOutput` (`sdk-tools.d.ts`, branch `status:"completed"`:
 *   `totalTokens`/`totalToolUseCount`/`totalDurationMs`). O runner do Orion já persiste a mensagem
 *   inteira do SDK (`server/claude/runner.ts`: `appendEvent(id, m.type, m)`), então esse campo,
 *   quando o SDK o populam, já chega ao front sem nenhuma mudança de backend — não confirmado ao vivo
 *   em produção nesta rodada (sem acesso a credenciais de banco neste ambiente); ver PARIDADE.md.
 */

/**
 * Lê `tool_use_result` (ver `SdkMessage` em types.ts) de forma defensiva, nunca lança. Só devolve
 * algo quando o SDK realmente mandou a forma `AgentOutput` com `status:"completed"` E pelo menos um
 * dos 3 totais é um número de verdade — nunca inventa um campo ausente (um subagente disparado em
 * background, por exemplo, chega com `status:"async_launched"`, sem totais ainda: `undefined`, de
 * propósito, não um objeto vazio).
 */
export function parseAgentTaskUsage(toolUseResult: unknown): AgentTaskUsage | undefined {
  if (typeof toolUseResult !== 'object' || toolUseResult === null) return undefined;
  const r = toolUseResult as Rec;
  if (r.status !== 'completed') return undefined;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const totalTokens = num(r.totalTokens);
  const toolUses = num(r.totalToolUseCount);
  const durationMs = num(r.totalDurationMs);
  if (totalTokens === undefined && toolUses === undefined && durationMs === undefined) return undefined;
  return { totalTokens, toolUses, durationMs };
}

/**
 * Atualiza o mapa de subagentes (`LiveState.agentTasks`, ver live.ts) a partir de UMA mensagem do SDK
 * já reduzida — usado tanto por `fromRows` (histórico reconstruído, `when` = `ts` real da linha)
 * quanto por `applyLive` (mensagem ao vivo do SSE, `when` = instante observado no navegador). Pura:
 * devolve a MESMA referência quando nada muda (mesma disciplina de `applyPendingToolWaitStatus`) —
 * cria uma entrada nova só no `tool_use` da tool `Task` (nunca sobrescreve uma já existente com o
 * mesmo id — o SDK não repete `tool_use.id`), e só fecha (status final + `endedAt` + `usage`) no
 * `tool_result` casado por `tool_use_id`, e só se ainda não tiver sido fechada antes (protege o
 * `endedAt`/`usage` REAIS de uma reconexão/replay que reenvie o mesmo `tool_result` com um `when`
 * mais novo, o que aconteceria toda vez que `fromRows` roda de novo num reconnect do SSE).
 */
export function noteAgentTask(tasks: Record<string, AgentTask>, message: SdkMessage, when: number): Record<string, AgentTask> {
  if (message.type === 'assistant') {
    // Mensagem DO PRÓPRIO subagente (`parent_tool_use_id` aponta pro Task pai — ver types.ts):
    // cada `tool_use` dela vira uma tool call aninhada em `AgentTask.toolCalls` (a lista
    // `innerCallList` real, ver PARIDADE-agentmap.md), nunca uma entrada nova no mapa de tasks.
    // Parent desconhecido (histórico truncado, ou mensagem chegou antes do tool_use do Task —
    // não deveria acontecer, o SDK emite o Task primeiro): ignora, nunca inventa um task.
    const parent = message.parent_tool_use_id;
    if (parent) {
      const cur = tasks[parent];
      if (!cur) return tasks;
      let calls: AgentToolCall[] | undefined;
      for (const b of message.message.content) {
        if (b.type !== 'tool_use') continue;
        const existing = calls ?? cur.toolCalls ?? [];
        if (existing.some(x => x.toolUseId === b.id)) continue;
        const d = describeTool(b.name, b.input);
        calls = [...existing, { toolUseId: b.id, name: b.name, label: d.label, description: d.description, status: 'running' }];
      }
      return calls ? { ...tasks, [parent]: { ...cur, toolCalls: calls } } : tasks;
    }
    let next: Record<string, AgentTask> | undefined;
    for (const b of message.message.content) {
      if (b.type !== 'tool_use' || b.name !== 'Task' || tasks[b.id] || next?.[b.id]) continue;
      const i = (b.input ?? {}) as Rec;
      const entry: AgentTask = {
        toolUseId: b.id,
        description: typeof i.description === 'string' ? i.description : b.name,
        subagentType: typeof i.subagent_type === 'string' ? i.subagent_type : undefined,
        status: 'running',
        startedAt: when,
      };
      next = { ...(next ?? tasks), [b.id]: entry };
    }
    return next ?? tasks;
  }
  if (message.type === 'user') {
    const c = message.message.content;
    if (typeof c === 'string') return tasks;
    // tool_result DE DENTRO do subagente (mesmo `parent_tool_use_id`): fecha a tool call aninhada
    // casada por `tool_use_id` — nunca regride uma call já fechada (mesma proteção de replay do
    // fechamento de task logo abaixo). O tool_result que fecha o PRÓPRIO Task vem sem parent
    // (mensagem do agente raiz) e segue no caminho de sempre.
    const parent = message.parent_tool_use_id;
    if (parent) {
      const cur = tasks[parent];
      if (!cur?.toolCalls?.length) return tasks;
      let calls = cur.toolCalls;
      let changed = false;
      for (const b of c) {
        if (b.type !== 'tool_result') continue;
        const i = calls.findIndex(x => x.toolUseId === b.tool_use_id);
        if (i === -1 || (calls[i].status !== 'running' && calls[i].status !== 'waiting')) continue;
        const status: ToolStatus = b.is_error ? 'failure' : 'success';
        calls = calls.map((x, k) => (k === i ? { ...x, status } : x));
        changed = true;
      }
      return changed ? { ...tasks, [parent]: { ...cur, toolCalls: calls } } : tasks;
    }
    let next: Record<string, AgentTask> | undefined;
    for (const b of c) {
      if (b.type !== 'tool_result') continue;
      const cur = (next ?? tasks)[b.tool_use_id];
      if (!cur || cur.endedAt !== undefined) continue;
      const usage = parseAgentTaskUsage(message.tool_use_result);
      const closed: AgentTask = { ...cur, status: b.is_error ? 'failure' : 'success', endedAt: when, usage };
      next = { ...(next ?? tasks), [b.tool_use_id]: closed };
    }
    return next ?? tasks;
  }
  return tasks;
}

/**
 * Duração de um subagente pra exibir no card do Mapa de agentes — mesma prioridade da extensão real
 * (funções `b85`/`v85` do webview decompilado, ver PARIDADE.md): rodando/aguardando, tempo decorrido
 * até `now`; terminado com sucesso, prefere `usage.durationMs` (o total que o próprio SDK reportou)
 * sobre o `endedAt-startedAt` computado; terminado com falha (ou outro status), o inverso — prefere o
 * computado. `undefined` sem nenhum dado de tempo, ou quando o resultado é menor que 1s (mesmo
 * limiar da extensão real — não vale a pena mostrar durações irrisórias).
 */
export function agentTaskDuration(task: AgentTask, now: number): number | undefined {
  if (task.status === 'running' || task.status === 'waiting') {
    return task.startedAt === undefined ? undefined : now - task.startedAt;
  }
  const computed = task.startedAt !== undefined && task.endedAt !== undefined && task.endedAt > task.startedAt
    ? task.endedAt - task.startedAt : undefined;
  const reported = task.usage?.durationMs !== undefined && task.usage.durationMs > 0 ? task.usage.durationMs : undefined;
  const ms = task.status === 'success' ? (reported ?? computed) : (computed ?? reported);
  return ms === undefined || ms < 1000 ? undefined : ms;
}

/** Formata uma duração de subagente no estilo compacto do print do Bayerl ("25m 44s"). */
export function formatAgentDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m === 0 ? `${s}s` : `${m}m ${s}s`;
}

/**
 * Total de tokens (entrada+saída) já gastos nesta sessão, somando todos os turnos já concluídos —
 * mesma soma que já alimenta o "N↑ / N↓ tokens" do `Result` em Timeline.tsx (`sumModelUsage`), só que
 * acumulada pra sessão inteira em vez de por turno. Usado como a meta do nó raiz do Mapa de agentes.
 * `undefined` sem nenhum turno concluído ainda — nunca mostra "0 tokens" fabricado antes do 1º turno
 * terminar.
 */
export function sumSessionTokens(events: ConvEvent[]): number | undefined {
  let total: number | undefined;
  for (const e of events) {
    if (e.kind !== 'result') continue;
    total = (total ?? 0) + (e.inputTokens ?? 0) + (e.outputTokens ?? 0);
  }
  return total;
}

/** `LiveState.agentTasks` (mapa por `toolUseId`) como lista ordenada pro Mapa de agentes — ordem de
 * disparo (`startedAt` crescente); entradas sem `startedAt` (não deveria acontecer na prática, já que
 * `noteAgentTask` sempre grava um `startedAt`) vão por último, de forma estável. */
export function agentTaskList(tasks: Record<string, AgentTask>): AgentTask[] {
  return Object.values(tasks).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
}

/**
 * Correção de view dos subagentes a partir dos pedidos de permissão pendentes AGORA — mesmo papel de
 * `applyPendingToolWaitStatus` acima, só que pro mapa de agentes: uma tool call aninhada cujo
 * `toolUseId` tem permissão pendente vira `'waiting'`, e o próprio subagente (se ainda `'running'`)
 * vira `'waiting'` quando é ELE que está travado (o Task em si pendente, ou alguma call aninhada
 * dele). Espelha o `vS(permissionRequests)` real (webview v2.1.283: um Set de `agentId` dos pedidos
 * pendentes, consultado por `oE1`/`CS` pra pintar o dot de "waiting") — adaptado: o Orion não tem
 * `agentId` no pedido, mas tem o `toolUseID` real do SDK (repassado por server/claude/runner.ts
 * desde a correção de 28/09), e o agrupamento por `parent_tool_use_id` liga esse id à call do
 * subagente dono. Pura, referência preservada quando nada muda; nunca regride um status final.
 */
export function applyPendingToAgentTasks(tasks: AgentTask[], pendingToolUseIds: ReadonlySet<string> | readonly string[]): AgentTask[] {
  const ids = pendingToolUseIds instanceof Set ? pendingToolUseIds : new Set(pendingToolUseIds);
  if (ids.size === 0) return tasks;
  let changed = false;
  const out = tasks.map(t => {
    let calls = t.toolCalls;
    let callsChanged = false;
    if (calls?.length) {
      const mapped = calls.map(c => (c.status === 'running' && ids.has(c.toolUseId) ? { ...c, status: 'waiting' as ToolStatus } : c));
      if (mapped.some((c, i) => c !== calls![i])) { calls = mapped; callsChanged = true; }
    }
    const waitingSelf = t.status === 'running' && (ids.has(t.toolUseId) || (calls?.some(c => c.status === 'waiting') ?? false));
    if (!callsChanged && !waitingSelf) return t;
    changed = true;
    return { ...t, ...(waitingSelf ? { status: 'waiting' as ToolStatus } : {}), ...(callsChanged ? { toolCalls: calls } : {}) };
  });
  return changed ? out : tasks;
}

/**
 * Estado do dot do "agents pill" (gatilho do Mapa de agentes no rodapé do compositor, perto do model
 * pill — ver PARIDADE-agentmap.md). Porta `oE1` real (webview v2.1.283): "waiting" se algum agente
 * trabalha travado numa permissão, senão "running" se algum trabalha, senão "failed" se algum falhou,
 * senão "idle". Espera a lista JÁ corrigida por `applyPendingToAgentTasks` (o `'waiting'` daqui é o
 * `J.has(Y.taskId)` de lá).
 */
export type AgentsPillDot = 'waiting' | 'running' | 'failed' | 'idle';
export function agentsPillDot(tasks: AgentTask[]): AgentsPillDot {
  let running = false, failed = false;
  for (const t of tasks) {
    if (t.status === 'waiting') return 'waiting';
    if (t.status === 'running') running = true;
    else if (t.status === 'failure') failed = true;
  }
  return running ? 'running' : failed ? 'failed' : 'idle';
}

/** Contagem do pill — porta `pS` real (`r41`: `status==="working"`): só agentes ATIVOS contam; o
 * `'waiting'` do Orion é um "working travado em permissão", então conta também. */
export function agentsPillCount(tasks: AgentTask[]): number {
  return tasks.filter(t => t.status === 'running' || t.status === 'waiting').length;
}

/** Rótulo do pill — porta `$P1` real (`"${N} agent(s)"`), em PT-BR como o resto da tela. */
export function agentsPillCountLabel(n: number): string {
  return `${n} ${n === 1 ? 'agente' : 'agentes'}`;
}

/** Tooltip/aria do pill por estado do dot — porta a tabela `CJ5` real, traduzida. */
export function agentsPillTitle(dot: AgentsPillDot): string {
  switch (dot) {
    case 'waiting': return 'Um agente aguarda sua permissão · Clique para abrir o Mapa de agentes';
    case 'running': return 'Agentes trabalhando · Clique para abrir o Mapa de agentes';
    case 'failed': return 'Um agente falhou · Clique para abrir o Mapa de agentes';
    default: return 'Clique para abrir o Mapa de agentes';
  }
}

/**
 * Linhas dobráveis de subagente com overflow (`focus-subagent-row`/`focus-subagent-overflow-row`
 * reais — ver PARIDADE-agentmap.md): até 3 linhas visíveis; com 4, todas (a 4ª no lugar da linha de
 * overflow — não vale a pena esconder UMA atrás de uma linha do mesmo tamanho); com 5+, 3 visíveis e
 * o resto colapsado numa linha "+N outros agentes". Porta exata de `oU0`/`HA1=3` do webview v2.1.283.
 */
export const AGENT_ROWS_VISIBLE = 3;
export function splitAgentRows<T>(tasks: T[]): { visible: T[]; overflow: T[] } {
  if (tasks.length <= AGENT_ROWS_VISIBLE + 1) return { visible: tasks, overflow: [] };
  return { visible: tasks.slice(0, AGENT_ROWS_VISIBLE), overflow: tasks.slice(AGENT_ROWS_VISIBLE) };
}

/** Rótulo de uma linha de subagente — porta `sU0` real (`summary ?? recentTools.at(-1)`; igual à
 * descrição ou ausente → só a descrição): aqui o "último tool" vem da última call aninhada já vista
 * (`toolCalls`, dado real do stream — o Orion não tem o campo `summary` do progress dedicado real). */
export function agentRowLabel(task: AgentTask): string {
  const last = task.toolCalls?.at(-1);
  const recent = last ? (last.description ?? last.label) : undefined;
  if (recent === undefined || recent === task.description) return task.description;
  return `${task.description}: ${recent}`;
}

/** Meta de uma linha de subagente — porta `$V0`+`nU0` reais: `[tokens, ferramentas,] decorrido`.
 * Sem `usage` do SDK (o caso comum ao vivo), a contagem de ferramentas vem das calls aninhadas já
 * observadas — dado real do stream, não inventado; sem nada, só o decorrido. */
export function agentRowMeta(task: AgentTask, now: number): string {
  const elapsed = formatAgentDuration(Math.max(0, (task.endedAt ?? now) - (task.startedAt ?? now)));
  const u = task.usage;
  if (u?.totalTokens !== undefined && u.totalTokens > 0) {
    const tools = u.toolUses ?? task.toolCalls?.length ?? 0;
    return [`${formatTokens(u.totalTokens)} tokens`, `${tools} ${tools === 1 ? 'ferramenta' : 'ferramentas'}`, elapsed].join(' · ');
  }
  const n = task.toolCalls?.length ?? 0;
  return n > 0 ? `${n} ${n === 1 ? 'ferramenta' : 'ferramentas'} · ${elapsed}` : elapsed;
}

/** Rótulo da linha de overflow — porta `tU0` real (`"+N more agent(s)"`), em PT-BR. */
export function agentOverflowLabel(n: number): string {
  return n === 1 ? '+1 outro agente' : `+${n} outros agentes`;
}

/** Meta da linha de overflow — porta `eU0` real: duração COMBINADA (soma dos decorridos) sempre;
 * tokens+ferramentas somados na frente só quando algum `usage` real chegou (tokens > 0). */
export function agentOverflowMeta(tasks: AgentTask[], now: number): string {
  let tokens = 0, tools = 0, combined = 0;
  for (const t of tasks) {
    if (t.usage) { tokens += t.usage.totalTokens ?? 0; tools += t.usage.toolUses ?? 0; }
    if (t.startedAt !== undefined) combined += Math.max(0, (t.endedAt ?? now) - t.startedAt);
  }
  const comb = `${formatAgentDuration(combined)} combinados`;
  if (tokens <= 0) return comb;
  return [`${formatTokens(tokens)} tokens`, `${tools} ${tools === 1 ? 'ferramenta' : 'ferramentas'}`, comb].join(' · ');
}

/**
 * Validação ao vivo do nome de worktree digitado no compositor (Composer.tsx, seletor "Worktree" —
 * ver PARIDADE.md seção 14) — MESMA regra da extensão real (função `fF0` no webview decompilado
 * v2.1.283): só letras/números/ponto/hífen/sublinhado, até 64 caracteres, nunca "." nem ".." nem
 * contendo "..", nunca termina em "." nem ".lock", nunca é ".git" (mesmo com pontos finais ou
 * maiúsculas). Mensagens em PT-BR, igual ao resto da tela. Duplicada de propósito em
 * `server/claude/worktree.ts` (mesma regra, nunca importada de lá pra cá): esta função aqui é só
 * conveniência de UI (mostra o erro cedo, sem round-trip); o servidor sempre revalida antes de
 * qualquer `git worktree add` — nunca confia neste resultado.
 */
export function validateWorktreeName(name: string): string | null {
  if (!name) return 'nome é obrigatório';
  if (name.length > 64) return 'nome deve ter até 64 caracteres';
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) return 'use só letras, números, pontos, hífens e sublinhados';
  if (name === '.' || name === '..' || name.includes('..')) return 'nome não pode ser "." nem ".." nem conter ".."';
  if (name.endsWith('.') || name.endsWith('.lock')) return 'nome não pode terminar em "." nem ".lock"';
  if (name.toLowerCase().replace(/\.+$/, '') === '.git') return 'nome não pode ser ".git"';
  return null;
}

/**
 * Nome do worktree de uma sessão, a partir do `cwd` já exposto por `ApiSession` — sem coluna nova no
 * Postgres (decisão de escopo, ver PARIDADE.md seção 14). Espelha a checagem real da extensão
 * (`worktree.value.path !== defaultCwd.value` — só mostra pill/banner quando a sessão está FORA do
 * cwd padrão do projeto), adaptada: aqui não existe um objeto `worktree` com `.name` próprio vindo do
 * host — o nome é sempre o último segmento do `cwd`, porque toda sessão em worktree tem seu `cwd`
 * calculado como `<worktreesBaseDir(project.path)>/<nome>` (ver `server/claude/worktree.ts`), então o
 * último segmento do caminho É o nome que o usuário digitou. `null` quando a sessão está na raiz do
 * projeto (sem worktree) ou quando falta `cwd`/`projectPath` pra comparar.
 */
export function sessionWorktreeName(cwd: string | null | undefined, projectPath: string | null | undefined): string | null {
  if (!cwd || !projectPath) return null;
  const norm = (p: string) => p.replace(/\/+$/, '');
  const c = norm(cwd);
  // Só é worktree o que mora na pasta irmã `<projeto>-worktrees/` (convenção de server/claude/worktree.ts).
  // Sessão movida de projeto continua no cwd antigo: isso não é worktree e não ganha pill.
  const base = `${norm(projectPath)}-worktrees/`;
  if (!c.startsWith(base)) return null;
  const segs = c.split('/').filter(Boolean);
  return segs.length ? segs[segs.length - 1] : null;
}

/**
 * Ditado por voz no compositor (Composer.tsx) — item 7 da seção 13 do PARIDADE.md ("Ditado por voz
 * no compositor"), até esta rodada listado como achado por NOME DE CLASSE sem confirmação de lógica
 * funcional. Investigado e CONFIRMADO como feature real nesta rodada (29/09/2026), lendo o webview
 * decompilado v2.1.283 (`/srv/orion-reference-2.1.283/webview/index.js`, versão mais nova indicada
 * como preferencial pela própria seção 13): as classes `micButton`/`micIcon`/`micIconPuck`/
 * `micTooltip`/`micTooltipError`/`micTooltipShortcut`/`recording`/`voiceInterim` vivem TODAS no MESMO
 * objeto de CSS module (`var O7={...}`) do Composer, junto com `messageInput`/
 * `attachedFilesContainer`/`inputContainer` — não é CSS órfão. O botão é guardado por
 * `X.speechToTextEnabled`/`X.speechToTextMicDenied` (getters reais na classe `ED1`, lendo config da
 * conexão), mostra `aria-label` dinâmico ("Voice dictation"/"Stop recording"/"Microphone access
 * denied"/"Dictation error: {msg}") e o tooltip mostra "Tap or hold to record" + o atalho real
 * (`⌘D`/`Ctrl+D`, função `j11()` detecta Mac por UA/platform — CONFIRMADO no código, não suposto).
 *
 * **Achado que CORRIGE a suspeita original do pedido**: `voiceRecordingStarted`/
 * `voiceRecordingStopped` são mesmo sons de acessibilidade DO PRÓPRIO EDITOR (registrados como
 * `accessibility.signals.voiceRecordingStarted`/`Stopped` numa classe `u2`/catálogo genérico de sinais
 * que também registra `errorAtPosition`/`format`/`save`/`progress` — nada específico da extensão
 * Claude Code) — MAS isso não significa que a feature de voz seja falsa: a suspeita era só sobre ESSA
 * evidência específica (os nomes de arquivo de som), não sobre a feature como um todo. Achei evidência
 * INDEPENDENTE e completa de lógica funcional (não sons): o componente real do compositor lê
 * `X.speechToTextEnabled` pra decidir se renderiza o botão, e chama `J.startSpeechToText(callback)`/
 * `J.stopSpeechToText()` (classe da sessão) a cada clique/atalho — é uma feature real, só a pista dos
 * sons é que não prova nada por si só.
 *
 * **Segundo achado que corrige o pedido**: a classe `wave` citada no levantamento original
 * (`wave_VBlAgQ`) NÃO pertence ao componente de voz — o sufixo de hash do CSS module é DIFERENTE
 * (`_VBlAgQ`, não `_cKsPxg` do resto do mic), usada por um componente completamente diferente (`XF0`,
 * uma barra "divider" que aparece perto do texto "View output logs" — nada a ver com microfone). Não
 * replicada aqui; documentado pra não confundir quem ler o levantamento original de novo.
 *
 * **Diferença de arquitetura relevante, também confirmada por busca no bundle inteiro (não achada, não
 * suposta)**: a extensão real NÃO usa a Web Speech API do navegador — `SpeechRecognition`/
 * `webkitSpeechRecognition` não aparecem em lugar nenhum do webview, nem `getUserMedia`/
 * `MediaRecorder`. Em vez disso, o webview manda uma mensagem pro HOST da extensão
 * (`{type:"start_speech_to_text",channelId}`/`stop_speech_to_text`) e recebe de volta um stream de
 * texto (`case"speech_to_text_message"`) — a captura de áudio de verdade roda FORA do sandbox do
 * webview, no processo da extensão (Node/Electron do editor), não uma chamada de API de nuvem nem
 * `getUserMedia` dentro do iframe. O Orion não tem um processo de "extensão host" — só o navegador
 * comum servindo a página — então esse caminho não existe aqui; adaptado com a Web Speech API do
 * navegador (`webkitSpeechRecognition`/`SpeechRecognition`, 100% client-side, sem servidor novo), que
 * é a única opção disponível sem construir transcrição server-side (fora de escopo, não pedido).
 * `speechAudioLevel` (as barrinhas do componente real `VK0`, que reagem ao volume captado) também não
 * é replicado: a Web Speech API não expõe nenhum nível de áudio — em vez de fabricar uma animação
 * fake "reagindo" a um volume que não existe, o ícone só pulsa (`@keyframes cc-pulse`, já existente em
 * claude.css) enquanto grava.
 *
 * `composeDictationText`/`accumulateFinalTranscript` abaixo reimplementam, adaptado pro `<textarea>`
 * simples do Orion (decisão de arquitetura já documentada na rodada de recall ArrowUp/ArrowDown — a
 * extensão real usa um `contentEditable` com Range API completo), o equivalente funcional de `mW0` do
 * webview real: mesclam o texto já confirmado (final) e o trecho ainda em reconhecimento (interim) no
 * ponto onde o cursor estava quando a gravação começou, preservando o texto antes/depois do cursor.
 * Diferente do real (que estiliza o trecho interim EMBUTIDO no próprio campo, em itálico/cinza, porque
 * tem um DOM rico por trás), o Orion escreve o texto confirmado direto no valor do `<textarea>` (que
 * não aceita estilo por trecho) e mostra o trecho interim numa legenda separada, pequena, perto do
 * botão (itálico/cinza — mesma cor de `voiceInterim_cKsPxg` real: `--app-secondary-foreground`) — ver
 * `Composer.tsx`/`claude.css` `.cc-mic-interim`.
 *
 * **Simplificação deliberada, documentada**: a extensão real distingue "toque" (alterna gravação,
 * fica ligada até novo toque) de "segurar e soltar" (grava só enquanto o botão/atalho está
 * pressionado — limiar real confirmado no código, `V2=200`ms) tanto no mouse quanto no teclado. O
 * Orion implementa só o alternar por clique/atalho (sem o gesto de segurar), pelas mesmas razões que a
 * própria extensão documenta como risco: temporização fina de gesto (mousedown/keyup com um limiar de
 * 200ms) não é verificável sem um navegador de verdade neste ambiente (sem mouse/teclado real, sem
 * microfone real) — implementar um estado a mais sem conseguir testá-lo de verdade era mais risco que
 * valor. Atalho `⌘D`/`Ctrl+D` alterna gravação (liga se estava desligada, desliga se estava ligada).
 *
 * **Limitação conhecida, documentada**: se o usuário digitar manualmente no campo enquanto o ditado
 * está gravando, o próximo resultado de reconhecimento pode sobrescrever a edição manual (porque
 * `composeDictationText` sempre recalcula a partir do `before`/`after` capturados no INÍCIO da
 * gravação, não do valor atual do campo) — a extensão real detecta essa situação e aborta o ditado
 * (`mW0` retornando o sentinela `"edited"`); não replicado aqui (exigiria comparar o valor esperado
 * vs. o valor real do campo a cada tecla, mais uma peça de estado não crítica pro caso comum de só
 * ditar sem digitar ao mesmo tempo).
 */
export function isMacPlatform(info: { platform?: string; userAgent?: string } = {}): boolean {
  const { userAgent = '', platform = '' } = info;
  if (/iPad|iPhone|iPod/.test(userAgent) || platform === 'MacIntel') return true;
  if (/Mac/.test(platform) || /Macintosh|Mac OS X/.test(userAgent)) return true;
  return false;
}

/** Rótulo do atalho de ditado — `⌘D` no Mac, `Ctrl+D` nos demais, igual ao tooltip real (`micTooltipShortcut`, função `j11()` decide qual mostrar). */
export function micShortcutLabel(isMac: boolean): string {
  return isMac ? '⌘D' : 'Ctrl+D';
}

/**
 * Mensagens de erro do reconhecimento de voz do navegador, traduzidas — a Web Speech API define um
 * conjunto FIXO de códigos em `SpeechRecognitionErrorEvent.error` (spec W3C); nunca inventa um código
 * que o navegador não mandou.
 */
const MIC_ERROR_MESSAGES: Record<string, string> = {
  'no-speech': 'Nenhuma fala detectada',
  aborted: 'Gravação cancelada',
  'audio-capture': 'Não foi possível acessar o microfone',
  network: 'Erro de rede no reconhecimento de voz',
  'not-allowed': 'Acesso ao microfone negado',
  'service-not-allowed': 'Acesso ao microfone negado',
  'bad-grammar': 'Erro de gramática de reconhecimento',
  'language-not-supported': 'Idioma não suportado',
};
export function micErrorMessage(code: string): string {
  return MIC_ERROR_MESSAGES[code] ?? 'Erro no ditado por voz';
}
/**
 * `not-allowed`/`service-not-allowed`: permissão negada de vez — equivalente ao
 * `speechToTextMicDenied` real (desabilita o botão até o usuário mudar a permissão no navegador),
 * diferente de um erro passageiro (sem fala, rede, etc.) que não deveria travar o botão.
 */
export function isMicPermissionError(code: string): boolean {
  return code === 'not-allowed' || code === 'service-not-allowed';
}

/**
 * Acumula um trecho FINAL (já confirmado pelo reconhecimento, `isFinal:true` no resultado da Web
 * Speech API) no texto final acumulado desta gravação — junta com um único espaço, nunca duplica
 * espaço, ignora trecho vazio/só espaço (alguns navegadores mandam resultados finais vazios).
 */
export function accumulateFinalTranscript(finalText: string, newFinalChunk: string): string {
  const chunk = newFinalChunk.trim();
  if (!chunk) return finalText;
  if (!finalText) return chunk;
  return /\s$/.test(finalText) ? finalText + chunk : `${finalText} ${chunk}`;
}

/**
 * Mescla o texto já confirmado (`finalText`) e o trecho ainda em reconhecimento (`interimText`) no
 * ponto do `<textarea>` onde o cursor estava quando a gravação começou (`before`/`after` = o valor do
 * campo partido nesse ponto, capturados UMA VEZ no início — nunca o valor atual do campo, que já
 * inclui o que esta própria função escreveu na chamada anterior). Insere um espaço separador de cada
 * lado só quando precisa (não duplica espaço já existente em `before`/`after`, não gruda o ditado em
 * texto colado). Cursor sempre logo depois do texto ditado, antes de `after` — pronto pra continuar
 * ditando ou voltar a digitar dali. Sem nada reconhecido ainda (final e interim vazios, ex. instante
 * em que a gravação acabou de começar), devolve `before+after` sem mexer, cursor em `before.length`.
 */
export function composeDictationText(before: string, after: string, finalText: string, interimText: string): { value: string; cursor: number } {
  const spoken = finalText && interimText ? `${finalText} ${interimText}` : (finalText || interimText);
  if (!spoken) return { value: before + after, cursor: before.length };
  const lead = before === '' || /\s$/.test(before) ? '' : ' ';
  const trail = after === '' || /^\s/.test(after) ? '' : ' ';
  return { value: before + lead + spoken + trail + after, cursor: (before + lead + spoken).length };
}

export type HookMatcherGroup = { matcher: string; hooks: HookEntry[] };
export type HookEventGroup = { event: string; matchers: HookMatcherGroup[]; count: number };

/**
 * Agrupa a lista achatada de hooks (`server/claude/hooks.ts`) por evento e, dentro de cada evento,
 * por matcher — mesma organização visual da lista de hooks real (funções `X35`/`Y35` no webview
 * decompilado v2.1.283, ver PARIDADE.md): título do evento com contagem, "Matcher: X" (ou "(all)")
 * como subtítulo só quando há mais de um matcher/algum matcher não-vazio. Pura: só agrupa, não decide
 * o que a tela esconde/mostra. Ordem de primeira aparição (evento e matcher), não alfabética — seguem
 * a ordem que os arquivos `settings.json` foram lidos/suas chaves apareceram.
 */
export function groupHooksByEventAndMatcher(hooks: HookEntry[]): HookEventGroup[] {
  const events: HookEventGroup[] = [];
  const eventIndex = new Map<string, number>();
  for (const h of hooks) {
    let ei = eventIndex.get(h.event);
    if (ei === undefined) {
      ei = events.length;
      eventIndex.set(h.event, ei);
      events.push({ event: h.event, matchers: [], count: 0 });
    }
    const eg = events[ei];
    eg.count++;
    let mg = eg.matchers.find(m => m.matcher === h.matcher);
    if (!mg) { mg = { matcher: h.matcher, hooks: [] }; eg.matchers.push(mg); }
    mg.hooks.push(h);
  }
  return events;
}

export const GROUP_NAME_MAX = 120;

/**
 * Validação ao vivo do nome de uma pasta nomeada (Sidebar.tsx — ver PARIDADE.md item 12 da seção
 * 13). Diferente de `validateWorktreeName` acima (que espelha uma regra REAL da extensão, porque o
 * nome do worktree vira nome de branch git): um nome de pasta é só um rótulo livre guardado no
 * Postgres, sem restrição de caractere nenhuma na extensão real (não achamos função de validação
 * dedicada pra `groupName` no webview decompilado — só o limite implícito de UI). Por isso a regra
 * aqui é a MAIS simples possível, e deliberadamente igual à que `POST
 * /api/claude/sessions/:id/rename` já usa pro título da sessão (`title.trim().slice(0, 120)`) — mesmo
 * limite (120), mesma ideia ("vazio depois de trim é inválido"), em vez de inventar um limite novo só
 * pra pastas. Cópia do lado cliente da validação autoritativa (`server/claude/groups.ts`,
 * `validateGroupName` — nunca importada de lá pra cá, mesmo padrão de duplicação deliberada que
 * `validateWorktreeName`/`server/claude/worktree.ts` já usam): esta função aqui só mostra o erro
 * cedo; o servidor sempre revalida antes de gravar.
 */
export function validateGroupName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'nome é obrigatório';
  if (trimmed.length > GROUP_NAME_MAX) return `nome deve ter até ${GROUP_NAME_MAX} caracteres`;
  return null;
}
