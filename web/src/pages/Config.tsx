import { useEffect, useState } from 'react';
import { api, type User } from '../api';
import DeployCard from './DeployCard';
import DbBackupCard from './DbBackupCard';
import ConfigClaude from './ConfigClaude';
import { confirmar } from '../dialogo';

type Settings = {
  claude: { token_set: boolean; token_hint: string | null; via: 'token' | 'login' | null; linux_user: string | null };
  defaults: { permission_mode: string; model: string; task_budget_tokens: number | null };
  meta: { key: string; updated_at: string; updated_by: string | null }[];
};
type LoginSnap = { state: 'idle' | 'starting' | 'awaiting_code' | 'exchanging' | 'done' | 'error'; url: string | null; error: string | null; output_tail: string };
type TestResult = { ok: boolean; model: string; reply: string; ms: number; error: string | null; via: string };
type Pessoa = { id: number; name: string; email: string; role: 'owner' | 'member'; sessions_private_default: boolean };
type McpConnector = { url: string; token: string };

export default function Config({ user }: { user: User }) {
  const [s, setS] = useState<Settings | null>(null);
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [mode, setMode] = useState('acceptEdits');
  const [model, setModel] = useState('');
  const [budget, setBudget] = useState<number | null>(null);
  const [login, setLogin] = useState<LoginSnap | null>(null);
  const [code, setCode] = useState('');
  const [pessoas, setPessoas] = useState<Pessoa[] | null>(null);
  const [mcp, setMcp] = useState<McpConnector | null>(null);
  const [mcpMostrar, setMcpMostrar] = useState(false);

  async function load() {
    try {
      const r = await api<Settings>('/api/settings');
      setS(r); setMode(r.defaults.permission_mode); setModel(r.defaults.model); setBudget(r.defaults.task_budget_tokens);
    } catch (e: any) { setMsg(e.message); }
  }
  async function loadPessoas() {
    try { const r = await api<{ users: Pessoa[] }>('/api/users'); setPessoas(r.users); } catch { /* ignora */ }
  }
  async function loadMcp() {
    try { setMcp(await api<McpConnector>('/api/settings/mcp-connector')); } catch { /* ignora */ }
  }
  async function regenerarMcp() {
    if (!(await confirmar('Gerar um token novo? Quem já tiver o conector adicionado em outro lugar para de funcionar até colar o novo.', { perigo: true }))) return;
    setBusy(true);
    try { setMcp(await api<McpConnector>('/api/settings/mcp-connector/regenerate', { method: 'POST' })); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function togglePrivacidade(id: number, v: boolean) {
    setPessoas(ps => ps ? ps.map(p => p.id === id ? { ...p, sessions_private_default: v } : p) : ps);
    try { await api(`/api/users/${id}/sessions-private-default`, { method: 'PUT', body: JSON.stringify({ sessions_private_default: v }) }); }
    catch (e: any) { setMsg(e.message); await loadPessoas(); }
  }
  async function loadLoginFlow() {
    try {
      const r = await api<LoginSnap>('/api/settings/claude-login');
      if (r.state === 'awaiting_code' || r.state === 'exchanging' || r.state === 'starting') { setLogin(r); }
    } catch { /* sem fluxo */ }
  }
  useEffect(() => { void load(); void loadLoginFlow(); void loadPessoas(); void loadMcp(); }, []);

  if (user.role !== 'owner') return <div><h1>Configurações</h1><p className="muted">Só o admin vê esta página.</p></div>;

  async function saveToken() {
    setBusy(true); setMsg(''); setTest(null);
    try { await api('/api/settings/claude-token', { method: 'PUT', body: JSON.stringify({ token }) }); setToken(''); setMsg('Token salvo. Ele vale para todas as sessões e para os agentes do Orion.'); await load(); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function removeToken() {
    if (!(await confirmar('Remover o token? As sessões param de funcionar até colocar outro.', { perigo: true }))) return;
    setBusy(true); try { await api('/api/settings/claude-token', { method: 'DELETE' }); setMsg('Token removido.'); await load(); } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function runTest() {
    setBusy(true); setTest(null); setMsg('');
    try { setTest(await api<TestResult>('/api/settings/claude-token/test', { method: 'POST' })); } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  function abrirLink(url: string | null) { if (url) window.open(url, '_blank', 'noopener'); }
  async function startLogin() {
    setBusy(true); setMsg(''); setTest(null); setCode('');
    try { const r = await api<LoginSnap>('/api/settings/claude-login/start', { method: 'POST' }); setLogin(r); abrirLink(r.url); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function sendCode() {
    setBusy(true); setMsg('');
    try {
      const r = await api<LoginSnap>('/api/settings/claude-login/code', { method: 'POST', body: JSON.stringify({ code }) });
      setLogin(r);
      if (r.state === 'done') { setMsg('Conta conectada.'); setCode(''); await load(); }
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function cancelLogin() { try { setLogin(await api<LoginSnap>('/api/settings/claude-login/cancel', { method: 'POST' })); } catch { /* ignora */ } }
  async function saveDefaults() {
    setBusy(true); setMsg('');
    try { await api('/api/settings/defaults', { method: 'PUT', body: JSON.stringify({ permission_mode: mode, model, task_budget_tokens: budget }) }); setMsg('Padrões salvos.'); await load(); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }

  return (
    <div className="cfg">
      <h1>Configurações</h1>
      {msg && <div className="erro">{msg}</div>}

      <section className="cfg-box">
        <h2>Conta Claude (Max 20x)</h2>
        <p>Uma conta alimenta tudo: as sessões de todo mundo e os agentes do próprio Orion. O login fica no servidor, na Central, e nunca no navegador.</p>
        <table><tbody>
          <tr><th>situação</th><td>{s ? (
            s.claude.via === 'login' ? 'conectado via login (percentual real de uso disponível)'
            : s.claude.token_set ? <>token configurado <span className="mono">{s.claude.token_hint}</span></>
            : 'sem token'
          ) : '…'}</td></tr>
          <tr><th>processo</th><td>usuário linux <span className="mono">{s?.claude.linux_user ?? '?'}</span> na c3</td></tr>
        </tbody></table>
        {(!login || login.state === 'idle' || login.state === 'error' || login.state === 'done') ? (
          <div className="cfg-actions">
            <button className="btn-primary" onClick={startLogin} disabled={busy}>{s?.claude.token_set ? 'Reconectar' : 'Conectar conta Claude'}</button>
            {s?.claude.token_set && <button onClick={runTest} disabled={busy}>Testar conexão</button>}
            {s?.claude.token_set && <button onClick={removeToken} disabled={busy}>Desconectar</button>}
          </div>
        ) : (
          <div className="cfg-code-row">
            <input value={code} onChange={e => setCode(e.target.value)} placeholder="cole aqui o código da página (Copiar código)" autoFocus autoComplete="one-time-code" name="claude-auth-code" spellCheck={false}
              onKeyDown={e => { if (e.key === 'Enter' && code.trim()) void sendCode(); }} />
            <button className="btn-primary" onClick={sendCode} disabled={busy || !code.trim() || login.state !== 'awaiting_code'}>{login.state === 'exchanging' ? 'Validando…' : 'Conectar'}</button>
            <button onClick={() => abrirLink(login.url)} disabled={!login.url} title="Reabrir a página de autorização">reabrir link</button>
            <button onClick={cancelLogin} disabled={busy}>cancelar</button>
          </div>
        )}
        {login && login.state === 'error' && <div className="cfg-test is-bad">Não deu: <span className="mono">{login.error}</span></div>}
        {login && login.state === 'done' && <div className="cfg-test">Conectado.</div>}
        {test && (
          <div className={`cfg-test ${test.ok ? '' : 'is-bad'}`}>
            {test.ok
              ? <>Funcionou. Modelo <span className="mono">{test.model}</span>, resposta "{test.reply}", {test.ms} ms.</>
              : <>Falhou: <span className="mono">{test.error}</span></>}
          </div>
        )}

        <details className="cfg-details">
          <summary>Ou colar um token gerado no terminal</summary>
          <p className="muted small">No Mac: <span className="mono">claude setup-token</span>. Cole o resultado aqui.</p>
          <label>token
            <input type="password" value={token} onChange={e => setToken(e.target.value)} placeholder="sk-ant-…" autoComplete="off" />
          </label>
          <div className="cfg-actions"><button onClick={saveToken} disabled={busy || !token.trim()}>Salvar token</button></div>
        </details>
      </section>

      <DeployCard />
      <DbBackupCard />

      <section className="cfg-box">
        <h2>Padrões das sessões</h2>
        <div className="cfg-grid">
          <label>modo de permissão
            <select value={mode} onChange={e => setMode(e.target.value)}>
              <option value="acceptEdits">Edição automática (edita arquivos sem perguntar; comandos perguntam)</option>
              <option value="default">Manual (pergunta tudo)</option>
              <option value="plan">Plan (só lê e planeja)</option>
              <option value="auto">Auto (classificador aprova; exige conta com auto)</option>
            </select>
          </label>
          <label>modelo (vazio = padrão da conta)
            <input value={model} onChange={e => setModel(e.target.value)} placeholder="ex.: claude-fable-5-1" />
          </label>
          <label>orçamento de tokens por mensagem (vazio = sem limite)
            <input type="number" min={1000} step={10000} value={budget ?? ''} placeholder="sem limite" onChange={e => setBudget(e.target.value ? Number(e.target.value) : null)} />
          </label>
        </div>
        <div className="cfg-actions"><button className="btn-primary" onClick={saveDefaults} disabled={busy}>Salvar padrões</button></div>
        <p className="muted small">O modo que pula permissões está bloqueado na c3 por configuração gerenciada e não aparece aqui de propósito.</p>
      </section>

      {pessoas && pessoas.some(p => p.role !== 'owner') && (
        <section className="cfg-box">
          <h2>Privacidade das sessões</h2>
          <p>Ligado: as sessões novas dessa pessoa nascem privadas (só ela e você veem). Ela ainda pode abrir o olhinho em cada sessão pra deixar pública, e você sempre vê tudo.</p>
          <table><tbody>
            {pessoas.filter(p => p.role !== 'owner').map(p => (
              <tr key={p.id}><th>{p.name}</th><td>
                <label className="cfg-check">
                  <input type="checkbox" checked={p.sessions_private_default} onChange={e => void togglePrivacidade(p.id, e.target.checked)} />
                  sessões privadas por padrão
                </label>
              </td></tr>
            ))}
          </tbody></table>
        </section>
      )}

      <section className="cfg-box">
        <h2>Conector MCP e API</h2>
        <p>Deixa o Orion chamável de fora, como conector MCP (adicionar personalizado). Só leitura: busca de memória e histórico do painel.</p>
        {mcp && (
          <table><tbody>
            <tr><th>URL</th><td className="mono">{mcp.url}</td></tr>
            <tr><th>Token</th><td className="mono">{mcpMostrar ? mcp.token : '•'.repeat(16)}</td></tr>
          </tbody></table>
        )}
        <div className="cfg-actions">
          <button onClick={() => setMcpMostrar(v => !v)} disabled={!mcp}>{mcpMostrar ? 'esconder token' : 'mostrar token'}</button>
          <button onClick={regenerarMcp} disabled={busy || !mcp}>gerar token novo</button>
        </div>
      </section>

      {s && s.meta.length > 0 && (
        <section className="cfg-box">
          <h2>Histórico</h2>
          <table><thead><tr><th>chave</th><th>alterado por</th><th>quando</th></tr></thead>
            <tbody>{s.meta.map(m => <tr key={m.key}><td className="mono">{m.key}</td><td>{m.updated_by ?? '—'}</td><td>{new Date(m.updated_at).toLocaleString('pt-BR')}</td></tr>)}</tbody></table>
        </section>
      )}
      <ConfigClaude />
    </div>
  );
}
