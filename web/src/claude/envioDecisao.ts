/** Estado do envio de uma resposta de permissão: sem isto o botão parecia morto com o servidor lento (04/12). */
export type Envio = 'enviando' | 'demorando' | 'falhou' | null;

export const TEXTO_ENVIO: Record<Exclude<Envio, null>, string> = {
  enviando: 'Enviando sua resposta…',
  demorando: 'O servidor está demorando para responder. Aguarde, não precisa clicar de novo.',
  falhou: 'Sua resposta não foi confirmada. Tente de novo.',
};

/** Um envio por vez: cliques repetidos enquanto o pedido está no ar são ignorados. */
export function criarEnvio(mostrar: (e: Envio) => void, lentoMs = 5000) {
  let ocupado = false;
  return async (enviar: () => Promise<boolean>): Promise<void> => {
    if (ocupado) return;
    ocupado = true;
    mostrar('enviando');
    const lento = setTimeout(() => mostrar('demorando'), lentoMs);
    let ok = false;
    try { ok = await enviar(); } catch { /* vira 'falhou' */ }
    clearTimeout(lento);
    ocupado = false;
    mostrar(ok ? null : 'falhou');
  };
}
