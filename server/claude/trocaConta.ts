/**
 * Trocar a conta Claude ativa (server/settings.ts, rota PUT /api/settings/claude-active) corta quem
 * estiver com turno em andamento: o env novo (CLAUDE_CODE_OAUTH_TOKEN/ANTHROPIC_API_KEY) só é lido
 * quando um turno novo é montado (montarTurno.ts), nunca por um turno já rodando com a credencial
 * antiga. Sem isto, a sessão quebraria no meio sem aviso nenhum pra quem está vendo.
 */
import type { Pool } from 'pg';
import type { Motor } from './motor.js';
import { prefixPrompt } from './header.js';
import { SESSAO_RETOMAVEL, type SessaoRetomavel } from './retomada.js';

/** Mensagem padrão mandada em nome do Orion nas sessões cortadas pela troca de conta. */
export const TROCA_CONTA_PROMPT = 'Trocamos a conexão do Claude. Segue com o que você estava fazendo.';

const MODOS = new Set(['default', 'acceptEdits', 'plan', 'auto']);

/** Sessões com turno em andamento agora (`running`/`waiting`) — quem seria cortado por uma troca de conta. */
export function sessoesEmTurno(motor: Motor): string[] {
  return motor.vivas().filter(v => v.status === 'running' || v.status === 'waiting').map(v => v.id);
}

/**
 * Pára as sessões em turno, aplica a troca (callback — tem que ser o que persiste a conta ativa nova,
 * `aplicarTroca` só roda depois de parar, e reabrir só roda depois de `aplicarTroca`, pra garantir que
 * o turno reaberto já monte com o env da conta nova) e reabre cada uma com um aviso do Orion. Nunca
 * lança: uma sessão falhando (parar ou reabrir) não trava as outras nem a troca em si.
 */
export async function trocarContaAoVivo(
  pool: Pool, motor: Motor, aplicarTroca: () => Promise<void>, log: (m: string) => void,
): Promise<string[]> {
  const vivas = sessoesEmTurno(motor);
  for (const id of vivas) await motor.parar(id).catch(e => log(`troca de conta: parar ${id} falhou: ${(e as Error).message}`));
  await aplicarTroca();
  if (!vivas.length) return [];
  const { rows } = await pool.query<SessaoRetomavel>(`${SESSAO_RETOMAVEL} WHERE s.id = ANY($1)`, [vivas]).catch(() => ({ rows: [] as SessaoRetomavel[] }));
  for (const s of rows) {
    const mode = (MODOS.has(s.permission_mode ?? '') ? s.permission_mode : 'acceptEdits') as 'default' | 'acceptEdits' | 'plan' | 'auto';
    await motor.iniciarTurno({
      sessionId: s.id, userId: s.user_id, prompt: prefixPrompt('Orion', TROCA_CONTA_PROMPT),
      mode, model: s.model ?? undefined, effort: s.effort ?? undefined, isNew: false,
    }).catch(e => log(`troca de conta: retomar ${s.id} falhou: ${(e as Error).message}`));
  }
  return rows.map(s => s.id);
}
