import { describe, it, expect } from 'vitest';
import { Runner, type Store } from '../server/claude/runner';
import { fakeQuente } from './helpers/sdkFalso';

const mem = () => { const ev: any[] = []; const store: Store = { async appendEvent(_s, t, p) { ev.push({ t, p }); }, async updateSession() {}, async createApproval() {}, async decideApproval() {} }; return { ev, store }; };
const until = async (f: () => boolean) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > 2000) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };
const base = { cwd: '/tmp/x', permissionMode: 'acceptEdits' as const, systemAppend: 'h' };

describe('sugestão de próxima mensagem pausa em sessão grande', () => {
  it('pausa quando o contexto do último turno passa do limite e volta quando encolhe', async () => {
    const m = mem(); const q = fakeQuente(); const chamadas: boolean[] = [];
    const orig = q.fn;
    const fn: any = (a: any) => { const r: any = orig(a); r.setPromptSuggestionsPaused = async (p: boolean) => { chamadas.push(p); }; return r; };
    const r = new Runner({ queryFn: fn, store: m.store, quenteMs: 60_000 });
    r.startTurn({ ...base, sessionId: 's1', prompt: 'um', isNew: true });
    await until(() => m.ev.filter(e => e.t === 'result').length === 1);
    expect(chamadas).toEqual([]); // contexto pequeno: nada a pausar
    expect(typeof (r as any).ajustarSugestao).toBe('function');
    (r as any).get('s1').ultCtx = 400_000;
    r.startTurn({ ...base, sessionId: 's1', prompt: 'dois', isNew: false });
    await until(() => m.ev.filter(e => e.t === 'result').length === 2);
    expect(chamadas).toEqual([true]);
    (r as any).get('s1').ultCtx = 20_000;
    r.startTurn({ ...base, sessionId: 's1', prompt: 'tres', isNew: false });
    await until(() => m.ev.filter(e => e.t === 'result').length === 3);
    expect(chamadas).toEqual([true, false]);
    await r.stop('s1');
  });
});
