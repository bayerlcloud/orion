import type { Pool } from 'pg';
import type { Store, SessionStatus, Decision } from './runner.js';
import { ROOT_LIBERADO_HORAS } from './policy.js';
import { enxugarToolUseResult, jsonSemNul, semWorkflowProgress, truncarToolResult } from '../tools/leveza.js';

/** Persistência do runner no Postgres. Sequência por sessão calculada no INSERT. */
export function pgStore(pool: Pool): Store {
  // O SDK manda a lista inteira de comandos (`commands_changed`, ~150 KB) e um `init` a cada turno.
  // Gravar todas as cópias chegou a 95% do banco (30/09/2026) e, mesmo gravando só quando muda,
  // a lista virou 161 MB dos 288 MB da tabela (01/10/2026): a lista muda a cada skill descoberta.
  // Ela nunca é lida do banco (vive em Runner.commandsFor), então não se grava. O `init` só o
  // primeiro de cada sessão (a tela só usa esse).
  const hasInit = new Set<string>();
  return {
    async appendEvent(sessionId, type, payload) {
      // tool_result > 20 KB só encolhe no banco (a sessão já viu tudo) — ver tools/leveza.ts.
      payload = semWorkflowProgress(enxugarToolUseResult(truncarToolResult(payload)));
      const sub = type === 'system' ? (payload as { subtype?: string } | null)?.subtype : undefined;
      if (sub === 'commands_changed') return;
      if (sub === 'init') {
        if (hasInit.has(sessionId)) return;
        hasInit.add(sessionId);
        const { rowCount } = await pool.query(`SELECT 1 FROM claude_events WHERE session_id = $1 AND type = 'system' AND payload->>'subtype' = 'init' LIMIT 1`, [sessionId]);
        if (rowCount) return;
      }
      // seq = MAX+1 não é atômico: o stream do SDK e o eco do usuário (ou vigia + retomada do boot) escrevem na
      // mesma sessão ao mesmo tempo e colidem (27/11/2026: 23505 em (session_id, seq) derrubou o painel inteiro).
      // Em conflito, tenta de novo; o MAX novo já enxerga a linha do outro.
      for (let tentativa = 1; ; tentativa++) {
        try {
          await pool.query(
            `INSERT INTO claude_events (session_id, seq, type, payload)
             VALUES ($1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM claude_events WHERE session_id = $1), $2, $3)`,
            [sessionId, type, jsonSemNul(payload)]);
          return;
        } catch (e) {
          if ((e as { code?: string }).code !== '23505' || tentativa >= 5) throw e;
        }
      }
    },
    async updateSession(sessionId, patch) {
      const sets: string[] = ['updated_at = now()']; const vals: unknown[] = [sessionId]; let i = 2;
      const add = (col: string, v: unknown) => { sets.push(`${col} = $${i++}`); vals.push(v); };
      if (patch.status !== undefined) add('status', patch.status satisfies SessionStatus);
      if (patch.turns !== undefined) add('turns', patch.turns);
      // Tokens somam (cada turno é um query() novo com resume; o result traz só o uso daquele turno).
      if (patch.tokens) { sets.push(`input_tokens = input_tokens + $${i++}`, `output_tokens = output_tokens + $${i++}`); vals.push(patch.tokens.input, patch.tokens.output); }
      if (patch.lastError !== undefined) add('last_error', patch.lastError);
      if (patch.model !== undefined) add('model', patch.model);
      await pool.query(`UPDATE claude_sessions SET ${sets.join(', ')} WHERE id = $1`, vals);
      // Uso por turno, com a conta que processou (claude_turn_usage, migration 018): separado do
      // acumulado da sessão porque este é POR CONTA — sem isso, o gasto em USD de uma chave de API
      // nova (conta C/D) misturaria com o uso histórico da conta de login (ver claude/pricing.ts).
      if (patch.tokens && (patch.tokens.input || patch.tokens.output) && patch.claudeSlot) {
        await pool.query(
          'INSERT INTO claude_turn_usage (session_id, slot, model, input_tokens, output_tokens) VALUES ($1, $2, $3, $4, $5)',
          [sessionId, patch.claudeSlot, patch.turnModel ?? null, patch.tokens.input, patch.tokens.output]);
      }
    },
    async createApproval(a) {
      await pool.query('INSERT INTO claude_approvals (id, session_id, tool_name, input) VALUES ($1, $2, $3, $4)',
        [a.id, a.sessionId, a.toolName, JSON.stringify(a.input ?? {})]);
    },
    async decideApproval(id, decision: Decision, decidedBy) {
      await pool.query('UPDATE claude_approvals SET decision = $2, decided_by = $3, decided_at = now() WHERE id = $1', [id, decision, decidedBy]);
    },
    async rootLiberado(sessionId) {
      // Mesma consulta do deploy/root-run.py (que decide de verdade; isto só evita o cartão).
      const { rowCount } = await pool.query(
        `SELECT 1 FROM claude_approvals WHERE session_id = $1 AND tool_name = 'mcp__orion-root__exec' AND decision = 'allow_always'
           AND decided_by IS NOT NULL AND decided_at > now() - make_interval(hours => $2) LIMIT 1`, [sessionId, ROOT_LIBERADO_HORAS]);
      return !!rowCount;
    },
  };
}
