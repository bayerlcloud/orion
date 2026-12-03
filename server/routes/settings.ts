import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { KEYS, claudeSlotKind, claudeTokenKey, deleteSetting, ensureSettingsTable, getActiveClaudeSlot, getOrCreateMcpToken, getSetting, looksLikeClaudeToken, maskToken, resolveClaudeToken, sdkEnv, setSetting, type ClaudeSlot } from '../settings.js';
import { looksLikeAuthCode } from '../claude/loginParse.js';
import { LoginFlow } from '../claude/login.js';
import { readClaudeCredentials, credentialsPath, configDirFor } from '../claude/credentialsFile.js';
import { trocarContaAoVivo } from '../claude/trocaConta.js';
import { mkdir, unlink } from 'node:fs/promises';
import { dbUrlKey, ehDbUrl } from '../dbBackup.js';

function slotDe(v: unknown): ClaudeSlot {
  return v === 'b' || v === 'c' || v === 'd' ? v : 'a';
}

/** Só A/B fazem login OAuth pelo navegador; C/D são chave de API colada, sem fluxo de login. */
function exigeOauth(slot: ClaudeSlot, reply: { code: (n: number) => { send: (b: unknown) => unknown } }): boolean {
  if (claudeSlotKind(slot) === 'oauth') return true;
  reply.code(400).send({ error: `conta ${slot.toUpperCase()} usa chave de API colada, sem login pelo navegador` });
  return false;
}

export async function settingsRoutes(app: FastifyInstance) {
  await ensureSettingsTable(app.pool);
  // Teto antigo em US$ (claude_max_budget_usd) saiu do sistema: o orçamento agora é em tokens.
  await deleteSetting(app.pool, 'claude_max_budget_usd');
  // Um fluxo de login por conta OAuth (A e B podem estar conectando ao mesmo tempo; C/D não logam).
  const flows: Partial<Record<ClaudeSlot, LoginFlow | null>> = { a: null, b: null };
  const currentUser = { id: null as number | null };

  app.addHook('preHandler', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'não autenticado' });
    if (req.user.role !== 'owner') return reply.code(403).send({ error: 'só o admin' });
  });

  async function contaInfo(slot: ClaudeSlot) {
    const token = await getSetting(app.pool, claudeTokenKey(slot));
    const oauth = claudeSlotKind(slot) === 'oauth';
    // A/B: duas formas de estar conectado, token estático (`claude setup-token`, salvo aqui no
    // Postgres) ou sessão do login normal (`claude auth login`, vive em ~/.claude[-b]/.credentials.json
    // e se renova sozinha — nunca copiada pra cá, ver claude/login.ts). C/D: só a chave de API colada.
    const fileCreds = oauth && !token ? await readClaudeCredentials(slot as 'a' | 'b') : null;
    return {
      kind: oauth ? 'oauth' as const : 'apikey' as const,
      token_set: !!token || !!fileCreds,
      token_hint: maskToken(token),
      via: token ? 'token' : (fileCreds ? 'login' : null),
    };
  }

  app.get('/api/settings', async () => {
    const [contaA, contaB, contaC, contaD, activeSlot, mode, model, budget, usdBudget] = await Promise.all([
      contaInfo('a'), contaInfo('b'), contaInfo('c'), contaInfo('d'), getActiveClaudeSlot(app.pool),
      getSetting(app.pool, KEYS.defaultMode), getSetting(app.pool, KEYS.defaultModel), getSetting(app.pool, KEYS.taskBudgetTokens),
      getSetting(app.pool, KEYS.usdBudgetWeekly)]);
    const { rows } = await app.pool.query('SELECT key, updated_at, u.name AS updated_by FROM settings s LEFT JOIN users u ON u.id = s.updated_by');
    const linux_user = process.env.USER ?? null;
    return {
      claude: {
        active_slot: activeSlot,
        accounts: { a: { ...contaA, linux_user }, b: { ...contaB, linux_user }, c: { ...contaC, linux_user }, d: { ...contaD, linux_user } },
      },
      defaults: {
        permission_mode: mode ?? 'acceptEdits', model: model ?? '', task_budget_tokens: budget ? Number(budget) : null,
        usd_budget_weekly: usdBudget ? Number(usdBudget) : null,
      },
      meta: rows,
    };
  });

  app.put<{ Body: { slot?: string } }>('/api/settings/claude-active', async (req, reply) => {
    const slot = slotDe(req.body?.slot);
    const info = await contaInfo(slot);
    if (!info.token_set) return reply.code(400).send({ error: `conta ${slot.toUpperCase()} ainda não está conectada` });
    // Quem estiver com turno rodando agora (conta antiga) é parado, a troca aplica, e cada um reabre
    // sozinho com um aviso do Orion — ver claude/trocaConta.ts pro porquê de precisar disso.
    const retomadas = await trocarContaAoVivo(app.pool, app.motor, async () => {
      await setSetting(app.pool, KEYS.claudeActiveAccount, slot, req.user!.id);
    }, m => app.log.info(m));
    app.log.info(`conta Claude ativa trocada para ${slot.toUpperCase()} por ${req.user!.email}${retomadas.length ? ` (${retomadas.length} sessão(ões) retomada(s))` : ''}`);
    return { ok: true, active_slot: slot, sessoes_retomadas: retomadas.length };
  });

  app.put<{ Body: { token?: string }; Querystring: { slot?: string } }>('/api/settings/claude-token', async (req, reply) => {
    const slot = slotDe(req.query?.slot);
    const token = (req.body?.token ?? '').trim();
    if (looksLikeAuthCode(token)) return reply.code(400).send({ error: 'isso é o código da página de autorização, não um token: clique em Conectar e cole no campo do código que aparece em cima' });
    if (!looksLikeClaudeToken(token)) return reply.code(400).send({ error: 'isso não parece um token do `claude setup-token` (começa com sk-ant-)' });
    await setSetting(app.pool, claudeTokenKey(slot), token, req.user!.id);
    return { ok: true, token_hint: maskToken(token) };
  });

  app.delete<{ Querystring: { slot?: string } }>('/api/settings/claude-token', async (req) => {
    const slot = slotDe(req.query?.slot);
    await deleteSetting(app.pool, claudeTokenKey(slot));
    // Se a conexão ativa era via `claude auth login` (sem token no Postgres), desconectar precisa
    // também invalidar o arquivo de credenciais, senão sdkEnv(null) continuaria caindo nele. C/D não
    // têm arquivo (só chave de API colada).
    if (slot === 'a' || slot === 'b') {
      try { await unlink(credentialsPath(slot)); } catch { /* não tinha arquivo (era conexão por token) — normal */ }
    }
    app.log.info(`token do Claude (conta ${slot.toUpperCase()}) removido por ${req.user!.email}`);
    return { ok: true };
  });

  /** Teste real e barato: uma pergunta, sem ferramentas, um turno. */
  app.post<{ Querystring: { slot?: string } }>('/api/settings/claude-token/test', async (req) => {
    const slot = slotDe(req.query?.slot);
    const token = await resolveClaudeToken(app.pool, slot);
    const t0 = Date.now();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 90_000);
    let model = '', text = '', error = '';
    try {
      const q = query({ prompt: 'Responda apenas com a palavra: ok', options: {
        cwd: '/tmp', maxTurns: 1, tools: [], permissionMode: 'default', settingSources: [], abortController: abort, env: sdkEnv(token),
        systemPrompt: 'Você é um teste de conexão. Responda só "ok".',
      } });
      for await (const m of q) {
        if (m.type === 'system' && m.subtype === 'init') model = m.model;
        if (m.type === 'assistant') for (const b of m.message.content) if (b.type === 'text') text += b.text;
        if (m.type === 'result') { if (m.is_error) error = (m as any).result ?? m.subtype; }
      }
    } catch (e: any) {
      error = String(e?.message ?? e);
    } finally { clearTimeout(timer); }
    return { ok: !error, model, reply: text.trim().slice(0, 200), ms: Date.now() - t0, error: error || null, via: token ? 'token' : 'login do usuário linux' };
  });

  /** Login pelo navegador, igual ao plugin: a Central roda `claude auth login --claudeai` na c3 e faz
   * a ponte (ver claude/login.ts pro porquê da troca do `setup-token`). Conta B usa `CLAUDE_CONFIG_DIR`
   * (configDirFor) pra guardar a sessão num diretório próprio, sem sobrescrever a conta A. */
  app.post<{ Querystring: { slot?: string } }>('/api/settings/claude-login/start', async (req, reply) => {
    const slot = slotDe(req.query?.slot);
    if (!exigeOauth(slot, reply)) return;
    currentUser.id = req.user!.id;
    let flow = flows[slot];
    if (!flow || flow.state === 'done' || flow.state === 'error' || flow.state === 'idle') {
      if (slot === 'b') await mkdir(configDirFor('b'), { recursive: true });
      flow = new LoginFlow({
        configDir: slot === 'b' ? configDirFor('b') : undefined,
        readCredentialsFallback: async () => (await readClaudeCredentials(slot as 'a' | 'b'))?.accessToken ?? null,
        onToken: async (token) => { await setSetting(app.pool, claudeTokenKey(slot), token, currentUser.id); app.log.info(`token do Claude (conta ${slot.toUpperCase()}) salvo pelo login no navegador`); },
        onFileAuth: async () => { app.log.info(`login do Claude (conta ${slot.toUpperCase()}) concluído via claude auth login (sessão no arquivo de credenciais, sem token estático)`); },
      });
      flows[slot] = flow;
      flow.start();
    }
    await new Promise(r => setTimeout(r, 1500));
    for (let i = 0; i < 40 && !flow.url && flow.state !== 'error'; i++) await new Promise(r => setTimeout(r, 250));
    return flow.snapshot();
  });
  app.get<{ Querystring: { slot?: string } }>('/api/settings/claude-login', async (req) => {
    const flow = flows[slotDe(req.query?.slot)];
    return flow ? flow.snapshot() : { state: 'idle', url: null, error: null, started_at: null, output_tail: '' };
  });
  app.post<{ Body: { code?: string }; Querystring: { slot?: string } }>('/api/settings/claude-login/code', async (req, reply) => {
    const flow = flows[slotDe(req.query?.slot)];
    if (!flow) return reply.code(400).send({ error: 'login não iniciado' });
    // 29/11/2026: o Chrome preencheu o campo com o e-mail e o login gastou a tentativa com "Invalid code".
    if (!looksLikeAuthCode(req.body?.code ?? '')) return reply.code(400).send({ error: 'isso não é o código da página de autorização (formato algo#algo, botão "Copiar código")' });
    if (!flow.submitCode(req.body?.code ?? '')) return reply.code(400).send({ error: `não dá para enviar o código agora (estado ${flow.state})` });
    for (let i = 0; i < 120 && flow.state === 'exchanging'; i++) await new Promise(r => setTimeout(r, 250));
    return flow.snapshot();
  });
  app.post<{ Querystring: { slot?: string } }>('/api/settings/claude-login/cancel', async (req) => {
    const flow = flows[slotDe(req.query?.slot)];
    flow?.cancel();
    return flow ? flow.snapshot() : { state: 'idle' };
  });

  app.put<{ Body: { permission_mode?: string; model?: string; task_budget_tokens?: number | null; usd_budget_weekly?: number | null } }>('/api/settings/defaults', async (req, reply) => {
    const b = req.body ?? {};
    if (b.permission_mode !== undefined) {
      if (!['acceptEdits', 'default', 'plan', 'auto'].includes(b.permission_mode)) return reply.code(400).send({ error: 'modo inválido' });
      await setSetting(app.pool, KEYS.defaultMode, b.permission_mode, req.user!.id);
    }
    if (b.model !== undefined) await setSetting(app.pool, KEYS.defaultModel, String(b.model).trim(), req.user!.id);
    // Orçamento em tokens por mensagem (taskBudget do SDK). Vazio/null/0 = sem limite (apaga a configuração).
    if (b.task_budget_tokens === null || b.task_budget_tokens === 0) await deleteSetting(app.pool, KEYS.taskBudgetTokens);
    else if (b.task_budget_tokens !== undefined) {
      const n = Number(b.task_budget_tokens);
      if (!(Number.isInteger(n) && n >= 1000)) return reply.code(400).send({ error: 'orçamento de tokens: número inteiro a partir de 1000' });
      await setSetting(app.pool, KEYS.taskBudgetTokens, String(n), req.user!.id);
    }
    // Teto semanal em USD (contas de chave de API, sem Admin API pra saber o teto real — ver pricing.ts).
    if (b.usd_budget_weekly === null || b.usd_budget_weekly === 0) await deleteSetting(app.pool, KEYS.usdBudgetWeekly);
    else if (b.usd_budget_weekly !== undefined) {
      const n = Number(b.usd_budget_weekly);
      if (!(Number.isFinite(n) && n > 0)) return reply.code(400).send({ error: 'teto semanal em USD: número maior que zero' });
      await setSetting(app.pool, KEYS.usdBudgetWeekly, String(n), req.user!.id);
    }
    return { ok: true };
  });

  // Conector MCP público (/mcp, ver routes/mcp.ts): token Bearer pra adicionar o Orion em claude.ai > Conectores.
  app.get('/api/settings/mcp-connector', async (req) => {
    const token = await getOrCreateMcpToken(app.pool, req.user!.id);
    return { url: `${req.protocol}://${req.hostname}/mcp`, token };
  });
  app.post('/api/settings/mcp-connector/regenerate', async (req) => {
    const token = randomBytes(24).toString('hex');
    await setSetting(app.pool, KEYS.mcpToken, token, req.user!.id);
    return { url: `${req.protocol}://${req.hostname}/mcp`, token };
  });

  // URL do banco de produção de cada projeto (segredo): usada só pelo backup antes de SQL destrutivo e pelo backup noturno.
  app.get<{ Params: { id: string } }>('/api/projects/:id/db-url', async (req) => {
    const url = await getSetting(app.pool, dbUrlKey(Number(req.params.id)));
    return { configurado: !!url, mascarado: maskToken(url) };
  });
  app.put<{ Params: { id: string }; Body: { url?: string | null } }>('/api/projects/:id/db-url', async (req, reply) => {
    const id = Number(req.params.id);
    const { rows } = await app.pool.query('SELECT 1 FROM projects WHERE id = $1', [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'projeto não existe' });
    const url = req.body?.url ?? null;
    if (url === null || url === '') { await deleteSetting(app.pool, dbUrlKey(id)); return { configurado: false, mascarado: null }; }
    if (!ehDbUrl(url)) return reply.code(400).send({ error: 'use uma URL postgres:// ou postgresql://' });
    await setSetting(app.pool, dbUrlKey(id), url, req.user!.id);
    return { configurado: true, mascarado: maskToken(url) };
  });
}
