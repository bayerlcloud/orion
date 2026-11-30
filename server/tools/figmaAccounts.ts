import type { Pool } from 'pg';

/** Conta Figma conectada via OAuth (aba Tools). Diferente de GitHub/Cloudflare: não é token colado à mão,
 *  é authorization_code trocado por access_token + refresh_token (expira em ~1h). Uma linha por conta;
 *  cada uma vira um MCP in-process (figmaTool.ts) que chama a REST API da Figma com esse token.
 *  O MCP remoto oficial (https://mcp.figma.com/mcp) exige o scope `mcp:connect`, restrito a uma lista
 *  fechada de clientes aprovados (Figma MCP Catalog); app OAuth próprio não consegue pedir esse scope
 *  (a Figma recusa com "Invalid scopes for app"), por isso o caminho é REST + tools locais, não proxy.
 *  Criada aqui (e não em migrations.ts) para não disputar o arquivo com outros agentes. */
export async function ensureFigmaAccountsTable(pool: Pool): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS figma_accounts (
    id SERIAL PRIMARY KEY, label TEXT NOT NULL UNIQUE, email TEXT NOT NULL DEFAULT '',
    access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, notes TEXT NOT NULL DEFAULT '',
    created_by INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
}

export type FigmaAccount = { id: number; label: string; email: string; access_token: string; refresh_token: string; expires_at: string; notes: string };

export async function listarContasFigma(pool: Pool): Promise<FigmaAccount[]> {
  const { rows } = await pool.query('SELECT id, label, email, access_token, refresh_token, expires_at, notes FROM figma_accounts ORDER BY id');
  return rows;
}

/** Nome do MCP in-process: figma-<label em slug>. As tools da sessão ficam mcp__figma-<slug>__*. */
export function nomeConectorFigma(label: string): string {
  const slug = label.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `figma-${slug || 'conta'}`;
}

export function maskFigmaToken(t: string): string {
  return `${t.slice(0, 7)}…${t.slice(-4)}`;
}

const FIGMA_TOKEN_URL = 'https://api.figma.com/v1/oauth/token';
const FIGMA_REFRESH_URL = 'https://api.figma.com/v1/oauth/refresh';

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
}

export type FigmaTokens = { accessToken: string; refreshToken: string; expiresAt: string };

/** Troca o code do callback por access_token + refresh_token. client_id/secret vão no header Basic, não no corpo. null em qualquer falha. */
export async function trocarCodePorToken(code: string, clientId: string, clientSecret: string, redirectUri: string): Promise<FigmaTokens | null> {
  try {
    const r = await fetch(FIGMA_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basicAuth(clientId, clientSecret) },
      body: new URLSearchParams({ redirect_uri: redirectUri, code, grant_type: 'authorization_code' }),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!j.access_token || !j.refresh_token || !j.expires_in) return null;
    return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: new Date(Date.now() + j.expires_in * 1000).toISOString() };
  } catch { return null; }
}

/** Renova o access_token com o refresh_token salvo (Figma não reemite refresh_token novo). null em qualquer falha. */
export async function renovarTokenFigma(refreshToken: string, clientId: string, clientSecret: string): Promise<FigmaTokens | null> {
  try {
    const r = await fetch(FIGMA_REFRESH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basicAuth(clientId, clientSecret) },
      body: new URLSearchParams({ refresh_token: refreshToken }),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token || !j.expires_in) return null;
    return { accessToken: j.access_token, refreshToken, expiresAt: new Date(Date.now() + j.expires_in * 1000).toISOString() };
  } catch { return null; }
}

/** E-mail da conta que autorizou, pra rotular (GET /v1/me). null se a API recusar. */
export async function figmaUsuarioDe(accessToken: string): Promise<{ email: string; handle: string } | null> {
  try {
    const r = await fetch('https://api.figma.com/v1/me', { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!r.ok) return null;
    const j = (await r.json()) as { email?: string; handle?: string };
    return { email: j.email ?? '', handle: j.handle ?? '' };
  } catch { return null; }
}

export function figmaTokenExpirado(expiresAt: string, bufferMs = 60_000): boolean {
  return new Date(expiresAt).getTime() - bufferMs <= Date.now();
}

export async function salvarTokensFigma(pool: Pool, id: number, tokens: FigmaTokens): Promise<void> {
  await pool.query('UPDATE figma_accounts SET access_token = $1, refresh_token = $2, expires_at = $3, updated_at = now() WHERE id = $4',
    [tokens.accessToken, tokens.refreshToken, tokens.expiresAt, id]);
}

/** Garante um access_token válido para a conta: se faltar <60s para expirar, renova e persiste antes de usar.
 *  null quando falta client_id/secret nas settings ou a Figma recusa o refresh (aí a conta precisa ser reconectada). */
export async function accessTokenValido(pool: Pool, conta: FigmaAccount, clientId: string | null, clientSecret: string | null): Promise<string | null> {
  if (!figmaTokenExpirado(conta.expires_at)) return conta.access_token;
  if (!clientId || !clientSecret) return null;
  const novo = await renovarTokenFigma(conta.refresh_token, clientId, clientSecret);
  if (!novo) return null;
  await salvarTokensFigma(pool, conta.id, novo);
  return novo.accessToken;
}

export type FigmaNoHeader = { nome: string; email: string; notes: string };
export function figmaParaHeader(contas: FigmaAccount[]): FigmaNoHeader[] {
  return contas.map(c => ({ nome: nomeConectorFigma(c.label), email: c.email, notes: c.notes }));
}
