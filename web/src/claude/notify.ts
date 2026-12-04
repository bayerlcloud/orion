// Aviso de fim de turno quando a aba do Orion está em segundo plano: notificação do navegador + bipe.

export function pedirPermissaoAviso() {
  if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
}

let ctx: AudioContext | null = null;
function bip() {
  try {
    ctx ??= new AudioContext();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.08, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
    o.connect(g).connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.25);
  } catch { /* sem áudio */ }
}

function avisar(id: string, cabecalho: string, titulo: string) {
  bip();
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(cabecalho, { body: titulo, tag: `orion-${id}` });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* Chrome do Android não deixa criar daqui: fica só o bipe */ }
}

export function avisarFimTurno(id: string, titulo: string, ok: boolean) {
  if (document.hidden) avisar(id, ok ? 'Claude terminou' : 'Claude parou com erro', titulo);
}

/** Sessões que passaram a esperar resposta e ainda não foram avisadas; `avisadas` é atualizado aqui. */
export function novasEsperando<T extends { id: string; status: string; user_id: number }>(sessoes: T[], meId: number | null | undefined, naTela: string | null, avisadas: Set<string>): T[] {
  const novas: T[] = [];
  for (const s of sessoes) {
    if (s.status !== 'waiting') { avisadas.delete(s.id); continue; }
    if (s.user_id !== meId || s.id === naTela || avisadas.has(s.id)) continue;
    avisadas.add(s.id);
    novas.push(s);
  }
  return novas;
}

/** Pedido de permissão ou pergunta parado vence em 30 min: avisa com a aba escondida ou com a pessoa em outra sessão. */
export const avisarEsperando = (id: string, titulo: string) => avisar(id, 'Claude está esperando você', titulo);
