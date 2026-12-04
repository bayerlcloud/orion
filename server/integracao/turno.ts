import { execFile } from 'node:child_process';
import { access, readdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { commitTurno, commitsAFrente, integrate, raizLimpa, runTests, sincronizarComBase } from '../tasks/git.js';
import { escreverPedido } from '../deploy/estado.js';
import type { FilaIntegracao } from './fila.js';

/**
 * Worktree por pessoa, publicação por comando (Danilo, 01/10/2026; substitui a junção automática a
 * cada turno da spec 2026-09-30-preview-design, Parte 2). Só para sessões numa worktree do projeto:
 * - início do turno: traz a raiz para a worktree (trabalha sempre sobre o que já foi publicado);
 * - fim do turno: só commita na worktree (nada sobe sozinho);
 * - "publica": commit, traz a raiz, testes, junta na raiz (o preview <projeto>.bayerl.cloud mostra);
 * - "deploy": publica, manda a raiz para o GitHub e roda o deploy.sh da raiz (Orion: pedido.json).
 */

/** O próprio Orion publica pela fila do systemd (pedido.json), não por deploy.sh. */
export const ORION_RAIZ = '/srv/orion';
// 30 min: com UM deploy por vez (ver comandoIsolado), o segundo pode esperar o build do primeiro (10 min) e ainda rodar o seu.
const DEPLOY_TIMEOUT = 30 * 60_000;
// Smoke é um healthcheck (curl, poucos segundos): 2 min. Rollback pode rebuildar ou trocar symlink: 10 min.
const SMOKE_TIMEOUT = 2 * 60_000;
const ROLLBACK_TIMEOUT = 10 * 60_000;

export type Resultado = { ok: boolean; texto: string };
export type Publicador = { raiz: string; publicar: () => Promise<Resultado>; deploy: () => Promise<Resultado> };
export type Ganchos = { antes: () => Promise<void>; depois: () => Promise<void>; publicador: Publicador };

type Projeto = { id: number; path: string; default_branch: string };
type Rodar = (cmd: string, args: string[], cwd: string, timeoutMs?: number) => Promise<{ code: number; out: string }>;
type Opcoes = {
  cwd: string; projeto: Projeto | null; prompt: string; fila: FilaIntegracao;
  /** Quem pediu (vai no pedido de publicação do Orion). */
  pessoa?: string;
  /** Nota na sessão sem abrir turno. */
  registrar?: (texto: string) => void;
  /** Aviso no WhatsApp (settings.vps_alerta_destino) quando o smoke pós-deploy falha. */
  avisar?: (texto: string) => Promise<unknown>;
  integrar?: typeof integrate;
  rodar?: Rodar;
  pedirOrion?: (por: string) => Promise<void>;
};

/** Cadeado global dos deploys: um build pesado por vez na c3 (dois de 5 GB juntos = swap cheio pra todo mundo). */
export const DEPLOY_LOCK = '/tmp/orion-deploys.lock';

/**
 * Isolamento do deploy.sh (23/11/2026). Rodado como filho do painel, o build do Brandspace (heap de 6 GB no
 * package.json) entrava no cgroup do orion-central (MemoryHigh=6G) e estrangulava o painel inteiro: swap
 * 100%, load 30, site sem responder — 20 publicações no dia, uma atrás da outra (12/11 foi igual). Agora
 * o script roda num scope do gerente de usuário (`systemd-run --user --scope`: fora do cgroup do serviço,
 * mesmo env/cwd/stdio, exit code preservado — provado na c3 em 23/11) com teto próprio de memória e UM
 * deploy por vez (flock global). Só o `bash ./deploy.sh` (e smoke.sh/rollback.sh, ver rodarSmoke); git e o resto seguem direto.
 * Desligável com ORION_DEPLOY_ISOLADO=0. ponytail: teto fixo em 8G; vira meta do projeto se algum precisar de mais.
 */
export function comandoIsolado(cmd: string, args: string[], cwd: string, o: { uid?: number; agora?: number; isolar?: boolean; env?: NodeJS.ProcessEnv } = {}): { cmd: string; args: string[]; unit: string | null; env: Record<string, string> } {
  const isolar = o.isolar ?? process.env.ORION_DEPLOY_ISOLADO !== '0';
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env ?? process.env)) if (typeof v === 'string') env[k] = v;
  env.GIT_TERMINAL_PROMPT = '0';
  if (!isolar || cmd !== 'bash' || !/^\.\/(deploy|smoke|rollback)\.sh$/.test(args[0] ?? '')) return { cmd, args, unit: null, env };
  // smoke.sh é leve e tem 2 min: não pode ficar preso atrás do build de outro projeto, então entra no scope sem o cadeado.
  // rollback.sh tem 10 min de teto: espera o cadeado só 5 min e sai com 75 (EX_TEMPFAIL) em vez de ser morto no meio da espera.
  const cadeado = args[0] === './smoke.sh' ? [] : args[0] === './rollback.sh' ? ['flock', '-w', '300', '-E', '75', DEPLOY_LOCK] : ['flock', '-w', '1200', DEPLOY_LOCK];
  const slug = path.basename(cwd).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'projeto';
  const unit = `orion-deploy-${slug}-${(o.agora ?? Date.now()).toString(36)}`;
  env.XDG_RUNTIME_DIR ??= `/run/user/${uid}`;
  env.DBUS_SESSION_BUS_ADDRESS ??= `unix:path=/run/user/${uid}/bus`;
  return {
    cmd: 'systemd-run',
    // Teto subiu de 6G/5G pra 8G/7G em 04/12: build do Brandspace estourava heap mesmo com swap sobrando (4 falhas seguidas, Guilherme).
    args: ['--user', '--scope', '--quiet', `--unit=${unit}`, '--slice=orion-deploys.slice', '-p', 'MemoryMax=8G', '-p', 'MemoryHigh=7G', '-p', 'CPUWeight=50',
      ...cadeado, cmd, ...args],
    unit, env,
  };
}

const rodarPadrao: Rodar = (cmd, args, cwd, timeoutMs) => new Promise((resolve) => {
  const c = comandoIsolado(cmd, args, cwd);
  const timeout = timeoutMs ?? DEPLOY_TIMEOUT;
  const codigo = (err: unknown) => (err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0);
  execFile(c.cmd, c.args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', env: c.env }, (err, stdout, stderr) => {
    // Morto por tempo: o motivo vai na saída (o smoke mostra as últimas linhas).
    const out = `${stdout ?? ''}${stderr ?? ''}${err && (err as { killed?: boolean }).killed ? `\n[tempo esgotado: ${Math.round(timeout / 1000)}s]` : ''}`;
    // Timeout: o execFile só mata o systemd-run; derruba o scope inteiro (build e filhos) pra não sobrar órfão.
    if (c.unit && err && (err as { killed?: boolean }).killed) execFile('systemctl', ['--user', 'stop', `${c.unit}.scope`], { env: c.env }, () => {});
    // Gerente de usuário fora do ar: roda direto, como antes, e deixa o motivo na saída.
    if (c.unit && codigo(err) !== 0 && /Failed to connect to bus|Failed to start transient|systemd-run: (command )?not found|ENOENT/i.test(`${out}${(err as Error | null)?.message ?? ''}`)) {
      execFile(cmd, args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', env: { ...c.env } },
        (e2, so2, se2) => resolve({ code: codigo(e2), out: `[isolamento indisponível (${out.trim().slice(0, 120)}); rodou direto]\n${so2 ?? ''}${se2 ?? ''}` }));
      return;
    }
    resolve({ code: codigo(err), out });
  });
});

const fim = (t: string, n = 1500) => t.trim().slice(-n);

function arquivosEmConflito(log: string): string {
  const nomes = [...log.matchAll(/(?:Merge conflict in|CONFLICT \([^)]*\): .* in) (.+)/g)].map(m => m[1].trim());
  return [...new Set(nomes)].join(', ') || 'arquivos do projeto';
}

const existe = (p: string) => access(p).then(() => true, () => false);

/** Sites estáticos em sites/<slug>/deploy.sh (ex: bayerlpress). Roda cada um; falha num site não para os demais. */
async function rodarSitesEstaticos(raiz: string, rodar: Rodar): Promise<string> {
  const dir = path.join(raiz, 'sites');
  if (!(await existe(dir))) return '';
  const entradas = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const slugs = entradas.filter(e => e.isDirectory() && !e.name.startsWith('_')).map(e => e.name);
  const linhas: string[] = [];
  for (const slug of slugs) {
    const site = path.join(dir, slug);
    if (!(await existe(path.join(site, 'deploy.sh')))) continue;
    const r = await rodar('bash', ['./deploy.sh'], site);
    linhas.push(r.code === 0 ? `  - ${slug}: ok.` : `  - ${slug}: FALHOU (exit ${r.code}). ${fim(r.out, 300)}`);
  }
  return linhas.length ? `\nSites estáticos:\n${linhas.join('\n')}` : '';
}

/**
 * Smoke test pós-deploy com rollback (27/11/2026): deploy.sh com exit 0 não prova que o site subiu, e ninguém sabia até
 * um cliente reclamar. Convenção: arquivos na RAIZ do projeto, ao lado do deploy.sh (é onde todos os projetos de
 * /srv/projects já têm o deploy.sh; nenhum usa pasta deploy/):
 * - smoke.sh: roda depois do deploy.sh (bash, cwd raiz, 2 min, mesmo scope do deploy). Exit 0 = ok. Sem o arquivo, nada muda.
 * - rollback.sh: roda se o smoke falhar (10 min, isolado como o deploy). Sem o arquivo, só registra a falha.
 * Nunca inventa rollback por git reset na raiz do cliente: voltar é decisão de cada projeto, no script dele.
 * Com smoke falho os sites estáticos (sites/<slug>/deploy.sh) não rodam: decisão, para parar no primeiro passo que falhar.
 */
async function rodarSmoke(raiz: string, rodar: Rodar, avisar?: (texto: string) => Promise<unknown>): Promise<Resultado> {
  if (!(await existe(path.join(raiz, 'smoke.sh')))) return { ok: true, texto: '' };
  const t0 = Date.now();
  const s = await rodar('bash', ['./smoke.sh'], raiz, SMOKE_TIMEOUT);
  const seg = Math.round((Date.now() - t0) / 1000);
  if (s.code === 0) { console.log(`[smoke] ${path.basename(raiz)}: ok (${seg}s)`); return { ok: true, texto: ` Smoke: ok (${seg}s).` }; }
  const ultimas = s.out.trim().split('\n').slice(-5).join('\n');
  let rollback = 'sem rollback.sh';
  if (await existe(path.join(raiz, 'rollback.sh'))) {
    const r = await rodar('bash', ['./rollback.sh'], raiz, ROLLBACK_TIMEOUT);
    rollback = r.code === 0 ? 'ok' : r.code === 75 ? 'não rodou (outro deploy segurou o cadeado por 5 min)' : `falhou (exit ${r.code})\n${fim(r.out, 300)}`;
  }
  const projeto = path.basename(raiz);
  const resumo = `smoke FALHOU (exit ${s.code}, ${seg}s); rollback: ${rollback.split('\n')[0]}`;
  console.warn(`[smoke] ${projeto}: ${resumo}`);
  try { await avisar?.(`⚠️ Deploy de ${projeto}: ${resumo}.\n${ultimas}`); } catch (e) { console.warn(`[smoke] aviso não saiu: ${(e as Error)?.message ?? e}`); }
  return { ok: false, texto: ` Smoke FALHOU (exit ${s.code}, ${seg}s; últimas linhas):\n${ultimas}\nrollback: ${rollback}` };
}

export function ganchosDaSessao(o: Opcoes): Ganchos | undefined {
  const { projeto } = o;
  if (!projeto || path.resolve(o.cwd) === path.resolve(projeto.path)) return undefined;
  const raiz = projeto.path;
  const base = projeto.default_branch || 'main';
  const integrar = o.integrar ?? integrate;
  const rodar = o.rodar ?? rodarPadrao;

  async function publicar(): Promise<Resultado> {
    const c = await commitTurno(o.cwd, o.prompt);
    if (!c.branch || c.branch === 'HEAD' || c.branch === base) return { ok: false, texto: `a worktree não está numa branch própria (${c.branch ?? 'sem branch'}); nada subiu.` };
    // Commit que falhou com a worktree suja era engolido e virava "nada novo para subir" (01/10/2026): agora é erro.
    if (c.sujo && !c.commitou) return { ok: false, texto: `o commit na worktree falhou; nada subiu. git: ${fim(c.log, 500)}` };
    const s = await sincronizarComBase(o.cwd, base);
    if (!s.ok) return { ok: false, texto: s.conflito
      ? `conflito com a raiz (${arquivosEmConflito(s.log)}); nada subiu. Rode git merge ${base} nesta pasta, junte mantendo as duas mudanças, faça o commit e publique de novo.`
      : `não consegui trazer a raiz para a worktree; nada subiu. git: ${fim(s.log, 400)}` };
    if ((await commitsAFrente(o.cwd, base)) === 0) return { ok: true, texto: 'nada novo para subir: a raiz já tem tudo desta worktree.' };
    // Worktree nasce sem node_modules; os testes usam o da raiz (commitTurno nunca commita o symlink).
    if (!(await existe(path.join(o.cwd, 'node_modules'))) && (await existe(path.join(raiz, 'node_modules'))))
      await symlink(path.join(raiz, 'node_modules'), path.join(o.cwd, 'node_modules')).catch(() => {});
    const t = await runTests(o.cwd);
    if (!t.ok) return { ok: false, texto: `os testes falharam; nada subiu.\n${fim(t.tail)}` };
    return o.fila.enfileirar(projeto!.id, async (): Promise<Resultado> => {
      if (!(await raizLimpa(raiz))) return { ok: false, texto: 'a pasta raiz tem edição direta não enviada; nada subiu. Alguém precisa enviar ou descartar o que está na raiz.' };
      const r = await integrar(raiz, c.branch!, base);
      if (r.ok) { o.registrar?.(`Publicado na raiz (branch ${c.branch}).`); return { ok: true, texto: `subiu para a raiz (${base}).` }; }
      return { ok: false, texto: r.conflict
        ? `alguém publicou na raiz agora e deu conflito (${arquivosEmConflito(r.log)}); nada subiu. Rode git merge ${base} nesta pasta, resolva e publique de novo.`
        : `o git falhou ao juntar na raiz; nada subiu. ${fim(r.log, 400)}` };
    });
  }

  async function deploy(): Promise<Resultado> {
    const p = await publicar();
    if (!p.ok) return { ok: false, texto: `Deploy cancelado: ${p.texto}` };
    if (path.resolve(raiz) === ORION_RAIZ) {
      await (o.pedirOrion ?? ((por) => escreverPedido('main', por)))(`${o.pessoa ?? 'alguém'} (via Claude)`);
      return { ok: true, texto: `${p.texto} Pedido de publicação do Orion na fila: acompanhe /srv/builds/status.json (o painel reinicia no fim; com o motor separado a sessão segue).` };
    }
    // ponytail: deploy dentro da fila do projeto segura as publicações do projeto até acabar (1 a 2 min); fila separada se incomodar.
    return o.fila.enfileirar(projeto!.id, async (): Promise<Resultado> => {
      if (!(await raizLimpa(raiz))) return { ok: false, texto: `${p.texto} Deploy cancelado: a raiz tem edição direta não enviada.` };
      if (!(await existe(path.join(raiz, 'deploy.sh')))) return { ok: false, texto: `${p.texto} Deploy cancelado: o projeto não tem deploy.sh na raiz.` };
      const remoto = await rodar('git', ['remote'], raiz);
      let git = 'sem GitHub configurado (sem remote origin).';
      if (/^origin$/m.test(remoto.out)) {
        const push = await rodar('git', ['push', 'origin', base], raiz);
        if (push.code !== 0) return { ok: false, texto: `${p.texto} Deploy cancelado: o push para o GitHub falhou.\n${fim(push.out, 600)}` };
        git = `GitHub atualizado (origin ${base}).`;
      }
      const d = await rodar('bash', ['./deploy.sh'], raiz);
      if (d.code !== 0) return { ok: false, texto: `${p.texto} ${git} O deploy.sh FALHOU (exit ${d.code}); produção segue com a versão anterior.\n${fim(d.out)}` };
      const smoke = await rodarSmoke(raiz, rodar, o.avisar);
      if (!smoke.ok) { o.registrar?.('Deploy feito, mas o smoke falhou (veja o resultado).'); return { ok: false, texto: `${p.texto} ${git} Deploy feito.${smoke.texto}` }; }
      // ponytail: sites estáticos em sites/<slug>/deploy.sh (convenção do bayerlpress/sites/README.md) rodam também; falha num site não derruba os outros.
      const sites = await rodarSitesEstaticos(raiz, rodar);
      o.registrar?.('Deploy feito a partir da raiz.');
      return { ok: true, texto: `${p.texto} ${git} Deploy feito.${smoke.texto}\n${fim(d.out, 800)}${sites}` };
    });
  }

  return {
    antes: async () => { await sincronizarComBase(o.cwd, base); },
    depois: async () => { await commitTurno(o.cwd, o.prompt); },
    publicador: { raiz, publicar, deploy },
  };
}
