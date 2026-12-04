import type { Pool } from 'pg';
import { randomBytes } from 'node:crypto';
import { getValidAccessToken, readClaudeCredentials, type ClaudeSlot as OauthSlot } from './claude/credentialsFile.js';

/** 4 contas: A/B fazem login OAuth (`claude auth login`, com arquivo de credenciais e renovação
 * automática, ver claude/credentialsFile.ts); C/D são só uma chave de API da Anthropic colada
 * (`sk-ant-...`), sem login nem renovação — ver claudeSlotKind. */
export type ClaudeSlot = 'a' | 'b' | 'c' | 'd';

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
  /** Segunda conta Claude ("conta B"), token estático de `claude setup-token`. */
  claudeTokenB: 'claude_oauth_token_b',
  /** Contas C e D: chave de API da Anthropic colada direto (sem login, ver claudeSlotKind). */
  claudeTokenC: 'claude_api_key_c',
  claudeTokenD: 'claude_api_key_d',
  /** Qual das 4 contas ('a'|'b'|'c'|'d') alimenta as sessões agora. 'a' quando ausente. */
  claudeActiveAccount: 'claude_active_account',
  defaultMode: 'claude_default_mode',
  defaultModel: 'claude_default_model',
  taskBudgetTokens: 'claude_task_budget_tokens',
  /** Teto semanal em USD que o Danilo define à mão, pra virar barra quando a conta ativa é de chave
   * de API (C/D) — sem Admin API key não dá pra saber o teto de verdade, então este é definido aqui. */
  usdBudgetWeekly: 'claude_usd_budget_semanal',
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

/** Chave de token estático (Postgres) de cada conta. */
export function claudeTokenKey(slot: ClaudeSlot): string {
  if (slot === 'b') return KEYS.claudeTokenB;
  if (slot === 'c') return KEYS.claudeTokenC;
  if (slot === 'd') return KEYS.claudeTokenD;
  return KEYS.claudeToken;
}

/** A/B: login OAuth normal (arquivo de credenciais, renovação automática). C/D: só chave de API
 * colada, sem login nem arquivo — ver resolveClaudeToken. */
export function claudeSlotKind(slot: ClaudeSlot): 'oauth' | 'apikey' {
  return slot === 'c' || slot === 'd' ? 'apikey' : 'oauth';
}

/** Conta ativa agora ('a'|'b'|'c'|'d'); 'a' é o padrão (compatível com instalações de uma conta só). */
export async function getActiveClaudeSlot(pool: Pool): Promise<ClaudeSlot> {
  const v = await getSetting(pool, KEYS.claudeActiveAccount);
  return v === 'b' || v === 'c' || v === 'd' ? v : 'a';
}

/** Marcador interno (nunca persistido, só passa de resolveClaudeToken pra sdkEnv na mesma chamada):
 * diz pra sdkEnv que o valor é uma chave de API da Anthropic (`ANTHROPIC_API_KEY`), não o token OAuth
 * do Claude Code (`CLAUDE_CODE_OAUTH_TOKEN`). Caractere de controle, nunca aparece num token de verdade. */
const APIKEY_MARCA = '\u0000apikey\u0000';

/** Token pronto pra usar da conta ATIVA: token estático (Postgres) se houver, senão a sessão de
 * login daquele slot (renovada sozinha, ver claude/credentialsFile.ts). É isto que todo turno/
 * agente real deve chamar, nunca `getSetting(pool, KEYS.claudeToken)` direto (isso ignoraria a
 * conta B/C/D quando ela for a ativa). */
export async function resolveActiveClaudeToken(pool: Pool): Promise<string | null> {
  return resolveClaudeToken(pool, await getActiveClaudeSlot(pool));
}

/** Token pronto pra usar de uma conta específica (não necessariamente a ativa) — usado pelo teste
 * de conexão de cada conta nas Configurações. Pra C/D (chave de API) devolve o valor marcado com
 * `APIKEY_MARCA`, que só o `sdkEnv` abaixo entende; nunca grave isso em lugar nenhum. */
export async function resolveClaudeToken(pool: Pool, slot: ClaudeSlot): Promise<string | null> {
  const staticToken = await getSetting(pool, claudeTokenKey(slot));
  if (claudeSlotKind(slot) === 'apikey') return staticToken ? APIKEY_MARCA + staticToken : null;
  if (staticToken) return staticToken;
  return getValidAccessToken({ slot: slot as OauthSlot });
}

/** Escopos OAuth da sessão de login do slot (A/B), pra acompanhar o token em `sdkEnv`. Token estático
 * (setup-token no Postgres) e chave de API (C/D) não têm escopos conhecidos: undefined. */
export async function resolveClaudeScopes(pool: Pool, slot: ClaudeSlot): Promise<string[] | undefined> {
  if (claudeSlotKind(slot) === 'apikey' || await getSetting(pool, claudeTokenKey(slot))) return undefined;
  const scopes = (await readClaudeCredentials(slot as OauthSlot))?.scopes;
  return scopes?.length ? scopes : undefined;
}

/** Ambiente para os processos do SDK: herda o do serviço e injeta o token, se houver. Um token
 * marcado com `APIKEY_MARCA` (contas C/D, ver resolveClaudeToken) vira `ANTHROPIC_API_KEY`; qualquer
 * outro vira `CLAUDE_CODE_OAUTH_TOKEN` (contas A/B, login OAuth).
 *
 * `scopes` (03/12/2026): com o token vindo só pela env o CLI assume escopo `user:inference` e pula a
 * busca dos conectores claude.ai (`[claudeai-mcp] Missing user:mcp_servers scope`), mesmo com
 * ENABLE_CLAUDEAI_MCP_SERVERS=true. `CLAUDE_CODE_OAUTH_SCOPES` com os escopos da sessão de login
 * (ver resolveClaudeScopes) devolve o comportamento do login por arquivo: Figma, Drive etc. sobem. */
export function sdkEnv(token: string | null, scopes?: string[]): Record<string, string> | undefined {
  if (!token) return undefined;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  if (token.startsWith(APIKEY_MARCA)) env.ANTHROPIC_API_KEY = token.slice(APIKEY_MARCA.length);
  else {
    env.CLAUDE_CODE_OAUTH_TOKEN = token;
    if (scopes?.length) env.CLAUDE_CODE_OAUTH_SCOPES = scopes.join(' ');
  }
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

