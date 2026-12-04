import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Bolt, Check, Clock, Plus, Chevron, X, Image, File, GitBranch, Mic, AgentsPill, AddPlus, SendArrow, SlashCmd, StopSquare, ModeManual, ModeAcceptEdits, ModePlan, ModeAuto } from './icons';
import { MODE_LABEL, MODE_DESC, MODE_ORDER, EFFORT_LABEL, EFFORT_ORDER, MODEL_LABEL, MODEL_ORDER, ULTRACODE_MENU_LABEL, effortPillLabel, ANEXOS_MAX, type Mode, type Effort, type EffortChoice, type ModelAlias, type OutputStyleInfo, type Project, claudeApi, type Attachment } from './api';
import { cycleMessageIndex, validateWorktreeName, isMacPlatform, micShortcutLabel, composeDictationText, agentsPillCountLabel, agentsPillTitle, type AgentsPillDot, type CycleState, attachmentImageUrl } from './mapper';
import type { FastModeState } from './live';
import type { SlashCommandInfo } from './types';
import { pasteFilename } from '../pages/driveUtils';
import Lightbox, { TextViewer, isTextAttachment, type LightboxImage } from './Lightbox';
import PlainInput, { type PlainInputHandle } from './PlainInput';
import { promptFromMd, serializeMd } from './rich';
import { pedirPermissaoAviso } from './notify';
import { avisar } from '../dialogo';
import { reduzirImagem } from './imagem';
import { chaveConteudo, gravarRascunhoLocal, lerRascunhoLocal, rascunhoMaisNovo, type Rascunho } from './rascunho';

/**
 * Comandos de barra fixos: só usados como fallback antes de a sessão ter uma Query viva (rascunho
 * novo, ou reconexão ainda não recebeu o evento 'hello'/'commands' — ver PARIDADE.md seção 5). Com a
 * sessão rodando, a lista real vem de `Query.supportedCommands()` (`server/claude/runner.ts`) via prop
 * `commands` — inclui skills, comandos de projeto (`.claude/commands/*.md`) e os builtin.
 */
const SLASH_FALLBACK: { cmd: string; desc: string }[] = [
  { cmd: '/clear', desc: 'Limpa o contexto da conversa' },
  { cmd: '/compact', desc: 'Resume o histórico para liberar contexto' },
  { cmd: '/context', desc: 'Mostra o uso da janela de contexto' },
  { cmd: '/cost', desc: 'Mostra o uso de tokens da sessão' },
];

// Caractere do marcador de ditado — um só lugar pra não desencontrar entre inserir e procurar.
// ︎ força apresentação em texto (respeita a cor laranja do CSS); sem isso, mobile troca
// pelo emoji colorido do sistema (verde no Android), ignorando .cc-mic-marker.
const MIC_MARKER = '✳︎';

/**
 * Planta o marcador de ditado como um elemento de VERDADE no meio do texto, no ponto exato do
 * cursor — não um overlay por cima calculado em pixels. Pedido do Danilo (04/10/2026): a versão em
 * overlay (posição medida e desenhada por cima) não ocupava o espaço de um caractere nem empurrava
 * o texto, e um tamanho de fonte fixo não acompanharia se o campo mudasse de fonte um dia. Inserido
 * assim, no fluxo real do texto, resolve os dois: empurra o que vem depois dele, e por estar DENTRO
 * do campo herda o `font-size` do campo pela cascata normal do CSS (`.cc-mic-marker` não define o
 * próprio tamanho).
 *
 * `contentEditable="false"` marca o span como uma "ilha" não editável dentro do campo (área
 * editável) — mesma técnica usada por menções/chips em editores de texto; o navegador trata
 * como uma unidade só (seta do teclado pula ele inteiro, não entra dentro). Como a inserção é
 * manipulação direta do DOM (não uma edição de verdade), não dispara `onInput`/`onChange` — o
 * `value` controlado do React nem sabe que ele existe, então não vaza pro rascunho nem pro autosave.
 * Ele só desaparece quando: (a) `removeMarkerEl` tira ele (fim da gravação/transcrição, todo
 * caminho — ver startMic/onstop), ou (b) a pessoa digita alguma coisa enquanto grava — nesse caso o
 * `useLayoutEffect` do PlainInput reescreve `root.textContent = value` no primeiro texto digitado
 * (porque `value` mudou) e isso apaga QUALQUER filho, inclusive o marcador, de uma vez.
 * ponytail: sem pulsar palavra por palavra (a transcrição é em lote, não ao vivo — ver decisão
 * salva na memória do projeto, 04/10/2026); o ✳ só pulsa de opacidade (`cc-pulse`), parado no lugar.
 */
function insertMarkerEl(root: HTMLElement, pos: number): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'cc-mic-marker';
  span.textContent = MIC_MARKER;
  span.contentEditable = 'false';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let left = pos;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const len = node.textContent?.length ?? 0;
    if (left > len) { left -= len; continue; }
    const depois = (node as Text).splitText(left);
    node.parentNode!.insertBefore(span, depois);
    return span;
  }
  // Campo vazio, ou posição no fim: só anexa. Mas o contentEditable às vezes deixa um `<br>` sobrando
  // (ex.: depois de apagar tudo no campo) pra manter a altura da linha; sem tirar ele, o marcador cai
  // DEPOIS desse `<br>`, numa segunda linha vazia por cima (achado pelo Danilo, 22/10/2026).
  root.querySelectorAll(':scope > br').forEach(br => br.remove());
  root.appendChild(span);
  return span;
}

/** Anexo pendente: o arquivo ainda em memória, com miniatura (objectURL) quando é imagem. */
type Pending = { id: string; file?: File; name: string; isImage: boolean; url?: string; uploaded?: Attachment; /** % da subida em andamento (ver addFiles); ausente = não está subindo */ progresso?: number };

let uid = 0;
let pasteSeq = 0;
// ponytail: limites fixos; viram ajuste se alguém reclamar.
const LONG_PASTE_CHARS = 2000;
const LONG_PASTE_LINES = 30;
/** Mesmo limite do server (UPLOAD_MAX_BYTES): acima disso o upload volta 413. */
const ANEXO_BYTES_MAX = 25 * 1024 * 1024;
const ehVideo = (f: File) => /^video\//.test(f.type) || /\.(mp4|mov|mkv|avi)$/i.test(f.name);
function toPending(file: File): Pending {
  const isImage = (file.type || '').startsWith('image/');
  return { id: `att-${++uid}`, file, name: file.name || 'arquivo', isImage, url: isImage ? URL.createObjectURL(file) : undefined };
}
/** Anexos de um rascunho guardado (servidor ou localStorage) de volta como pendentes já subidos. */
const fromSaved = (list: Attachment[]): Pending[] => list.map(u => ({ id: `att-${++uid}`, name: u.name, isImage: u.kind === 'image', url: attachmentImageUrl(u), uploaded: u }));
/** localStorage, se o navegador deixar (modo privado/iframe podem lançar só de tocar nele). */
const armazem = () => { try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; } };

/** Pill de anexo pendente, cópia do `ip` da extensão real: bloco inteiro clicável, dimensões da imagem, "x" só no hover. */
function AttachPill({ a, onOpen, onRemove }: { a: Pending; onOpen: () => void; onRemove: () => void }) {
  const [dims, setDims] = useState<string>();
  const clickable = (a.isImage && !!a.url) || isTextAttachment(a.name, a.file?.type ?? a.uploaded?.media_type);
  return (
    <div className="cc-attach" title={a.name} role={clickable ? 'button' : undefined} tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? onOpen : undefined}
      onKeyDown={clickable ? e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } } : undefined}>
      {a.url
        ? <img className="cc-attach-thumb" src={a.url} alt="" onLoad={e => setDims(`${e.currentTarget.naturalWidth}×${e.currentTarget.naturalHeight}`)} />
        : <span className="cc-attach-ico">{a.isImage ? <Image size={12} /> : <File size={12} />}</span>}
      <span className="cc-attach-name">{a.name}</span>
      {dims && <span className="cc-attach-meta">{dims}</span>}
      {a.progresso !== undefined && <span className="cc-attach-meta cc-attach-pct">{a.progresso}%</span>}
      {a.progresso !== undefined && <span className="cc-attach-bar" style={{ width: `${a.progresso}%` }} aria-hidden="true" />}
      <button type="button" className="cc-attach-x" onClick={e => { e.stopPropagation(); onRemove(); }} title="Remover anexo"><X size={12} /></button>
    </div>
  );
}

function Menu({ open, onClose, children, className = '' }: { open: boolean; onClose: () => void; children: ReactNode; className?: string }) {
  if (!open) return null;
  return (
    <>
      <div className="cc-menu-backdrop" onClick={onClose} />
      <div className={`cc-menu ${className}`} role="menu">{children}</div>
    </>
  );
}

/**
 * Medidor de esforço: uma barra por nível (altura crescente) + a barra Ultracode no fim, acesas até
 * o nível atual. Substitui o slider copiado da extensão (pedido do Danilo, 01/10/2026: menu mais bonito).
 * Cada barra é um botão de rádio; setas do teclado andam um degrau.
 */
function EffortBars({ effort, onPick }: { effort: EffortChoice; onPick: (e: EffortChoice) => void }) {
  const steps: EffortChoice[] = [...EFFORT_ORDER, 'ultracode'];
  const idx = Math.max(0, steps.indexOf(effort));
  function key(e: KeyboardEvent<HTMLDivElement>) {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    onPick(steps[Math.max(0, Math.min(steps.length - 1, idx + d))]);
  }
  return (
    <div className={`cc-ebars ${effort === 'ultracode' ? 'is-ultracode' : ''}`} role="radiogroup" aria-label="Esforço" onKeyDown={key}>
      {steps.map((st, i) => (
        <button key={st} type="button" role="radio" aria-checked={i === idx} tabIndex={i === idx ? 0 : -1}
          className={`cc-ebar ${i <= idx ? 'is-on' : ''} ${st === 'ultracode' ? 'is-ultracode' : ''}`}
          title={st === 'ultracode' ? ULTRACODE_MENU_LABEL : EFFORT_LABEL[st]} onClick={() => onPick(st)}>
          <span style={{ height: `${30 + i * 14}%` }} />
        </button>
      ))}
    </div>
  );
}

/** Ícone pequeno do modo de permissão — `iconV2Small` real por modo (FP1/sB0/tB0/iB0). */
function ModeIcon({ mode }: { mode: Mode }) {
  if (mode === 'acceptEdits') return <ModeAcceptEdits />;
  if (mode === 'plan') return <ModePlan />;
  if (mode === 'auto') return <ModeAuto />;
  return <ModeManual />;
}
/** "claude-opus-5-5" → "Opus 5.5", "claude-fable-5-1" → "Fable 5.1", "claude-haiku-4-5-20251001" → "Haiku 4.5"; outros textos passam intactos. */
export function prettyModel(label: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(label);
  if (!m) return label;
  const nome = m[1].charAt(0).toUpperCase() + m[1].slice(1);
  return `${nome} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
}

export default function Composer({ onSend, onStop, running, mode, onMode, effort, onEffort, model, onModel, modelLabel, history, commands, sessionId, projects, projectId, onProject, worktreeName, onWorktreeName, elapsed, fastMode, agents, onAgents, outputStyles, outputStyle, onOutputStyle, onBuildStyle, suggestion, inject }: {
  onSend: (text: string, files: File[], uploaded?: Attachment[]) => void | Promise<void>; onStop?: () => void; running: boolean; mode: Mode; onMode: (m: Mode) => void;
  effort?: EffortChoice; onEffort?: (e: EffortChoice) => void; model?: ModelAlias; onModel?: (m: ModelAlias) => void; modelLabel: string;
  /** Mensagens já enviadas nesta sessão, mais recente primeiro — alimenta o recall ArrowUp/ArrowDown (ver cycleMessageIndex). */
  history?: string[];
  /** Comandos de barra reais da sessão (Query.supportedCommands(), via ClaudePage); sem isso, usa SLASH_FALLBACK. */
  commands?: SlashCommandInfo[];
  /** Id da sessão ativa — só pra saber quando trocou de aba e sair de um ciclo de recall em andamento. */
  sessionId?: string;
  projects?: Project[]; projectId?: number | null; onProject?: (id: number | null) => void;
  /**
   * "Aba Claude" — criar worktree direto pela UI do chat (ver PARIDADE.md seção 14, botão
   * `createWorktreeButton`/painel `worktreeInput*` da extensão real). Só faz sentido junto com
   * `projects`/`onProject` (rascunho de sessão nova — só aí ainda dá pra escolher onde o worktree
   * nasce); nome vazio = sessão normal, sem worktree, como sempre foi.
   */
  worktreeName?: string; onWorktreeName?: (name: string) => void;
  elapsed?: string;
  /** Estado do fast mode da sessão (`fast_mode_state` do SDK, via live.ts) — alimenta a legenda `sparkLegend` e o atributo `data-spark`; ausente/'off' = indicador escondido (o caso de hoje, ver PARIDADE-seletor.md). */
  fastMode?: FastModeState;
  /**
   * "Agents pill" — gatilho do Mapa de agentes no rodapé do compositor, perto do model pill
   * (29/09/2026, ver PARIDADE-agentmap.md): botão real `agentsPill` do webview v2.1.283 (className
   * `${modelPill} ${agentsPill}`, atributo `data-agents-dot` com o estado que pinta o dot, aria-label
   * `"{N} agent(s)} · {status}"`). `total` = quantos subagentes a sessão já teve (o pill só aparece
   * com ≥1, nunca numa sessão sem Task nenhum); `count` = quantos ATIVOS agora (porta de `pS` real);
   * `dot` = estado agregado (porta de `oE1` real, ver `agentsPillDot` em mapper.ts).
   */
  agents?: { total: number; count: number; dot: AgentsPillDot };
  onAgents?: () => void;
  /**
   * "Aba Claude" — seletor de output style (menu "Output styles" da extensão real; ver
   * OutputStyles.tsx e PARIDADE-marketplace.md). Só aparece com `onOutputStyle` (sessão de verdade
   * aberta — rascunho ainda não tem linha no Postgres pra persistir, mesma razão de setMode/
   * setModel ao vivo só valerem pra sessão real). `outputStyle` = nome/slug atual ('default' = sem
   * estilo); `onBuildStyle` abre o assistente "Construir um estilo personalizado".
   */
  outputStyles?: OutputStyleInfo[]; outputStyle?: string; onOutputStyle?: (nome: string) => void; onBuildStyle?: () => void;
  /** Próximo prompt previsto pelo SDK (`prompt_suggestion`): aparece como placeholder e entra com Tab. */
  suggestion?: string | null;
  /** Texto posto no campo por fora ("Editar e reenviar" no balão); `n` muda a cada pedido. */
  inject?: { text: string; n: number } | null;
}) {
  // Primeiro o que ficou neste navegador sem subir (401, F5 antes do autosave, ver rascunho.ts): volta
  // na hora, antes de o servidor responder. O rascunho do servidor entra no efeito de carga abaixo.
  const [inicial] = useState(() => sessionId ? rascunhoMaisNovo(lerRascunhoLocal(armazem(), sessionId), undefined) : undefined);
  const [text, setText] = useState(inicial?.text ?? '');
  const [menu, setMenu] = useState<'' | 'mode' | 'effort' | 'model' | 'slash' | 'worktree' | 'style'>('');
  const [attachments, setAttachments] = useState<Pending[]>(() => fromSaved(inicial?.attachments ?? []));
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  // Popup/galeria de imagem (Lightbox) aberto no índice do anexo clicado — ver claude/Lightbox.tsx.
  const [preview, setPreview] = useState<number | null>(null);
  const [textOpen, setTextOpen] = useState<Pending | null>(null);
  const closePreview = useCallback(() => setPreview(null), []);
  // Ciclo de recall de mensagens (ArrowUp/ArrowDown com o cursor no início/fim do texto — ver `key`
  // abaixo e `cycleMessageIndex` em mapper.ts, que espelha `cycleMessage` do webview real).
  const [cycle, setCycle] = useState<CycleState>({ index: -1, saved: '' });
  const ta = useRef<PlainInputHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // "@arquivo": busca os arquivos do projeto enquanto digita depois de um @.
  const [mention, setMention] = useState<{ q: string; items: string[]; sel: number } | null>(null);
  useEffect(() => {
    const m = /(?:^|\s)@([^\s@]*)$/.exec(ta.current?.lineBeforeCaret() ?? '');
    if (!m) { setMention(null); return; }
    const q = m[1];
    const t = setTimeout(() => {
      claudeApi.files(q, { session: sessionRef.current, project: projectId })
        .then(r => setMention(r.files.length ? { q, items: r.files, sel: 0 } : null))
        .catch(() => setMention(null));
    }, 120);
    return () => clearTimeout(t);
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  function pickMention(f: string) {
    if (!mention) return;
    ta.current?.replaceBeforeCaret(mention.q.length + 1, `@${f} `);
    setMention(null);
  }
  useEffect(() => { if (inject) { setText(inject.text); setTimeout(() => ta.current?.focus(), 0); } }, [inject?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ditado por voz (ver PARIDADE.md/mapper.ts pro achado completo). `micSupported`: calculado 1x —
  // navegador sem Web Speech API (ex. Firefox) esconde o botão inteiro, mesmo padrão de
  // `X.speechToTextEnabled &&` da extensão real (feature-flag esconde tudo, não só desabilita).
  // Gravação própria (MediaRecorder) + transcrição no servidor: funciona em qualquer navegador com microfone.
  const micSupported = useMemo(() => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined', []);
  const textRef = useRef(text);
  textRef.current = text;
  // Rascunho por aba: o compositor é um só para todas as abas; ao trocar, guarda o texto e os
  // anexos da aba que saiu e traz os da que entrou (antes o texto "vazava" para a outra aba).
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const draftsRef = useRef(new Map<string, { text: string; attachments: Pending[] }>());
  const prevSessionRef = useRef(sessionId);
  // Autosave no servidor (por pessoa e sessão): o rascunho volta depois de F5, fechar o navegador ou
  // abrir em outro aparelho. Rascunhos de aba nova ainda sem sessão ("draft-…") ficam só na memória e
  // no localStorage. `savedDraftsRef` = o que o servidor tem (null até a primeira carga): referência
  // pra não salvar a mesma coisa duas vezes e pra marcar o rascunho local como `salvo` (rascunho.ts).
  const savedDraftsRef = useRef<Record<string, Rascunho> | null>(null);
  const persistable = (id?: string) => !!id && !id.startsWith('draft-');
  const uploadedOf = (list: Pending[]) => list.flatMap(a => a.uploaded ? [a.uploaded] : []);
  /** O servidor já tem exatamente este conteúdo? (false também enquanto a lista do servidor não chegou) */
  const sincronizado = (id: string, r: Rascunho) => persistable(id) && savedDraftsRef.current !== null && chaveConteudo(r) === chaveConteudo(savedDraftsRef.current[id]);
  /**
   * Guarda o rascunho de uma sessão: sempre no localStorage (última linha) e, se for sessão de verdade
   * e o servidor ainda não tiver este conteúdo, também no servidor. Se a chamada falhar, desfaz a
   * marcação pra próxima mudança, troca de aba ou volta da rede tentar de novo; o local fica como
   * "não salvo", então um F5 ou 401 no meio não perde nada (antes a falha era engolida e o texto
   * contava como salvo).
   */
  function guardar(id: string, text: string, ups: Attachment[]) {
    const r: Rascunho = { text, attachments: ups };
    const igual = sincronizado(id, r);
    gravarRascunhoLocal(armazem(), id, { ...r, salvo: igual });
    if (igual || !persistable(id) || savedDraftsRef.current === null) return;
    const antes = savedDraftsRef.current[id];
    savedDraftsRef.current[id] = r; // já conta como salvo: evita repetir a mesma chamada enquanto está no ar
    claudeApi.saveDraft(id, text, ups)
      .then(() => { const l = lerRascunhoLocal(armazem(), id); if (l && chaveConteudo(l) === chaveConteudo(r)) gravarRascunhoLocal(armazem(), id, { ...r, salvo: true }); })
      .catch(() => { const sv = savedDraftsRef.current; if (sv && chaveConteudo(sv[id]) === chaveConteudo(r)) { if (antes) sv[id] = antes; else delete sv[id]; } });
  }
  useEffect(() => {
    let alive = true;
    claudeApi.drafts().then(r => {
      if (!alive) return;
      savedDraftsRef.current = r.drafts;
      const id = sessionRef.current;
      if (!id) return;
      // Abriu a página já numa aba: se a caixa ainda está vazia, traz o rascunho (servidor, ou o local que não chegou a subir).
      let atual: Rascunho = { text: textRef.current, attachments: uploadedOf(attachmentsRef.current) };
      const d = rascunhoMaisNovo(lerRascunhoLocal(armazem(), id), persistable(id) ? r.drafts[id] : undefined);
      if (d && !textRef.current && !attachmentsRef.current.length) {
        atual = d;
        textRef.current = d.text;
        setText(d.text);
        setAttachments(fromSaved(d.attachments));
      }
      // O que está no campo e o servidor não tem (restaurado do navegador, ou digitado antes desta resposta) sobe agora.
      guardar(id, atual.text, atual.attachments);
    }).catch(() => { savedDraftsRef.current = {}; });
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const prev = prevSessionRef.current;
    if (prev === sessionId) return;
    draftsRef.current.set(prev ?? '', { text: textRef.current, attachments: attachmentsRef.current });
    // Salva já o rascunho da aba que saiu (o autosave com atraso foi cancelado pela troca). Aba nova
    // ("draft-…") não: o local dela já foi escrito a cada tecla, e regravar aqui desfaria o descarte
    // que o ClaudePage faz ao fechar a aba (closeTab).
    if (persistable(prev)) guardar(prev!, textRef.current, uploadedOf(attachmentsRef.current));
    const next = draftsRef.current.get(sessionId ?? '');
    draftsRef.current.delete(sessionId ?? '');
    prevSessionRef.current = sessionId;
    // Sem rascunho em memória nesta guia: o local que não chegou a subir, senão o salvo no servidor (outro aparelho).
    const saved = sessionId ? rascunhoMaisNovo(lerRascunhoLocal(armazem(), sessionId), persistable(sessionId) ? savedDraftsRef.current?.[sessionId] : undefined) : undefined;
    const nextText = next?.text ?? saved?.text ?? '';
    const nextAtts = next?.attachments ?? fromSaved(saved?.attachments ?? []);
    textRef.current = nextText;
    attachmentsRef.current = nextAtts;
    setText(nextText);
    setAttachments(nextAtts);
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const id = sessionId;
    // Mesmo commit em que a troca de aba acima acabou de trocar o conteúdo: `text`/`attachments` ainda
    // são da aba anterior; gravar isso na chave da aba nova duplicaria o texto entre abas.
    if (!id || text !== textRef.current || attachments !== attachmentsRef.current) return;
    const r: Rascunho = { text, attachments: uploadedOf(attachments) };
    // Espelho local na hora, a cada tecla: é o que sobrevive a 401, F5 e fechar a aba antes do autosave.
    const igual = sincronizado(id, r);
    gravarRascunhoLocal(armazem(), id, { ...r, salvo: igual });
    if (igual || !persistable(id) || savedDraftsRef.current === null) return;
    const t = setTimeout(() => guardar(id, r.text, r.attachments), 600);
    return () => clearTimeout(t);
  }, [text, attachments, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Rede voltou: sobe o que ficou pendente na sessão aberta (as outras abas acertam na próxima troca).
  useEffect(() => {
    const h = () => { const id = sessionRef.current; if (id) guardar(id, textRef.current, uploadedOf(attachmentsRef.current)); };
    window.addEventListener('online', h);
    return () => window.removeEventListener('online', h);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /** Transcrições em andamento POR SESSÃO → % do áudio já no servidor (null = não está subindo). A caixa é
   * uma só pra todas as sessões: estado global fazia o asterisco/spinner de uma aparecer na outra (03/12/2026). */
  const [micFila, setMicFila] = useState<Record<string, number | null>>({});
  const micBusy = (sessionId ?? '') in micFila;
  const micProgresso = micFila[sessionId ?? ''] ?? null;
  const [micRecording, setMicRecording] = useState(false);
  const [micErro, setMicError] = useState<{ sessao: string; msg: string }>();
  const micError = micErro && micErro.sessao === (sessionId ?? '') ? micErro.msg : undefined;
  // Nó real do marcador de ditado inserido no campo (ver insertMarkerEl acima) — guardado pra tirar
  // de lá na hora certa, qualquer caminho que a gravação termine (sucesso, erro, cancelada).
  const micMarkerElRef = useRef<HTMLSpanElement | null>(null);
  // true do instante em que o marcador entra até ele sair: avisa o PlainInput pra não resincronizar
  // o DOM com o `value` do React nesse meio-tempo (ver prop `freeze`), senão o próprio efeito dele
  // apaga o marcador quase no mesmo instante em que nasce (achado pelo Danilo, 04/10/2026).
  const [micDictating, setMicDictating] = useState(false);
  const removeMarkerEl = useCallback(() => { micMarkerElRef.current?.remove(); micMarkerElRef.current = null; setMicDictating(false); }, []);
  // Negação permanente de permissão (equivalente a `speechToTextMicDenied` real) — desabilita o botão
  // até o usuário mudar a permissão no navegador; diferente de um erro passageiro.
  const [micDenied, setMicDenied] = useState(false);
  const micRecorderRef = useRef<{ rec: MediaRecorder; stream: MediaStream; cancelled: boolean; session?: string; done: Promise<void> } | null>(null);
  const micPendingRef = useRef(new Map<string, Promise<void>>());
  // Texto antes/depois do cursor no INÍCIO da gravação, mais o texto final já acumulado nesta
  // gravação — `composeDictationText` sempre recalcula a partir daqui, nunca do valor atual do campo
  // (ver limitação documentada em mapper.ts: digitar durante o ditado pode ser sobrescrito).

  // Trocou de sessão: sai de um ciclo em andamento (o histórico agora é de outra conversa).
  useEffect(() => { setCycle({ index: -1, saved: '' }); }, [sessionId]);
  // Rascunho ficou vazio (enviado, apagado à mão, ou o próprio ciclo restaurou ''): sai do ciclo —
  // mesmo guard do hook real (`Cq0`: "if (currentInput === '') resetHistory()").
  useEffect(() => { if (text === '') setCycle({ index: -1, saved: '' }); }, [text]);

  // Libera as URLs de objeto ao desmontar (as de cada remoção são liberadas em removeAttachment).
  // Só no desmontar: com [attachments] como dependência, a limpeza rodava a cada anexo novo e revogava as
  // URLs dos anteriores (miniatura e preview quebravam). O ref guarda a lista atual para o desmontar.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  useEffect(() => () => { attachmentsRef.current.forEach(a => a.url && URL.revokeObjectURL(a.url)); }, []);

  // Promessa do upload em segundo plano de cada anexo pendente (ver addFiles), por id — `send()`
  // espera por elas em vez de subir o arquivo de novo (ver nota lá: subir os dois ao mesmo tempo
  // dobrava o tempo numa conexão lenta, achado do Danilo, 06/11/2026).
  const uploadingRef = useRef(new Map<string, Promise<void>>());
  // Recarregar/fechar com anexo que só existe no navegador (subindo, ou cuja subida falhou) ou com
  // ditado em andamento perderia arquivo/áudio que não está em lugar nenhum: pede a confirmação nativa
  // do navegador. Texto não precisa: está no localStorage a cada tecla (ver efeito de autosave).
  useEffect(() => {
    const soAqui = (l: Pending[]) => l.some(a => a.file && !a.uploaded);
    const h = (e: BeforeUnloadEvent) => {
      if (soAqui(attachmentsRef.current) || [...draftsRef.current.values()].some(d => soAqui(d.attachments)) || micRecorderRef.current || micPendingRef.current.size) { e.preventDefault(); e.returnValue = ''; }
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // O upload termina quando termina, e a pessoa pode já estar em outra aba: o anexo então mora em
  // `draftsRef`, não no estado. Atualizar só o estado deixava a % congelada pra sempre (30/11/2026).
  function mudarAnexo(id: string, mudanca: Partial<Pending>) {
    setAttachments(prev => prev.map(a => a.id === id ? { ...a, ...mudanca } : a));
    // O ref muda já, sem esperar o render: um Enter que aguardava este upload lê o anexo logo em
    // seguida e, sem `uploaded`, subia o mesmo arquivo de novo (dobrava a espera).
    attachmentsRef.current = attachmentsRef.current.map(a => a.id === id ? { ...a, ...mudanca } : a);
    for (const [sid, d] of draftsRef.current) {
      if (!d.attachments.some(a => a.id === id)) continue;
      d.attachments = d.attachments.map(a => a.id === id ? { ...a, ...mudanca } : a);
      if (sid && mudanca.uploaded) guardar(sid, d.text, uploadedOf(d.attachments));
    }
  }
  function addFiles(list: FileList | File[] | null | undefined) {
    let files = Array.from(list ?? []);
    if (!files.length) return;
    // Mesmo limite do server (ANEXOS_MAX/UPLOAD_MAX_FILES): acima disso ele recusa o lote inteiro
    // como "anexo inválido" sem dizer qual foi — corta aqui e avisa, em vez de deixar estourar no envio.
    const vagas = ANEXOS_MAX - attachments.length;
    if (files.length > Math.max(0, vagas)) {
      void avisar(`Você atingiu o número máximo de anexos por mensagem (${ANEXOS_MAX}). Os arquivos extras não foram adicionados.`);
      files = files.slice(0, Math.max(0, vagas));
    }
    // Vídeo e tamanho (12/11/2026): o Claude não assiste vídeo (26 mp4 em 30 dias, 298 MB, a 27 KB/s de subida);
    // acima de 25 MB o servidor recusa — avisa antes, em vez de deixar "não ir".
    const grandes = files.filter(f => f.size > ANEXO_BYTES_MAX);
    if (grandes.length) {
      void avisar(`${grandes.map(f => f.name).join(', ')}: acima de 25 MB, não sobe. Para vídeo, mande um trecho curto ou alguns prints.`, 'Anexo grande demais');
      files = files.filter(f => !grandes.includes(f));
    }
    if (files.some(ehVideo)) void avisar('O Claude não assiste vídeo: ele só consegue extrair alguns quadros com ffmpeg se você pedir. Numa conexão lenta, prints resolvem melhor e sobem em segundos.', 'Vídeo anexado');
    if (!files.length) return;
    const added = files.map(toPending);
    setAttachments(prev => [...prev, ...added]);
    // Sobe cada anexo na hora (não só ao enviar): assim ele entra no rascunho salvo e volta depois de F5.
    for (const p of added) {
      const up = (async () => {
        const f0 = p.file!;
        // Imagem grande vira JPEG de até 2048 px ANTES de subir (ver imagem.ts): 1,5 MB → ~200 KB, 60 s → 8 s.
        const f = p.isImage ? await reduzirImagem(f0) : f0;
        if (f !== f0) mudarAnexo(p.id, { file: f });
        const pct = (e: number, t: number) => mudarAnexo(p.id, { progresso: Math.min(99, Math.round(e / Math.max(t, 1) * 100)) });
        const r = await claudeApi.uploads([new window.File([f], pasteFilename(f.name, f.type), { type: f.type })], pct);
        const u = r.attachments[0];
        mudarAnexo(p.id, { ...(u ? { uploaded: u } : {}), progresso: undefined });
      })()
        .catch(() => { mudarAnexo(p.id, { progresso: undefined }); /* fica só no navegador; o envio tenta subir de novo */ })
        .finally(() => { uploadingRef.current.delete(p.id); });
      uploadingRef.current.set(p.id, up);
    }
  }
  function removeAttachment(id: string) {
    setAttachments(prev => { const gone = prev.find(a => a.id === id); if (gone?.url) URL.revokeObjectURL(gone.url); return prev.filter(a => a.id !== id); });
  }
  function onPick(e: ChangeEvent<HTMLInputElement>) { addFiles(e.target.files); e.target.value = ''; }

  async function send() {
    // Enviar gravando (ou transcrevendo): para o microfone, espera o texto entrar e envia junto.
    // Só o áudio DESTA sessão. Trocou de sessão enquanto esperava: não envia nada (o texto fica no rascunho dela).
    const sidAudio = sessionRef.current;
    const pending = micRecorderRef.current?.done ?? micPendingRef.current.get(sidAudio ?? '');
    if (pending) {
      stopMic();
      await pending;
      if (sessionRef.current !== sidAudio) return;
    }
    const raw = textRef.current;
    const t = promptFromMd(raw).trim();
    pedirPermissaoAviso();
    if (sending || (!t && attachments.length === 0)) return;
    const sid = sessionRef.current;
    setSending(true);
    try {
      // Espera os anexos que já estão subindo sozinhos desde que foram soltos (ver addFiles), em vez
      // de subir de novo aqui — os dois ao mesmo tempo competem pela mesma banda e dobram o tempo
      // numa conexão lenta (achado do Danilo, 06/11/2026: upload "ficava a eternidade" antes de enviar).
      await Promise.all(attachmentsRef.current.map(a => uploadingRef.current.get(a.id)).filter((p): p is Promise<void> => !!p));
      // Trocou de aba durante a espera: os anexos desta mensagem estão guardados, não os da tela.
      const current = sessionRef.current === sid ? attachmentsRef.current : draftsRef.current.get(sid ?? '')?.attachments ?? [];
      const files = current.filter(a => !a.uploaded && a.file).map(a => new window.File([a.file!], pasteFilename(a.name, a.file!.type), { type: a.file!.type }));
      const pre = uploadedOf(current);
      await onSend(t, files, pre);
      // Trocou de aba enquanto enviava: limpa o rascunho da aba de origem, não o da aba atual.
      if (sessionRef.current === sid) {
        // Só tira o que foi enviado: o que a pessoa digitou ou anexou ENQUANTO subia (conexão lenta) fica.
        const resto = textRef.current.startsWith(raw) ? textRef.current.slice(raw.length) : textRef.current;
        const idsEnviados = new Set(current.map(a => a.id));
        textRef.current = resto;
        setText(resto);
        current.forEach(a => a.url?.startsWith('blob:') && URL.revokeObjectURL(a.url));
        setAttachments(prev => prev.filter(a => !idsEnviados.has(a.id)));
      } else draftsRef.current.set(sid ?? '', { text: '', attachments: [] });
      // Zera o rascunho (local e servidor) na hora: o autosave tem atraso e uma troca de aba logo depois do
      // envio o cancelava, e o texto já enviado voltava como rascunho ao recarregar (Gustavo, 17/10/2026).
      if (sid) guardar(sid, '', []);
    } catch { /* o ClaudePage mostra o erro; o texto e os anexos continuam no campo (e no rascunho local) */ }
    finally { setSending(false); }
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    // Digitou "/" gravando: para a gravação (vai abrir o menu de comandos).
    if (e.key === '/' && micRecorderRef.current) stopMic();
    if (mention) {
      const n = mention.items.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setMention({ ...mention, sel: (mention.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n }); return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) { e.preventDefault(); pickMention(mention.items[mention.sel]); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMention(null); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); return; }
    if (e.key === 'Tab' && !e.shiftKey && !text && showSuggestion) { e.preventDefault(); setText(suggestion!); return; }
    // Recall de mensagens: só quando não há menu aberto (evita brigar com a navegação de um popover)
    // e o cursor está colado no início (ArrowUp) ou no fim (ArrowDown) de TODO o texto — não só da
    // linha atual. É a mesma checagem de posição do cursor da extensão real (`cycleMessage`/`Cq0` no
    // webview decompilado): com texto de várias linhas, ArrowUp no meio continua navegando normal.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !menu && history && history.length && ta.current) {
      const el = ta.current;
      const dir: -1 | 1 = e.key === 'ArrowUp' ? -1 : 1;
      const sel = el.getSelection();
      const atStart = sel.start === 0 && sel.end === 0;
      const atEnd = sel.start === sel.total && sel.end === sel.total;
      if ((dir === -1 && atStart) || (dir === 1 && atEnd)) {
        const r = cycleMessageIndex(dir, cycle, history, text);
        if (r) {
          e.preventDefault();
          setCycle({ index: r.index, saved: r.saved });
          setText(r.text);
          // Cursor no início quando ArrowUp mostrou um item do histórico; no fim nos outros casos
          // (espelha N75/O75 do webview real: recall mais antigo começa lido do topo, o resto do fim).
          const pos = dir === -1 && r.index !== -1 ? 0 : r.text.length;
          setTimeout(() => el.setCaret(pos), 0);
        }
      }
    }
  }
  function onPaste(e: ClipboardEvent<HTMLDivElement>) {
    const files = Array.from(e.clipboardData?.files ?? []).filter(f => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); addFiles(files); return; }
    // Texto longo colado vira anexo .txt em vez de inundar o campo.
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (text.length > LONG_PASTE_CHARS || text.split('\n').length > LONG_PASTE_LINES) {
      e.preventDefault();
      addFiles([new window.File([text], `texto-colado-${++pasteSeq}.txt`, { type: 'text/plain' })]);
    }
  }
  function onDrop(e: DragEvent<HTMLDivElement>) { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer?.files); }
  function pickSlash(cmd: string) { setText(cmd + ' '); setMenu(''); ta.current?.focus(); }

  /** Para o reconhecimento em andamento (se houver) e limpa o estado de gravação — usado tanto pelo alternar manual quanto pelos efeitos de troca de sessão/desmontagem abaixo. */
  // Ditado: grava o áudio no navegador e manda pro servidor transcrever (Groq, com Whisper local de
  // reserva, ver server/claude/transcribe.ts). O texto entra onde estava o cursor ao começar.
  function stopMic(cancel = false) {
    const cur = micRecorderRef.current;
    if (!cur) return;
    cur.cancelled = cancel;
    micRecorderRef.current = null;
    setMicRecording(false);
    try { if (cur.rec.state !== 'inactive') cur.rec.stop(); } catch { /* já parado */ }
  }
  async function startMic() {
    const sessao = sessionRef.current;
    if (!micSupported || micDenied || micPendingRef.current.has(sessao ?? '')) return;
    const el = ta.current;
    if (el?.el) { micMarkerElRef.current = insertMarkerEl(el.el, el.getSelection().start); setMicDictating(true); }
    setMicError(undefined);
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }); }
    catch (e) {
      const name = (e as { name?: string }).name;
      if (name === 'NotAllowedError' || name === 'SecurityError') setMicDenied(true);
      else setMicError({ sessao: sessao ?? '', msg: 'Não foi possível abrir o microfone' });
      removeMarkerEl();
      return;
    }
    // Trocou de sessão enquanto o navegador abria o microfone: não grava na sessão errada.
    if (sessionRef.current !== sessao) { stream.getTracks().forEach(t => t.stop()); removeMarkerEl(); return; }
    // O marcador é desta gravação: quando ela terminar, só ele sai (outra sessão pode ter o seu).
    const marcador = micMarkerElRef.current;
    const largarMarcador = () => { if (micMarkerElRef.current === marcador) removeMarkerEl(); else marcador?.remove(); };
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find(t => MediaRecorder.isTypeSupported?.(t)) ?? '';
    // 24 kbps mono: voz fica nítida pro Whisper e o arquivo 5x menor (padrão do navegador ~128 kbps;
    // a 27 KB/s de subida, 1 min de áudio levava 37 s pra subir — achado de 12/11/2026).
    const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 24000 });
    const chunks: Blob[] = [];
    let finish!: () => void;
    const entry = { rec, stream, cancelled: false, session: sessao, done: new Promise<void>(r => { finish = r; }) };
    const type0 = mime || 'audio/webm';
    const ext = type0.includes('mp4') ? 'm4a' : type0.includes('ogg') ? 'ogg' : 'webm';
    // Pedaços sobem ENQUANTO grava, na ordem (uma promessa encadeada). Se algum falhar, cai pro modo
    // antigo (arquivo inteiro no fim). A Groq só recebe UMA chamada, no /fim — ver server/routes/claude.ts.
    const gravId = `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    let seq = 0, bytesGravados = 0, bytesSubidos = 0;
    let fila: Promise<boolean> = Promise.resolve(true);
    rec.ondataavailable = ev => {
      if (!ev.data.size) return;
      chunks.push(ev.data); bytesGravados += ev.data.size;
      const n = seq++; const pedaco = ev.data;
      fila = fila.then(async ok => {
        if (!ok) return false;
        try { await claudeApi.transcribePedaco(gravId, n, pedaco, `ditado.${ext}`); bytesSubidos += pedaco.size; return true; }
        catch { return false; }
      });
    };
    rec.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      if (entry.cancelled) { largarMarcador(); finish(); return; }
      const chave = entry.session ?? '';
      micPendingRef.current.set(chave, entry.done);
      const type = rec.mimeType || type0;
      const progresso = (n: number | null) => setMicFila(f => ({ ...f, [chave]: n }));
      progresso(bytesGravados ? Math.round(bytesSubidos / bytesGravados * 100) : null);
      try {
        const transcrever = async () => {
          const ok = await fila;
          if (ok && seq > 0) {
            progresso(100);
            try { return await claudeApi.transcribeFim(gravId, `ditado.${ext}`); } catch { /* servidor não achou a gravação: manda inteira */ }
          }
          return claudeApi.transcribe(new Blob(chunks, { type }), `ditado.${ext}`, (e, t) => progresso(Math.round(e / Math.max(t, 1) * 100)));
        };
        const r = await transcrever();
        // Trocou de aba enquanto gravava/transcrevia: o ditado vai para o rascunho da aba de origem.
        if (entry.session !== sessionRef.current) {
          if (r.text) {
            const key = entry.session ?? '';
            const d = draftsRef.current.get(key) ?? { text: '', attachments: [] };
            const texto = composeDictationText(d.text, '', r.text, '').value;
            draftsRef.current.set(key, { ...d, text: texto });
            // Também fora da memória: um F5 antes de voltar àquela aba não perde o ditado.
            if (entry.session) guardar(entry.session, texto, uploadedOf(d.attachments));
          }
          return;
        }
        // Insere onde está o marcador, no texto ATUAL (o que foi digitado enquanto transcrevia fica).
        const root = ta.current?.el, marker = marcador;
        if (r.text && root && marker?.isConnected) {
          const around = (start: boolean) => { const rg = document.createRange(); rg.selectNodeContents(root); if (start) rg.setEndBefore(marker); else rg.setStartAfter(marker); return rg.toString(); };
          const before = around(true), after = around(false);
          const composed = composeDictationText(before, after, r.text, '');
          marker.replaceWith(document.createTextNode(composed.value.slice(before.length, composed.value.length - after.length)));
          removeMarkerEl();
          const value = serializeMd(root);
          textRef.current = value;
          setText(value);
          setTimeout(() => ta.current?.setCaret(composed.cursor), 0);
        } else if (r.text) {
          const composed = composeDictationText(textRef.current, '', r.text, '');
          textRef.current = composed.value;
          setText(composed.value);
        }
      } catch (err) { setMicError({ sessao: chave, msg: (err as Error).message || 'Falha ao transcrever' }); }
      finally { setMicFila(({ [chave]: _, ...resto }) => resto); largarMarcador(); micPendingRef.current.delete(chave); finish(); }
    };
    micRecorderRef.current = entry;
    rec.start(3000); // um pedaço a cada 3 s (ver ondataavailable)
    setMicRecording(true);
  }
  function toggleMic() {
    if (!micSupported || micDenied) return;
    if (micRecording) stopMic(); else void startMic();
  }
  // Trocou de sessão: para qualquer ditado em andamento (a gravação era pra outra conversa).
  // removeMarkerEl() na hora, sem esperar a transcrição terminar — senão o marcador (e o freeze
  // do PlainInput, que ele liga) ficava "invadindo" o campo da sessão nova até a resposta do
  // servidor voltar (achado pelo Danilo, 10/11/2026). O resultado da transcrição continua indo
  // pro rascunho da sessão certa (ver checagem `entry.session !== sessionRef.current` no onstop).
  useEffect(() => { stopMic(); removeMarkerEl(); }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Desmontagem: nunca deixa o microfone do navegador "preso" ligado.
  useEffect(() => () => { stopMic(true); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Atalho de teclado ⌘D/Ctrl+D — mesmo achado na extensão real (`micTooltipShortcut`, função `j11()`
  // decide qual mostrar). Alterna gravação (liga/desliga); ver mapper.ts pra simplificação deliberada
  // em relação ao gesto de segurar-e-soltar (push-to-talk) real, não replicado aqui.
  useEffect(() => {
    if (!micSupported) return;
    function onKey(e: globalThis.KeyboardEvent) {
      if (document.body.dataset.page && document.body.dataset.page !== '/claude') return; // página escondida (menu trocado)
      if (micDenied || e.repeat || e.shiftKey || e.altKey) return;
      const mod = isMacPlatform(navigator) ? e.metaKey : e.ctrlKey;
      if (!mod || e.key.toLowerCase() !== 'd') return;
      e.preventDefault();
      toggleMic();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [micSupported, micDenied, micRecording]); // eslint-disable-line react-hooks/exhaustive-deps

  // Esc foca/desfoca o compositor.
  useEffect(() => {
    function onKey(e: globalThis.KeyboardEvent) {
      if (document.body.dataset.page && document.body.dataset.page !== '/claude') return; // página escondida (menu trocado)
      if (e.key !== 'Escape') return;
      if (menu) { setMenu(''); return; }
      if (document.activeElement === ta.current?.el) ta.current?.blur();
      else ta.current?.focus();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu]);

  const slashOpen = menu === 'slash' || (menu === '' && /^\/\S*$/.test(text.trimStart()) && text.trim().length > 0);
  const slashFilter = text.trimStart();
  // Lista real da sessão (Query.supportedCommands(), via ClaudePage) quando já existe; senão os 4 fixos.
  const slashSource = commands && commands.length ? commands.map(c => ({ cmd: '/' + c.name, desc: c.description })) : SLASH_FALLBACK;
  // Filtra enquanto digita (inclusive com o menu aberto pelo botão): "/cool" acha "/coolify:…" e
  // também nomes que só contêm o trecho, com os que começam pelo trecho primeiro.
  const slashQuery = slashFilter.startsWith('/') ? slashFilter.slice(1).toLowerCase() : '';
  const slashItems = !slashQuery ? slashSource : [
    ...slashSource.filter(s => s.cmd.slice(1).toLowerCase().startsWith(slashQuery)),
    ...slashSource.filter(s => !s.cmd.slice(1).toLowerCase().startsWith(slashQuery) && s.cmd.toLowerCase().includes(slashQuery)),
  ];
  // Validação ao vivo do nome de worktree (ver mapper.ts) — só roda com algo digitado, igual à
  // extensão real (`let U=G?fF0(G):null`): campo vazio nunca mostra "obrigatório" sozinho, porque
  // aqui (diferente da extensão) vazio é um valor válido — "sem worktree, sessão normal".
  const worktreeNameError = worktreeName ? validateWorktreeName(worktreeName) : null;
  const images: LightboxImage[] = attachments.filter(a => a.url).map(a => ({ src: a.url!, alt: a.name }));
  const showSuggestion = !!suggestion && !running && !micDictating && !dragOver;
  const canSend = !sending && (!!text.trim() || attachments.length > 0 || micRecording || micBusy) && !worktreeNameError;

  return (
    <div className={`cc-composer ${dragOver ? 'is-dragover' : ''}`} data-permission-mode={mode}
      onDragOver={e => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={e => { e.preventDefault(); setDragOver(false); }}
      onDrop={onDrop}
      {...(fastMode && fastMode !== 'off' ? { 'data-spark': fastMode } : {})}>
      {/* Legenda de esforço (pontinhos no canto do composer, cópia do sparkLegend real) removida a pedido do Danilo em 29/09/2026: parecia bug. */}
      <input ref={fileInput} type="file" multiple hidden onChange={onPick} />
      {attachments.length > 0 && (
        <div className="cc-attach-row">
          {attachments.map(a => (
            <AttachPill key={a.id} a={a} onOpen={() => a.isImage ? setPreview(images.findIndex(m => m.src === a.url)) : setTextOpen(a)} onRemove={() => removeAttachment(a.id)} />
          ))}
        </div>
      )}
      <Lightbox images={images} index={preview} onClose={closePreview} />
      {textOpen && <TextViewer name={textOpen.name} onClose={() => setTextOpen(null)}
        load={() => textOpen.file ? textOpen.file.text() : fetch(`/api/claude/attachments?path=${encodeURIComponent(textOpen.uploaded?.path ?? '')}&type=text/plain`).then(r => { if (!r.ok) throw new Error(`erro ${r.status}`); return r.text(); })} />}
      {mention && (
        <div className="cc-menu cc-menu-up cc-mention" role="listbox" aria-label="Arquivos do projeto">
          {mention.items.map((f, k) => {
            const cut = f.lastIndexOf('/');
            return (
              <button key={f} type="button" role="option" aria-selected={k === mention.sel} className={`cc-menu-item ${k === mention.sel ? 'is-on' : ''}`}
                onMouseDown={e => e.preventDefault()} onClick={() => pickMention(f)}>
                <span className="cc-menu-item-name cc-mono">{f.slice(cut + 1)}</span>
                {cut > 0 && <span className="cc-menu-item-desc">{f.slice(0, cut)}</span>}
              </button>
            );
          })}
        </div>
      )}
      {/* autoComplete off: sem a barra de senha/cartão/endereço do iPhone em cima do teclado. */}
      {/* Área editável em vez de <textarea>: sem a barra de senha/cartão do iPhone (ver PlainInput.tsx). */}
      {/*
        Campo + microfone num wrapper próprio (não o `.cc-composer` inteiro): o mic fica `position:
        absolute` relativo a ESTE div, então sobra abaixo da `.cc-attach-row` em vez de grudar no
        topo do composer e tampar o canto dos anexos quando a lista de arquivos existe.
      */}
      <div className="cc-field-wrap">
        <PlainInput ref={ta} value={text} onChange={setText} onKeyDown={key} onPaste={onPaste} freeze={micDictating} placeholderTab={showSuggestion}
          // Campo vazio gravando/transcrevendo: sem placeholder, senão ele cobre o marcador de ditado
          // bem na hora em que o campo está vazio (achado pelo Danilo, 04/10/2026 — o asterisco
          // renderizava, mas pequeno e por baixo do "Peça ao Claude…", praticamente invisível).
          placeholder={micDictating ? '' : dragOver ? 'Solte os arquivos aqui…' : running ? 'Enfileirar outra mensagem…' : showSuggestion ? suggestion! : 'Peça ao Claude para editar…'} />
        {/*
          Ditado por voz — canto superior direito do campo, igual à extensão real
          (`micButtonWrapper_cKsPxg{position:absolute;top:5px;right:0}`, ver PARIDADE.md/mapper.ts).
          Escondido inteiro (não só desabilitado) quando o navegador não suporta Web Speech API — mesmo
          padrão do `X.speechToTextEnabled &&` real (feature-flag esconde tudo).
        */}
        {micSupported && (
          <div className="cc-mic-wrap">
            <button type="button" className={`cc-mic ${micRecording ? 'is-recording' : ''} ${micBusy ? 'is-busy' : ''}`} disabled={micDenied || micBusy} onClick={toggleMic}
              aria-label={micError ? `Erro de ditado: ${micError}` : micDenied ? 'Acesso ao microfone negado' : micRecording ? 'Parar gravação' : 'Ditado por voz'}>
              {micBusy ? <span className="cc-spinner cc-mic-icon" /> : <Mic size={14} className="cc-mic-icon" />}
            </button>
            <span className={`cc-mic-tooltip ${micError ? 'is-error' : ''}`} aria-hidden="true">
              {micError
                ? `Erro de ditado: ${micError}`
                : micDenied
                  ? 'Acesso ao microfone negado — permita no navegador'
                  : micRecording
                    ? 'Toque para parar'
                    : micBusy
                    ? (micProgresso !== null && micProgresso < 100 ? `Enviando áudio… ${micProgresso}%` : 'Transcrevendo…')
                    : <>Toque para ditar<span className="cc-mic-tooltip-shortcut">{micShortcutLabel(isMacPlatform(navigator))}</span></>}
            </span>
          </div>
        )}
      </div>
      {/* Transcrição parcial ("interim") — itálico/cinza, some assim que o trecho é confirmado e vira texto normal no campo (ver composeDictationText em mapper.ts). */}
      {/* Sem a cópia pequena do texto parcial embaixo do microfone: o ditado já aparece no próprio campo. */}
      <div className="cc-composer-foot">
        <button className="cc-foot-btn" title="Anexar arquivos ou imagens" onClick={() => fileInput.current?.click()}><AddPlus /></button>
        <div className="cc-pop">
          <button className="cc-foot-btn" title="Mostrar menu de comandos (/)" onClick={() => { if (micRecorderRef.current) stopMic(); setMenu(m => m === 'slash' ? '' : 'slash'); }}><SlashCmd /></button>
          <Menu open={slashOpen && slashItems.length > 0} onClose={() => setMenu('')} className="cc-menu-up">
            <div className="cc-menu-title">Comandos</div>
            {slashItems.map(s => (
              <button key={s.cmd} className="cc-menu-item" role="menuitem" onClick={() => pickSlash(s.cmd)}>
                <span className="cc-menu-item-name cc-mono">{s.cmd}</span>
                <span className="cc-menu-item-desc">{s.desc}</span>
              </button>
            ))}
          </Menu>
        </div>
        {sending && <span className="cc-pill cc-pill-ghost cc-attach-status">enviando anexos…</span>}
        {elapsed && <span className="cc-foot-btn is-static"><Clock size={14} /><span>{elapsed}</span></span>}
        {projects && onProject && (
          <select className="cc-pill cc-select" value={projectId ?? ''} onChange={e => onProject(e.target.value ? Number(e.target.value) : null)} title="Projeto da nova sessão">
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            <option value="">Neutro</option>
          </select>
        )}
        {/* Sem pílula de worktree: toda sessão de projeto nasce na worktree da pessoa (decisão 01/10/2026). */}
        {/* Agents pill (ver prop `agents` acima e PARIDADE-agentmap.md): logo antes do model pill,
            mesma vizinhança do real (`w0&&F(pB0,...)` vem imediatamente antes do bloco do model
            picker no rodapé real). Ícone = path literal do `U11` real; dot pintado por
            `data-agents-dot` + classe de estado (mesmas cores dos dots do Mapa de agentes). */}
        {onAgents && agents && agents.total > 0 && (
          <button type="button" className="cc-pill cc-pill-ghost cc-agents-pill" data-agents-dot={agents.dot}
            onClick={onAgents} title={agentsPillTitle(agents.dot)}
            aria-label={`${agentsPillCountLabel(agents.count)} · ${agentsPillTitle(agents.dot)}`}>
            <AgentsPill size={16} />
            <span className={`cc-agents-dot is-${agents.dot}`} data-status-dot={agents.dot} aria-hidden="true" />
            <span>{agentsPillCountLabel(agents.count)}</span>
          </button>
        )}
        {/* modelPill_gGYT1w real: uma pílula só, "Modelo Esforço", sem chevron; o menu traz modelo, esforço (slider) e estilo de saída. */}
        <div className="cc-pop">
          <button className="cc-model-pill" onClick={() => (onModel || onEffort || onOutputStyle) && setMenu(m => m === 'model' ? '' : 'model')} title="Trocar modelo" role="combobox" aria-haspopup="listbox" aria-expanded={menu === 'model'}>
            <span className="cc-model-pill-label">{prettyModel(modelLabel)}</span>
            {onEffort && <> <span className="cc-model-pill-effort">{effortPillLabel(effort ?? 'medium')}</span></>}
          </button>
          <Menu open={menu === 'model'} onClose={() => setMenu('')} className="cc-menu-up cc-menu-model">
            {onModel && <div className="cc-msec">
              <div className="cc-msec-head"><span className="cc-msec-title">Modelo</span></div>
              <div className="cc-seg" role="radiogroup" aria-label="Modelo">
                {MODEL_ORDER.map(m => {
                  const on = m === (!model || model === 'default' ? 'opus' : model);
                  return (
                  <button key={m} type="button" role="radio" aria-checked={on}
                    className={`cc-seg-btn ${on ? 'is-active' : ''}`} onClick={() => onModel(m)}>
                    {MODEL_LABEL[m]}
                  </button>
                  );
                })}
              </div>
            </div>}
            {onEffort && <div className="cc-msec">
              <div className="cc-msec-head">
                <span className="cc-msec-title">Esforço</span>
                <span className={`cc-msec-value ${effort === 'ultracode' ? 'is-ultracode' : ''}`} title={effort === 'ultracode' ? ULTRACODE_MENU_LABEL : undefined}>
                  <Bolt size={11} />{effortPillLabel(effort ?? 'medium')}
                </span>
              </div>
              <EffortBars effort={effort ?? 'medium'} onPick={onEffort} />
            </div>}
            {onOutputStyle && <div className="cc-msec">
              <div className="cc-msec-head"><span className="cc-msec-title">Estilo de saída</span></div>
              {(outputStyles ?? []).length === 0 && <div className="cc-style-empty">Nenhum estilo de saída disponível</div>}
              <div className="cc-style-list">
                {(outputStyles ?? []).map(st => {
                  const on = st.nome === (outputStyle ?? 'default');
                  return (
                    <button key={st.nome} className={`cc-style-opt ${on ? 'is-active' : ''}`} role="menuitemradio" aria-checked={on}
                      title={st.descricao ? `${st.descricao}${st.criado_por ? ` · ${st.criado_por}` : ''}` : undefined}
                      onClick={() => { onOutputStyle(st.nome); setMenu(''); }}>
                      <span className="cc-style-opt-text">
                        <span className="cc-style-opt-name">{st.label}</span>
                        {st.descricao && <span className="cc-style-opt-desc">{st.descricao}</span>}
                      </span>
                      {on && <Check size={14} className="cc-style-opt-check" />}
                    </button>
                  );
                })}
              </div>
              {onBuildStyle && (
                <button className="cc-style-new" role="menuitem" onClick={() => { onBuildStyle(); setMenu(''); }}>
                  <Plus size={12} /> Criar estilo personalizado
                </button>
              )}
            </div>}
          </Menu>
        </div>
        <span className="cc-spacer" />
        <div className="cc-pop">
          <button className="cc-foot-btn cc-mode-btn" onClick={() => setMenu(m => m === 'mode' ? '' : 'mode')} title={MODE_DESC[mode]}>
            <ModeIcon mode={mode} /><span>{MODE_LABEL[mode]}</span>
          </button>
          <Menu open={menu === 'mode'} onClose={() => setMenu('')} className="cc-menu-up cc-menu-right">
            <div className="cc-menu-title">Modo de permissão</div>
            {MODE_ORDER.map(m => (
              <button key={m} className={`cc-menu-item ${m === mode ? 'is-active' : ''}`} role="menuitem" onClick={() => { onMode(m); setMenu(''); }}>
                <span className="cc-menu-item-name">{MODE_LABEL[m]}</span>
                <span className="cc-menu-item-desc">{MODE_DESC[m]}</span>
              </button>
            ))}
          </Menu>
        </div>
        {/* Rodando e caixa vazia: Parar. Começou a escrever (ou anexou): vira Enviar, que enfileira. */}
        {running && onStop && !text.trim() && attachments.length === 0 && !micRecording && !micBusy
          ? <button className="cc-send" data-permission-mode={mode} onClick={onStop} aria-label="Parar" title="Parar"><StopSquare className="cc-stop-icon" /></button>
          : <button className="cc-send" data-permission-mode={mode} onClick={() => void send()} disabled={!canSend} aria-label={sending ? 'Enviando anexos…' : 'Enviar mensagem'} title={sending ? 'Enviando anexos…' : 'Enviar mensagem'}>
              {sending ? <span className="cc-spinner cc-send-icon" /> : <SendArrow className="cc-send-icon" />}
            </button>}
      </div>
    </div>
  );
}
