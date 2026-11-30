import type { Pool } from 'pg';
import { randomBytes } from 'node:crypto';

/** Tabela chave/valor da Central. Criada aqui (e não em migrations.ts) para não disputar o arquivo com outros agentes. */
export async function ensureSettingsTable(pool: Pool): Promise<void> {
  await pool.query('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by INT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
}
export async function getSetting(pool: Pool, key: string): Promise<string | null> {
  const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}
export async function setSetting(pool: Pool, key: string, value: string, userId: number | null): Promise<void> {
  await pool.query('INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()', [key, value, userId]);
}
export async function deleteSetting(pool: Pool, key: string): Promise<void> {
  await pool.query('DELETE FROM settings WHERE key = $1', [key]);
}

export const KEYS = {
  claudeToken: 'claude_oauth_token',
  defaultMode: 'claude_default_mode',
  defaultModel: 'claude_default_model',
  taskBudgetTokens: 'claude_task_budget_tokens',
  hostingerToken: 'hostinger_api_token',
  figmaClientId: 'figma_client_id',
  figmaClientSecret: 'figma_client_secret',
  /** Piloto Laya (docs/plans/2026-10-07-piloto-laya-triagem.md): liga/desliga o hook de triagem sem deploy. */
  layaAtivo: 'laya_ativo',
  /** Token Bearer do conector MCP público (/mcp), pra adicionar o Orion em claude.ai > Conectores. */
  mcpToken: 'mcp_connector_token',
} as const;

/** Token do conector MCP: gera na primeira vez que alguém pedir (rota /mcp ou a tela de Configurações). */
export async function getOrCreateMcpToken(pool: Pool, userId: number | null): Promise<string> {
  const existing = await getSetting(pool, KEYS.mcpToken);
  if (existing) return existing;
  const token = randomBytes(24).toString('hex');
  await setSetting(pool, KEYS.mcpToken, token, userId);
  return token;
}

/** Token de `claude setup-token`: começa com sk-ant- e é longo. Só validação de forma. */
export function looksLikeClaudeToken(t: string): boolean {
  const s = t.trim();
  return /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(s) && s.length >= 40;
}
export function maskToken(t: string | null): string | null {
  if (!t) return null;
  return `${t.slice(0, 10)}…${t.slice(-4)}`;
}

/** Ambiente para os processos do SDK: herda o do serviço e injeta o token, se houver. */
export function sdkEnv(token: string | null): Record<string, string> | undefined {
  if (!token) return undefined;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.CLAUDE_CODE_OAUTH_TOKEN = token;
  return env;
}

export type StdioMcpServerConfig = { type: 'stdio'; command: string; args: string[]; env: Record<string, string> };

/** Valida o token na API da Hostinger (lista as VPS). null = recusado; senão, quantas VPS a conta tem. */
export async function hostingerVpsCount(token: string): Promise<number | null> {
  try {
    const r = await fetch('https://developers.hostinger.com/api/vps/v1/virtual-machines', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j) ? j.length : 0;
  } catch { return null; }
}

