import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { GITHUB_MCP_UPSTREAM, listarContasGithub, nomeMcpGithub } from '../tools/githubAccounts.js';
import { bloqueadoNaEvolution, evolutionConfig, NOME_CONECTOR_EVOLUTION, NOME_CONECTOR_WHATSAPP, WA_TOKEN_ORION, urlGatewayLocal } from '../tools/evolution.js';
import { KEYS, getSetting } from '../settings.js';
import { bloqueadoNoHttp, listarConectoresHttp } from '../tools/conectoresHttp.js';
import { bloqueadoNoConector, contaDoConector, ehPedidoLocal, listarContasCloudflare } from '../tools/cloudflareAccounts.js';
import {
  figmaTokenExpirado, figmaUsuarioDe, listarContasFigma, nomeConectorFigma, renovarTokenFigma,
  salvarTokensFigma, trocarCodePorToken, type FigmaAccount,
} from '../tools/figmaAccounts.js';
import { bloqueadoNoConectorGcp, contaDoConectorGcp, googleAccessTokenDe, listarContasGoogleCloud } from '../tools/googleCloudAccounts.js';

const CF_API = 'https://api.cloudflare.com/client/v4';
const FIGMA_MCP_URL = 'https://mcp.figma.com/mcp';
const FIGMA_AUTHORIZE_URL = 'https://www.figma.com/oauth';
const FIGMA_REDIRECT_URI = 'https://orion.bayerl.cloud/conector/figma/oauth/callback';
const FIGMA_SCOPE = 'current_user:read,file_content:read,file_metadata:read,library_content:read,team_library_content:read,mcp:connect';
const FIGMA_STATE_COOKIE = 'figma_oauth_state';

/** Garante um access_token válido para a conta: se faltar <60s para expirar, renova e persiste antes de usar. */
async function tokenFigmaValido(app: FastifyInstance, conta: FigmaAccount): Promise<string | null> {
  if (!figmaTokenExpirado(conta.expires_at)) return conta.access_token;
  const clientId = await getSetting(app.pool, KEYS.figmaClientId);
  const clientSecret = await getSetting(app.pool, KEYS.figmaClientSecret);
  if (!clientId || !clientSecret) return null;
  const novo = await renovarTokenFigma(conta.refresh_token, clientId, clientSecret);
  if (!novo) return null;
  await salvarTokensFigma(app.pool, conta.id, novo);
  return novo.accessToken;
}

/** Repassa a chamada JSON-RPC/SSE pro MCP remoto do Figma com o Bearer dado. Devolve a Response crua (sem consumir o body). */
function chamarFigmaMcp(req: FastifyRequest, token: string): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  for (const h of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version']) {
    const v = req.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  const temCorpo = req.method !== 'GET' && req.body !== undefined && req.body !== null;
  const corpo = temCorpo ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body)) : undefined;
  return fetch(FIGMA_MCP_URL, { method: req.method, headers, body: corpo });
}

/** Repassa a resposta do Figma pro cliente em stream (SSE do MCP não pode ser bufferizado). */
function pipeResposta(reply: FastifyReply, r: Response) {
  reply.hijack();
  reply.raw.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
  if (!r.body) { reply.raw.end(); return; }
  Readable.fromWeb(r.body as any).pipe(reply.raw);
}

/** Proxy local dos conectores simples: a sessão chama /conector/<nome>/<caminho da API> sem token e o Orion
 *  injeta o Bearer da conta (ou a apikey, na Evolution). Não tem login: só aceita pedido direto em loopback (o que vem pelo Caddy traz
 *  X-Forwarded-For e é recusado). Quem já roda na c3 tem esse poder de qualquer forma; o token é o que não vaza. */
export async function conectorRoutes(app: FastifyInstance) {
  // OAuth do Figma: rotas estáticas, batem antes do proxy genérico /conector/:nome/* (fastify prioriza rota exata).
  // Diferente do resto do conector, start/callback são navegação de browser (não loopback) e exigem login de admin.
  app.get<{ Querystring: { label?: string } }>('/conector/figma/oauth/start', async (req, reply) => {
    if (!req.user) return reply.code(401).send('login necessário');
    if (req.user.role !== 'owner') return reply.code(403).send('só o admin conecta uma conta Figma');
    const clientId = await getSetting(app.pool, KEYS.figmaClientId);
    if (!clientId) return reply.code(400).send('figma_client_id não configurado (settings); salve o client_id do app OAuth antes');
    const label = (req.query.label ?? 'bayerl').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40) || 'bayerl';
    const state = `${randomBytes(12).toString('hex')}:${label}`;
    reply.setCookie(FIGMA_STATE_COOKIE, state, { path: '/conector/figma/oauth', httpOnly: true, sameSite: 'lax', secure: true, maxAge: 600 });
    const qs = new URLSearchParams({ client_id: clientId, redirect_uri: FIGMA_REDIRECT_URI, scope: FIGMA_SCOPE, state, response_type: 'code' });
    return reply.redirect(`${FIGMA_AUTHORIZE_URL}?${qs.toString()}`);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/conector/figma/oauth/callback', async (req, reply) => {
    if (!req.user) return reply.code(401).send('login necessário');
    if (req.query.error) return reply.code(400).send(`o Figma recusou: ${req.query.error}`);
    const stateCookie = req.cookies[FIGMA_STATE_COOKIE];
    reply.clearCookie(FIGMA_STATE_COOKIE, { path: '/conector/figma/oauth' });
    if (!stateCookie || !req.query.state || stateCookie !== req.query.state) return reply.code(400).send('state inválido (CSRF ou expirado); autorize de novo pela aba Tools');
    const label = stateCookie.split(':')[1] ?? 'bayerl';
    const clientId = await getSetting(app.pool, KEYS.figmaClientId);
    const clientSecret = await getSetting(app.pool, KEYS.figmaClientSecret);
    if (!clientId || !clientSecret || !req.query.code) return reply.code(400).send('faltou code, ou figma_client_id/figma_client_secret não configurados');
    const tokens = await trocarCodePorToken(req.query.code, clientId, clientSecret, FIGMA_REDIRECT_URI);
    if (!tokens) return reply.code(502).send('o Figma recusou a troca do code pelo token');
    const usuario = await figmaUsuarioDe(tokens.accessToken);
    await app.pool.query(
      `INSERT INTO figma_accounts (label, email, access_token, refresh_token, expires_at, created_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (label) DO UPDATE SET email = EXCLUDED.email, access_token = EXCLUDED.access_token, refresh_token = EXCLUDED.refresh_token, expires_at = EXCLUDED.expires_at, updated_at = now()`,
      [label, usuario?.email ?? '', tokens.accessToken, tokens.refreshToken, tokens.expiresAt, req.user.id]);
    return reply.redirect('/tools?figma=conectado');
  });

  app.route<{ Params: { nome: string; '*': string } }>({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/conector/:nome/*',
    handler: async (req, reply) => {
      if (!ehPedidoLocal(req.socket.remoteAddress, req.headers['x-forwarded-for'])) return reply.code(403).send({ error: 'o conector só aceita chamadas locais (de dentro da c3)' });
      const url = req.raw.url ?? '';
      const qs = url.includes('?') ? url.slice(url.indexOf('?')) : '';
      const temCorpo = req.method !== 'GET' && req.body !== undefined && req.body !== null;
      const corpo = temCorpo ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body)) : undefined;
      const repassar = async (destino: string, headers: Record<string, string>) => {
        const r = await fetch(destino, { method: req.method, headers: { ...headers, ...(temCorpo ? { 'Content-Type': 'application/json' } : {}) }, body: corpo });
        return reply.code(r.status).header('content-type', r.headers.get('content-type') ?? 'application/json').send(await r.text());
      };
      if (req.params.nome === NOME_CONECTOR_EVOLUTION) {
        const evo = await evolutionConfig(app.pool);
        if (!evo) return reply.code(404).send({ error: 'conector evolution sem URL/chave configuradas (settings evolution_url e evolution_api_key)' });
        if (bloqueadoNaEvolution(req.method, req.params['*'])) return reply.code(403).send({ error: 'apagar ou deslogar instância é bloqueado no conector; faça no manager da Evolution' });
        return repassar(`${evo.url}/${req.params['*']}${qs}`, { apikey: evo.apiKey });
      }
      if (req.params.nome === NOME_CONECTOR_WHATSAPP) {
        const token = await getSetting(app.pool, WA_TOKEN_ORION);
        if (!token) return reply.code(404).send({ error: 'app orion do gateway sem token (settings whatsapp_token_orion)' });
        return repassar(`${urlGatewayLocal()}/${req.params['*']}${qs}`, { apikey: token });
      }
      if (req.params.nome.startsWith('github-')) {
        // MCP oficial do GitHub (streamable HTTP) com o PAT injetado aqui — a sessão só conhece esta URL local
        // (ver githubMcpServers). A resposta vem como SSE mesmo no initialize: repassa o corpo como stream,
        // sem bufferizar, e devolve Mcp-Session-Id pro cliente seguir a conversa.
        const conta = (await listarContasGithub(app.pool)).find(c => nomeMcpGithub(c.label) === req.params.nome);
        if (!conta) return reply.code(404).send({ error: `conta GitHub ${req.params.nome} não existe; veja a aba Tools › GitHub` });
        if (!/^mcp\/?$/.test(req.params['*'])) return reply.code(404).send({ error: 'esse conector só serve o MCP do GitHub em /mcp/' });
        // X-MCP-Toolsets (header oficial do servidor): só o que a equipe usa — 45 tools viram ~20.
        const h: Record<string, string> = { Authorization: `Bearer ${conta.token}`, 'X-MCP-Toolsets': 'context,repos,issues,pull_requests' };
        for (const k of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) { const v = req.headers[k]; if (typeof v === 'string') h[k] = v; }
        const r = await fetch(GITHUB_MCP_UPSTREAM + qs, { method: req.method, headers: h, body: corpo });
        reply.code(r.status);
        for (const k of ['content-type', 'mcp-session-id', 'mcp-protocol-version']) { const v = r.headers.get(k); if (v) reply.header(k, v); }
        return reply.send(r.body ? Readable.fromWeb(r.body as unknown as import('node:stream/web').ReadableStream) : '');
      }
      const http = (await listarConectoresHttp(app.pool)).find(c => c.nome === req.params.nome);
      if (http) {
        if (bloqueadoNoHttp(http, req.method, req.params['*'])) return reply.code(403).send({ error: `essa operação é bloqueada no conector ${http.nome}; faça no painel do serviço` });
        return repassar(`${http.base.replace(/\/+$/, '')}/${req.params['*']}${qs}`, { [http.header]: http.valor });
      }
      if (req.params.nome.startsWith('figma-')) {
        const contaFigma = (await listarContasFigma(app.pool)).find(c => nomeConectorFigma(c.label) === req.params.nome);
        if (!contaFigma) return reply.code(404).send({ error: `conta Figma ${req.params.nome} não existe; conecte na aba Tools` });
        const token = await tokenFigmaValido(app, contaFigma);
        if (!token) return reply.code(502).send({ error: 'não foi possível renovar o token do Figma; reconecte a conta na aba Tools' });
        let r = await chamarFigmaMcp(req, token);
        if (r.status === 401) {
          const clientId = await getSetting(app.pool, KEYS.figmaClientId);
          const clientSecret = await getSetting(app.pool, KEYS.figmaClientSecret);
          const novo = clientId && clientSecret ? await renovarTokenFigma(contaFigma.refresh_token, clientId, clientSecret) : null;
          if (novo) { await salvarTokensFigma(app.pool, contaFigma.id, novo); r = await chamarFigmaMcp(req, novo.accessToken); }
        }
        return pipeResposta(reply, r);
      }
      const gcp = contaDoConectorGcp(req.params.nome, await listarContasGoogleCloud(app.pool));
      if (gcp) {
        const caminhoGcp = req.params['*'];
        if (bloqueadoNoConectorGcp(req.method, caminhoGcp)) return reply.code(403).send({ error: 'apagar projeto ou organização inteira é bloqueado no conector; faça no console do Google Cloud' });
        const token = await googleAccessTokenDe(gcp);
        if (!token) return reply.code(502).send({ error: 'o Google recusou a credencial dessa conta' });
        return repassar(`https://${caminhoGcp}${qs}`, { Authorization: `Bearer ${token}` });
      }
      const conta = contaDoConector(req.params.nome, await listarContasCloudflare(app.pool));
      if (!conta) return reply.code(404).send({ error: `conector ${req.params.nome} não existe; veja a aba Tools › Conectores` });
      const caminho = req.params['*'];
      if (bloqueadoNoConector(req.method, caminho)) return reply.code(403).send({ error: 'apagar zona ou projeto Pages inteiro é bloqueado no conector; faça no painel da Cloudflare' });
      return repassar(`${CF_API}/${caminho}${qs}`, { Authorization: `Bearer ${conta.token}` });
    },
  });
}
