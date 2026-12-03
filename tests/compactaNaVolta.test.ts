import { describe, it, expect } from 'vitest';
import { contextoFinal, deveCompactar, pausaDoCache, PAUSA_S, PAUSA_1H_S, COMPACTAR_PROMPT } from '../server/claude/compactaNaVolta';
import { Runner, type Store } from '../server/claude/runner';
import { fakeQuente } from './helpers/sdkFalso';

describe('compactar ao voltar de pausa', () => {
  it('contexto = última chamada do turno; sem iterations, média por passo', () => {
    expect(contextoFinal({ iterations: [{ cache_read_input_tokens: 10 }, { input_tokens: 2, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 500 }] }, 9)).toBe(300_502);
    expect(contextoFinal({ input_tokens: 4, cache_read_input_tokens: 800_000, cache_creation_input_tokens: 196 }, 4)).toBe(200_050);
  });
  const base = { ctx: 400_000, paradoS: PAUSA_S, texto: '[Danilo] segue', limite: 250_000 };
  it('só compacta na volta: contexto grande E pausa >= 5 min', () => {
    expect(deveCompactar(base)).toBe(true);
    expect(deveCompactar({ ...base, ctx: 249_999 })).toBe(false);
    expect(deveCompactar({ ...base, paradoS: PAUSA_S - 1 })).toBe(false);
    expect(deveCompactar({ ...base, limite: 0 })).toBe(false);
  });
  it('a pausa segue o prazo do cache do turno: 5 min na API, 1 h na Max', () => {
    expect(pausaDoCache({ cache_creation: { ephemeral_1h_input_tokens: 0 } })).toBe(PAUSA_S);
    expect(pausaDoCache({ cache_creation: { ephemeral_1h_input_tokens: 900 } })).toBe(PAUSA_1H_S);
    expect(pausaDoCache(null)).toBe(PAUSA_S);
    // Max: 20 min de pausa NÃO compacta (cache de 1 h ainda quente); 56 min compacta
    expect(deveCompactar({ ...base, paradoS: 1200, pausaS: PAUSA_1H_S })).toBe(false);
    expect(deveCompactar({ ...base, paradoS: 3360, pausaS: PAUSA_1H_S })).toBe(true);
  });
  it('não compacta por comando de barra nem por aviso automático do Orion', () => {
    expect(deveCompactar({ ...base, texto: '[Danilo] /clear' })).toBe(false);
    expect(deveCompactar({ ...base, texto: '/compact' })).toBe(false);
    expect(deveCompactar({ ...base, texto: '[Orion] continue de onde parou' })).toBe(false);
  });
  it('runner: roda /compact primeiro (sem eco), depois a mensagem da pessoa, no mesmo processo', async () => {
    const events: { type: string; payload: any }[] = [];
    const sessions = new Map<string, any>();
    const store: Store = { async appendEvent(_s, type, payload) { events.push({ type, payload }); }, async updateSession(s, p) { sessions.set(s, { ...(sessions.get(s) ?? {}), ...p }); }, async createApproval() {}, async decideApproval() {} };
    const q = fakeQuente();
    const r = new Runner({ queryFn: q.fn, store, quenteMs: 60_000 });
    r.startTurn({ cwd: '/tmp/x', permissionMode: 'acceptEdits', systemAppend: 'h', sessionId: 'c1', prompt: '[D] depois da pausa', isNew: false, compactarAntes: true });
    const t0 = Date.now();
    while (events.filter(e => e.type === 'result').length < 2) { if (Date.now() - t0 > 2000) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); }
    expect(q.calls.length).toBe(1);
    expect(q.calls[0].prompts).toEqual([COMPACTAR_PROMPT, '[D] depois da pausa']);
    expect(events.filter(e => e.type === 'user_prompt').map(e => e.payload.prompt)).toEqual(['[D] depois da pausa']);
    expect(events.some(e => e.type === 'system' && /compactando/.test(e.payload.text))).toBe(true);
    await r.stop('c1');
  });
});
