import type { Pool } from 'pg';

/**
 * Compactar ao voltar de uma pausa (02/12/2026). O cache de prompt da Anthropic dura 5 min: depois de
 * uma pausa maior o próximo turno reescreve o histórico INTEIRO a preço de escrita, então compactar
 * nesse momento sai quase de graça e tudo o que vem depois lê um contexto 5-10x menor. Medido em
 * 29/11-02/12: 79% do custo era leitura de histórico de 300-900k tokens; simulação desta regra: -68%
 * com ~11 resumos por dia no painel todo (o corte fixo de 160k de 12/11 fazia 162/dia e foi revertido).
 * Só decide na VOLTA (nunca no meio do trabalho); o gatilho automático do CLI segue como rede de segurança.
 */
/** Prazo do cache de prompt: 5 min (API) ou 1 h (Max). Lido do último turno; a pausa que importa é a que passa do prazo (com folga de 5 min no de 1 h). */
export const PAUSA_S = 300;
export const PAUSA_1H_S = 3300;
export const LIMITE_PADRAO = 250_000;
/** `ORION_COMPACTA_TOKENS`: limite em tokens de contexto; 0 desliga. */
export const limiteCompactacao = (): number => Number(process.env.ORION_COMPACTA_TOKENS ?? LIMITE_PADRAO) || 0;

export const COMPACTAR_PROMPT = '/compact Preserve: decisões tomadas e o porquê, arquivos e caminhos mexidos, estado atual da tarefa e próximos passos, erros ainda abertos, e o último pedido de cada pessoa ([Nome]) com as regras combinadas.';

type Uso = { cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null; input_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null; iterations?: Uso[] | null };
const soma = (u?: Uso | null) => (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);

/** Tamanho do contexto na ÚLTIMA chamada do turno (iterations) ou, sem isso, a média por passo. */
export function contextoFinal(usage: Uso | null | undefined, numTurns: number | null | undefined): number {
  const it = usage?.iterations;
  if (Array.isArray(it) && it.length) return soma(it[it.length - 1]);
  return soma(usage) / Math.max(numTurns || 1, 1);
}

/** Mensagem de uma pessoa (não comando de barra, não aviso automático do Orion), contexto grande e pausa maior que o cache. */
export function deveCompactar(o: { ctx: number; paradoS: number; texto: string; limite: number; pausaS?: number }): boolean {
  if (o.limite <= 0 || o.ctx < o.limite || o.paradoS < (o.pausaS ?? PAUSA_S)) return false;
  if (o.texto.startsWith('[Orion]')) return false;
  return !o.texto.replace(/^\[[^\]]+\]\s*/, '').startsWith('/');
}

/** Último result da sessão; null se uma compactação veio depois dele (o contexto atual é pequeno e desconhecido). */
export const pausaDoCache = (usage: Uso | null | undefined): number => ((usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 || (usage?.iterations ?? []).some(i => (i.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0) ? PAUSA_1H_S : PAUSA_S);

export async function ultimoContexto(pool: Pool, sessionId: string): Promise<{ fim: number; ctx: number; pausaS: number } | null> {
  const { rows } = await pool.query(
    `SELECT type, ts, CASE WHEN type = 'result' THEN payload->'usage' END AS usage, CASE WHEN type = 'result' THEN (payload->>'num_turns')::int END AS n
       FROM claude_events WHERE session_id = $1 AND (type = 'result' OR (type = 'system' AND payload->>'subtype' = 'compact_boundary'))
      ORDER BY seq DESC LIMIT 1`, [sessionId]);
  const r = rows[0];
  if (!r || r.type !== 'result') return null;
  return { fim: new Date(r.ts).getTime(), ctx: contextoFinal(r.usage, r.n), pausaS: pausaDoCache(r.usage) };
}
