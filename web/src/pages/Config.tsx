import { useEffect, useState } from 'react';
import { api, type User } from '../api';
import DeployCard from './DeployCard';
import DbBackupCard from './DbBackupCard';
import ConfigClaude from './ConfigClaude';
import { confirmar } from '../dialogo';

type Slot = 'a' | 'b' | 'c' | 'd';
type ContaClaude = { kind: 'oauth' | 'apikey'; token_set: boolean; token_hint: string | null; via: 'token' | 'login' | null; linux_user: string | null };
type Settings = {
  claude: { active_slot: Slot; accounts: Record<Slot, ContaClaude> };
  defaults: { permission_mode: string; model: string; task_budget_tokens: number | null; usd_budget_weekly: number | null };
  meta: { key: string; updated_at: string; updated_by: string | null }[];
};
type LoginSnap = { state: 'idle' | 'starting' | 'awaiting_code' | 'exchanging' | 'done' | 'error'; url: string | null; error: string | null; output_tail: string };
type TestResult = { ok: boolean; model: string; reply: string; ms: number; error: string | null; via: string };
type Pessoa = { id: number; name: string; email: string; role: 'owner' | 'member'; sessions_private_default: boolean };
type McpConnector = { url: string; token: string };

const SLOTS: Slot[] = ['a', 'b', 'c', 'd'];
const vazioPorSlot = <T,>(v: T): Record<Slot, T> => ({ a: v, b: v, c: v, d: v });

export default function Config({ user }: { user: User }) {
  const [s, setS] = useState<Settings | null>(null);
  const [token, setToken] = useState<Record<Slot, string>>(vazioPorSlot(''));
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<Record<Slot, TestResult | null>>(vazioPorSlot(null));
  const [mode, setMode] = useState('acceptEdits');
  const [model, setModel] = useState('');
  const [budget, setBudget] = useState<number | null>(null);
  const [usdBudget, setUsdBudget] = useState<number | null>(null);
  const [login, setLogin] = useState<Record<Slot, LoginSnap | null>>(vazioPorSlot(null));
  const [code, setCode] = useState<Record<Slot, string>>(vazioPorSlot(''));
  const [pessoas, setPessoas] = useState<Pessoa[] | null>(null);
  const [mcp, setMcp] = useState<McpConnector | null>(null);
  const [mcpMostrar, setMcpMostrar] = useState(false);

  async function load() {
    try {
      const r = await api<Settings>('/api/settings');
      setS(r); setMode(r.defaults.permission_mode); setModel(r.defaults.model); setBudget(r.defaults.task_budget_tokens); setUsdBudget(r.defaults.usd_budget_weekly);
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
    for (const slot of SLOTS) {
      try {
        const r = await api<LoginSnap>(`/api/settings/claude-login?slot=${slot}`);
        if (r.state === 'awaiting_code' || r.state === 'exchanging' || r.state === 'starting') setLogin(l => ({ ...l, [slot]: r }));
      } catch { /* sem fluxo */ }
    }
  }
  useEffect(() => { void load(); void loadLoginFlow(); void loadPessoas(); void loadMcp(); }, []);

  if (user.role !== 'owner') return <div><h1>Configurações</h1><p className="muted">Só o admin vê esta página.</p></div>;

  async function saveToken(slot: Slot) {
    setBusy(true); setMsg(''); setTest(t => ({ ...t, [slot]: null }));
    try {
      await api(`/api/settings/claude-token?slot=${slot}`, { method: 'PUT', body: JSON.stringify({ token: token[slot] }) });
      setToken(t => ({ ...t, [slot]: '' })); setMsg('Token salvo.'); await load();
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function removeToken(slot: Slot) {
    if (!(await confirmar(`Remover a conexão da conta ${slot.toUpperCase()}? Se ela for a ativa, as sessões param de funcionar até trocar ou reconectar.`, { perigo: true }))) return;
    setBusy(true);
    try { await api(`/api/settings/claude-token?slot=${slot}`, { method: 'DELETE' }); setMsg('Conta desconectada.'); await load(); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function runTest(slot: Slot) {
    setBusy(true); setTest(t => ({ ...t, [slot]: null })); setMsg('');
    try { setTest(t => ({ ...t, [slot]: null })); const r = await api<TestResult>(`/api/settings/claude-token/test?slot=${slot}`, { method: 'POST' }); setTest(t => ({ ...t, [slot]: r })); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  function abrirLink(url: string | null) { if (url) window.open(url, '_blank', 'noopener'); }
  async function startLogin(slot: Slot) {
    setBusy(true); setMsg(''); setTest(t => ({ ...t, [slot]: null })); setCode(c => ({ ...c, [slot]: '' }));
    try { const r = await api<LoginSnap>(`/api/settings/claude-login/start?slot=${slot}`, { method: 'POST' }); setLogin(l => ({ ...l, [slot]: r })); abrirLink(r.url); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function sendCode(slot: Slot) {
    setBusy(true); setMsg('');
    try {
      const r = await api<LoginSnap>(`/api/settings/claude-login/code?slot=${slot}`, { method: 'POST', body: JSON.stringify({ code: code[slot] }) });
      setLogin(l => ({ ...l, [slot]: r }));
      if (r.state === 'done') { setMsg('Conta conectada.'); setCode(c => ({ ...c, [slot]: '' })); await load(); }
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function cancelLogin(slot: Slot) {
    try { const r = await api<LoginSnap>(`/api/settings/claude-login/cancel?slot=${slot}`, { method: 'POST' }); setLogin(l => ({ ...l, [slot]: r })); } catch { /* ignora */ }
  }
  async function trocarAtiva(slot: Slot) {
    setBusy(true); setMsg('');
    try { await api('/api/settings/claude-active', { method: 'PUT', body: JSON.stringify({ slot }) }); setMsg(`Conta ${slot.toUpperCase()} agora alimenta o Orion.`); await load(); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }
  async function saveDefaults() {
    setBusy(true); setMsg('');
    try { await api('/api/settings/defaults', { method: 'PUT', body: JSON.stringify({ permission_mode: mode, model, task_budget_tokens: budget, usd_budget_weekly: usdBudget }) }); setMsg('Padrões salvos.'); await load(); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }

  return (
    <div className="cfg">
      <h1>Configurações</h1>
      {msg && <div className="erro">{msg}</div>}

      <section className="cfg-box">
        <h2>Contas Claude</h2>
        <p>Até 4 contas conectadas (A/B por login, C/D por chave de API); só a <b>ativa</b> alimenta as sessões de todo mundo e os agentes do próprio Orion. O login e as chaves ficam no servidor, na Central, e nunca no navegador.</p>
        {SLOTS.map(slot => {
          const conta = s?.claude.accounts[slot];
          const ativa = s?.claude.active_slot === slot;
          const lg = login[slot];
          const tst = test[slot];
          const oauth = conta ? conta.kind === 'oauth' : slot === 'a' || slot === 'b';
          return (
            <div key={slot} className="cfg-conta-claude">
              <div className="cfg-conta-claude-head">
                <h3>Conta {slot.toUpperCase()}<span className="muted small">{oauth ? 'login' : 'chave de API'}</span>{ativa && <span className="cfg-badge-ativa">ativa</span>}</h3>
                {conta?.token_set && !ativa && <button onClick={() => void trocarAtiva(slot)} disabled={busy}>Usar esta conta</button>}
              </div>
              <table><tbody>
                <tr><th>situação</th><td>{conta ? (
                  conta.via === 'login' ? 'conectada via login (percentual real de uso disponível)'
                  : conta.token_set ? <>{oauth ? 'token configurado' : 'chave configurada'} <span className="mono">{conta.token_hint}</span></>
                  : 'não conectada'
                ) : '…'}</td></tr>
                {oauth && <tr><th>processo</th><td>usuário linux <span className="mono">{conta?.linux_user ?? '?'}</span> na c3</td></tr>}
              </tbody></table>

              {oauth ? (
                <>
                  {(!lg || lg.state === 'idle' || lg.state === 'error' || lg.state === 'done') ? (
                    <div className="cfg-actions">
                      <button className="btn-primary" onClick={() => void startLogin(slot)} disabled={busy}>{conta?.token_set ? 'Reconectar' : `Conectar conta ${slot.toUpperCase()}`}</button>
                      {conta?.token_set && <button onClick={() => void runTest(slot)} disabled={busy}>Testar conexão</button>}
                      {conta?.token_set && <button onClick={() => void removeToken(slot)} disabled={busy}>Desconectar</button>}
                    </div>
                  ) : (
                    <div className="cfg-code-row">
                      <input value={code[slot]} onChange={e => setCode(c => ({ ...c, [slot]: e.target.value }))} placeholder="cole aqui o código da página (Copiar código)" autoFocus autoComplete="one-time-code" name={`claude-auth-code-${slot}`} spellCheck={false}
                        onKeyDown={e => { if (e.key === 'Enter' && code[slot].trim()) void sendCode(slot); }} />
                      <button className="btn-primary" onClick={() => void sendCode(slot)} disabled={busy || !code[slot].trim() || lg.state !== 'awaiting_code'}>{lg.state === 'exchanging' ? 'Validando…' : 'Conectar'}</button>
                      <button onClick={() => abrirLink(lg.url)} disabled={!lg.url} title="Reabrir a página de autorização">reabrir link</button>
                      <button onClick={() => void cancelLogin(slot)} disabled={busy}>cancelar</button>
                    </div>
                  )}
                  {lg && lg.state === 'error' && <div className="cfg-test is-bad">Não deu: <span className="mono">{lg.error}</span></div>}
                  {lg && lg.state === 'done' && <div className="cfg-test">Conectada.</div>}
                </>
              ) : (
                <>
                  <label>chave de API (<span className="mono">sk-ant-…</span>)
                    <input type="password" value={token[slot]} onChange={e => setToken(t => ({ ...t, [slot]: e.target.value }))} placeholder="sk-ant-…" autoComplete="off" />
                  </label>
                  <div className="cfg-actions">
                    <button className="btn-primary" onClick={() => void saveToken(slot)} disabled={busy || !token[slot].trim()}>Salvar chave</button>
                    {conta?.token_set && <button onClick={() => void runTest(slot)} disabled={busy}>Testar conexão</button>}
                    {conta?.token_set && <button onClick={() => void removeToken(slot)} disabled={busy}>Desconectar</button>}
                  </div>
                </>
              )}

              {tst && (
                <div className={`cfg-test ${tst.ok ? '' : 'is-bad'}`}>
                  {tst.ok
                    ? <>Funcionou. Modelo <span className="mono">{tst.model}</span>, resposta "{tst.reply}", {tst.ms} ms.</>
                    : <>Falhou: <span className="mono">{tst.error}</span></>}
                </div>
              )}

              {oauth && (
                <details className="cfg-details">
                  <summary>Ou colar um token gerado no terminal</summary>
                  <p className="muted small">No Mac: <span className="mono">claude setup-token</span>. Cole o resultado aqui.</p>
                  <label>token
                    <input type="password" value={token[slot]} onChange={e => setToken(t => ({ ...t, [slot]: e.target.value }))} placeholder="sk-ant-…" autoComplete="off" />
                  </label>
                  <div className="cfg-actions"><button onClick={() => void saveToken(slot)} disabled={busy || !token[slot].trim()}>Salvar token</button></div>
                </details>
              )}
            </div>
          );
        })}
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
          <label>teto semanal em USD (contas C/D, chave de API — vazio = sem teto)
            <input type="number" min={1} step={10} value={usdBudget ?? ''} placeholder="sem teto" onChange={e => setUsdBudget(e.target.value ? Number(e.target.value) : null)} />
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
