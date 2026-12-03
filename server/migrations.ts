import type { Pool } from 'pg';

const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: '001_init',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        linux_user TEXT,
        role TEXT NOT NULL CHECK (role IN ('owner','member')),
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS web_sessions (
        id TEXT PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS logins (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ts TIMESTAMPTZ NOT NULL DEFAULT now(),
        ip TEXT,
        user_agent TEXT
      );
    `,
  },
  {
    id: '002_drive',
    sql: `
      CREATE TABLE IF NOT EXISTS drive_files (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        size BIGINT NOT NULL DEFAULT 0,
        mime TEXT NOT NULL DEFAULT 'application/octet-stream',
        path TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS drive_files_user_created_idx ON drive_files (user_id, created_at DESC);
    `,
  },
  {
    id: '003_claude',
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id SERIAL PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        rules TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS claude_sessions (
        id TEXT PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id),
        project_id INT REFERENCES projects(id),
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
        status TEXT NOT NULL DEFAULT 'idle',
        cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
        turns INT NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS claude_sessions_updated ON claude_sessions (updated_at DESC);
      CREATE TABLE IF NOT EXISTS claude_events (
        id BIGSERIAL PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES claude_sessions(id) ON DELETE CASCADE,
        seq INT NOT NULL,
        ts TIMESTAMPTZ NOT NULL DEFAULT now(),
        type TEXT NOT NULL,
        payload JSONB NOT NULL,
        UNIQUE (session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS claude_approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES claude_sessions(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        input JSONB NOT NULL,
        decision TEXT,
        decided_by INT REFERENCES users(id),
        requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        decided_at TIMESTAMPTZ
      );
      INSERT INTO projects (slug, name, path, rules) VALUES ('orion', 'Orion (este sistema)', '/srv/orion', NULL)
        ON CONFLICT (slug) DO NOTHING;
    `,
  },
  {
    id: '004_inventory',
    sql: `
      CREATE TABLE IF NOT EXISTS inventory_snapshots (
        id SERIAL PRIMARY KEY,
        ts TIMESTAMPTZ NOT NULL DEFAULT now(),
        data JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inventory_snapshots_ts_idx ON inventory_snapshots (ts DESC, id DESC);
    `,
  },
  {
    id: '005_tools',
    sql: `
      CREATE TABLE IF NOT EXISTS tools (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('tool','skill','mcp')),
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT '⚙️',
        status TEXT NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','inativo')),
        link TEXT,
        created_by INT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS tools_kind_idx ON tools (kind, name);
    `,
  },
  {
    id: '006_claude_ui_state',
    sql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS claude_open_tabs JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS claude_active_session TEXT;
    `,
  },
  {
    id: '007_explorer_ui_state',
    sql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS explorer_expanded_keys JSONB;
    `,
  },
  {
    id: '008_tools_details',
    sql: `
      ALTER TABLE tools ADD COLUMN IF NOT EXISTS details TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    // Paridade de persistência do esforço com modo/modelo (28/09/2026, follow-up ao vivo do Bayerl —
    // ver PARIDADE.md): até aqui `effort` nunca tinha coluna própria, só era reenviado em cada
    // create/send e resetava pra 'medium' a cada reload/troca de aba. Nullable, sem DEFAULT — mesmo
    // tipo de `model` (não de `permission_mode`, que é NOT NULL DEFAULT): sessão sem esforço
    // explícito escolhido é um estado válido ("sem override", deixa o SDK/conta decidir), não um
    // valor ausente que precisa de um default fixo gravado no banco.
    id: '009_claude_effort',
    sql: `
      ALTER TABLE claude_sessions ADD COLUMN IF NOT EXISTS effort TEXT;
    `,
  },
  {
    // Painel de skills da "Aba Claude" (ver PARIDADE.md, server/claude/skills.ts): habilitar/
    // desabilitar uma skill descoberta em disco, por projeto. Só guarda OVERRIDES explícitos — uma
    // skill sem linha aqui está habilitada (comportamento de sempre); a linha só existe depois que
    // alguém mexe no toggle pelo menos uma vez. `enabled` nunca é NULL: a ausência da linha já
    // representa "sem override" (mesmo padrão de `claude_sessions.effort`, nullable — aqui a
    // "ausência" é a linha inteira, não um valor nulo dentro dela).
    id: '010_claude_skill_settings',
    sql: `
      CREATE TABLE IF NOT EXISTS claude_skill_settings (
        project_id INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        skill_name TEXT NOT NULL,
        enabled BOOLEAN NOT NULL,
        updated_by INT REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (project_id, skill_name)
      );
    `,
  },
  {
    // "Aba Claude" — agrupamento de sessões em pastas nomeadas (ver PARIDADE.md, item 12 da seção
    // 13): até aqui `claude_sessions` não tinha nenhum conceito de pasta/grupo manual — só o
    // "Agrupar por Nenhum/Projeto/Atividade" automático e nunca persistido (web/src/claude/mapper.ts
    // `groupSessions`). Tabela nova em vez de só uma coluna: uma pasta tem metadados próprios (nome,
    // quem criou, quando) independentes de qualquer sessão, inclusive pode existir vazia (criada mas
    // sem nada dentro ainda) — uma coluna sozinha em claude_sessions não teria onde guardar isso.
    // `id TEXT` (não SERIAL) pro mesmo padrão de `claude_sessions.id` (gerado com randomUUID() na
    // rota, não pelo Postgres). `created_by` só pra auditoria — grupos são compartilhados entre todos
    // os usuários (mesmo modelo de "caixa compartilhada" que claude_sessions já tem: GET
    // /api/claude/sessions devolve as sessões de TODOS os usuários, sem filtro por dono; ver
    // PARIDADE.md pra essa decisão de escopo). `group_id` em claude_sessions: FK nullable com
    // ON DELETE SET NULL — apagar uma pasta solta as sessões de volta pro nível raiz ("Sem pasta"),
    // nunca apaga a sessão em si.
    id: '011_claude_session_groups',
    sql: `
      CREATE TABLE IF NOT EXISTS claude_session_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_by INT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE claude_sessions ADD COLUMN IF NOT EXISTS group_id TEXT REFERENCES claude_session_groups(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS claude_sessions_group_idx ON claude_sessions (group_id);
    `,
  },
  {
    // Ponte de root do chat (server/claude/rootTool.ts + deploy/root-run.py): cada aprovação de
    // mcp__orion-root__exec vale para UMA execução; o helper marca used_at ao consumir.
    id: '012_claude_approvals_used_at',
    sql: `ALTER TABLE claude_approvals ADD COLUMN IF NOT EXISTS used_at TIMESTAMPTZ;`,
  },
  {
    id: '012_tools_tag',
    sql: `
      ALTER TABLE tools ADD COLUMN IF NOT EXISTS tag TEXT;
    `,
  },
  {
    // Tokens no lugar de US$ (pedido do Danilo, 30/09/2026): total acumulado por sessão, somado a
    // cada result do SDK. cost_usd fica no banco (dado histórico), mas ninguém mais lê nem escreve.
    id: '013_claude_sessions_tokens',
    sql: `
      ALTER TABLE claude_sessions ADD COLUMN IF NOT EXISTS input_tokens BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE claude_sessions ADD COLUMN IF NOT EXISTS output_tokens BIGINT NOT NULL DEFAULT 0;
    `,
  },
  {
    // Seção Projetos do Dash: o que não dá para descobrir sozinho (URL de produção, banco, notas), editado no card.
    id: '014_projects_meta',
    sql: `ALTER TABLE projects ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb;`,
  },
  {
    // Previews ao vivo (spec 2026-09-30-preview-design): user_id nulo = preview raiz do projeto.
    id: '015_previews',
    sql: `
      CREATE TABLE IF NOT EXISTS previews (
        id SERIAL PRIMARY KEY,
        project_id INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        host TEXT NOT NULL UNIQUE,
        port INT NOT NULL UNIQUE,
        worktree_path TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS previews_par ON previews (project_id, COALESCE(user_id, 0));
    `,
  },
  {
    // Rascunho da caixa de mensagem salvo no servidor, por pessoa e por sessão (sobrevive a F5,
    // fechar o navegador e trocar de aparelho). Apagado ao enviar.
    id: '016_claude_drafts',
    sql: `
      CREATE TABLE IF NOT EXISTS claude_drafts (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES claude_sessions(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, session_id)
      );
    `,
  },
  {
    // Anexos do rascunho (já enviados ao servidor na hora de anexar): voltam junto com o texto.
    id: '017_claude_drafts_attachments',
    sql: `ALTER TABLE claude_drafts ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;`,
  },
  {
    // Sessão privada (pedido do Danilo, 09/10/2026): olhinho na sessão esconde ela de todo mundo
    // menos de quem criou e do owner. `sessions_private_default` em users: sessões novas dessa
    // pessoa já nascem privadas (ex.: tudo que o Gustavo faz só o Danilo vê).
    id: '018_claude_sessions_private',
    sql: `
      ALTER TABLE claude_sessions ADD COLUMN IF NOT EXISTS private BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_private_default BOOLEAN NOT NULL DEFAULT false;
    `,
  },
  {
    // Chat entre pessoas do painel (pedido do Danilo, 15/10/2026): canal único "equipe" (todo mundo) e
    // uma conversa por par de pessoas. `channel` guarda 'equipe' ou 'dm:<id menor>-<id maior>' — string
    // em vez de colunas from/to porque o canal "equipe" não tem destinatário. `chat_reads` guarda só o
    // último id lido por pessoa e canal, pra calcular o badge de não lida sem duplicar mensagem.
    id: '019_chat',
    sql: `
      CREATE TABLE IF NOT EXISTS chat_messages (
        id BIGSERIAL PRIMARY KEY,
        channel TEXT NOT NULL,
        from_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS chat_messages_channel_idx ON chat_messages (channel, id);
      CREATE TABLE IF NOT EXISTS chat_reads (
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        last_read_id BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, channel)
      );
    `,
  },
  {
    // Orion como participante do chat (decisão do conclave de 22/10/2026): sem usuário real na
    // tabela users (evita linha fake e FK fingida), from_user_id vira nullable e from_agent marca
    // a mensagem como resposta do Orion. GET/POST de chat.ts passam a LEFT JOIN em vez de JOIN.
    id: '020_chat_orion',
    sql: `
      ALTER TABLE chat_messages ALTER COLUMN from_user_id DROP NOT NULL;
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS from_agent BOOLEAN NOT NULL DEFAULT false;
    `,
  },
  {
    // Módulo Design (pedido do Guilherme, 22/10/2026): tema em texto vira HTML gerado pela IA,
    // em segundo plano, com histórico de ajustes. docs/superpowers/specs/2026-10-22-design-module-design.md.
    id: '021_designs',
    sql: `
      CREATE TABLE IF NOT EXISTS designs (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id),
        titulo TEXT NOT NULL,
        tema TEXT NOT NULL,
        html TEXT,
        status TEXT NOT NULL DEFAULT 'gerando' CHECK (status IN ('gerando', 'pronto', 'erro')),
        erro TEXT,
        historico JSONB NOT NULL DEFAULT '[]',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `,
  },
  {
    // Projetos de referência (pedido do Guilherme, 23/10/2026): fonte de design system dos
    // clientes, usada como referência multimodal ao gerar. docs/superpowers/specs/2026-10-23-design-projetos-design.md.
    id: '022_design_projects',
    sql: `
      CREATE TABLE IF NOT EXISTS design_projects (
        id SERIAL PRIMARY KEY,
        user_id INT NOT NULL REFERENCES users(id),
        nome TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS design_project_files (
        id SERIAL PRIMARY KEY,
        project_id INT NOT NULL REFERENCES design_projects(id) ON DELETE CASCADE,
        nome TEXT NOT NULL,
        caminho_disco TEXT NOT NULL,
        mime TEXT NOT NULL,
        size BIGINT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE designs ADD COLUMN IF NOT EXISTS project_id INT REFERENCES design_projects(id) ON DELETE SET NULL;
    `,
  },
  {
    // "Enquanto você estava fora" (claude/fora.ts, 27/11/2026): última vez que CADA pessoa viu CADA sessão,
    // pra saber o que aconteceu depois. `resumo` guarda o cache do resumo do Haiku ({ate_seq, texto, gerado_em})
    // aqui e não em claude_sessions porque ele depende do visto_em de cada pessoa.
    id: '023_claude_session_vistas',
    sql: `
      CREATE TABLE IF NOT EXISTS claude_session_vistas (
        session_id TEXT NOT NULL REFERENCES claude_sessions(id) ON DELETE CASCADE,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        visto_em TIMESTAMPTZ NOT NULL DEFAULT now(),
        resumo JSONB,
        PRIMARY KEY (session_id, user_id)
      );
    `,
  },
  {
    // Arquivo de eventos (tools/leveza.ts arquivarEventosAntigos): sessões paradas há 30+ dias saem de claude_events.
    id: '016_claude_events_arquivo',
    sql: `CREATE TABLE IF NOT EXISTS claude_events_arquivo (LIKE claude_events INCLUDING ALL);`,
  },
  {
    // Cofre (navegador compartilhado) virou opt-in por projeto: liga quem usou nos últimos 30 dias, pra ninguém perder nada.
    id: '017_projects_cofre_optin',
    sql: `UPDATE projects p SET meta = meta || '{"cofre": true}'::jsonb
           WHERE NOT (meta ? 'cofre')
             AND EXISTS (SELECT 1 FROM claude_sessions s JOIN claude_events e ON e.session_id = s.id
                          WHERE s.project_id = p.id AND e.type = 'assistant' AND e.ts > now() - interval '30 days' AND e.payload::text LIKE '%mcp__cofre__%');`,
  },
  {
    // Uso por turno, com a conta Claude (slot A/B/C/D) que processou: claude_sessions.input_tokens/
    // output_tokens são cumulativos da sessão inteira, sem saber qual conta gerou cada pedaço — sem
    // isto, "gasto em USD" de uma chave de API nova (conta C/D) misturava com uso antigo da conta de
    // login (ver claude/pricing.ts, routes/claude.ts "cost_usd").
    id: '018_claude_turn_usage',
    sql: `
      CREATE TABLE IF NOT EXISTS claude_turn_usage (
        id BIGSERIAL PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES claude_sessions(id) ON DELETE CASCADE,
        slot TEXT NOT NULL,
        model TEXT,
        input_tokens BIGINT NOT NULL DEFAULT 0,
        output_tokens BIGINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS claude_turn_usage_slot_ts ON claude_turn_usage (slot, created_at DESC);
    `,
  },
];

export async function migrate(pool: Pool): Promise<void> {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  for (const m of MIGRATIONS) {
    const { rowCount } = await pool.query('SELECT 1 FROM schema_migrations WHERE id = $1', [m.id]);
    if (rowCount) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(m.sql);
      await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
}
