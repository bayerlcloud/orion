import { describe, it, expect, vi } from 'vitest';
import { sessoesEmTurno, trocarContaAoVivo, TROCA_CONTA_PROMPT } from '../server/claude/trocaConta';
import type { Motor } from '../server/claude/motor';

function motorFake(vivas: { id: string; status: 'running' | 'waiting' | 'idle' | 'error' }[]): Motor & { paradas: string[]; turnos: any[] } {
  const paradas: string[] = [];
  const turnos: any[] = [];
  return {
    paradas, turnos,
    iniciarTurno: async (p) => { turnos.push(p); return { queued: true }; },
    parar: async (id) => { paradas.push(id); },
    decidir: async () => true,
    aoVivo: async () => true,
    status: (id) => vivas.find(v => v.id === id)?.status ?? 'idle',
    pendentes: () => [],
    comandos: async () => [],
    assinar: () => () => {},
    assinarTudo: () => () => {},
    vivas: () => vivas.map(v => ({ id: v.id, status: v.status, pending: [] })),
    online: () => true,
  };
}

function poolFake(rows: any[]) {
  return { query: vi.fn().mockResolvedValue({ rows, rowCount: rows.length }) } as any;
}

describe('sessoesEmTurno', () => {
  it('só pega running/waiting, ignora idle/error', () => {
    const motor = motorFake([{ id: 'a', status: 'running' }, { id: 'b', status: 'idle' }, { id: 'c', status: 'waiting' }, { id: 'd', status: 'error' }]);
    expect(sessoesEmTurno(motor)).toEqual(['a', 'c']);
  });
});

describe('trocarContaAoVivo', () => {
  it('sem sessão viva: só aplica a troca, não mexe no banco nem reabre nada', async () => {
    const motor = motorFake([]);
    const pool = poolFake([]);
    const aplicarTroca = vi.fn().mockResolvedValue(undefined);
    const out = await trocarContaAoVivo(pool, motor, aplicarTroca, () => {});
    expect(out).toEqual([]);
    expect(aplicarTroca).toHaveBeenCalledOnce();
    expect(pool.query).not.toHaveBeenCalled();
    expect(motor.turnos).toEqual([]);
  });

  it('pára cada sessão viva, só troca depois, e reabre cada uma com o aviso do Orion', async () => {
    const motor = motorFake([{ id: 's1', status: 'running' }, { id: 's2', status: 'waiting' }]);
    const pool = poolFake([
      { id: 's1', user_id: 10, permission_mode: 'acceptEdits', model: 'claude-sonnet-5', effort: null },
      { id: 's2', user_id: 20, permission_mode: 'auto', model: null, effort: 'ultracode' },
    ]);
    const ordem: string[] = [];
    const aplicarTroca = vi.fn().mockImplementation(async () => { ordem.push('troca'); });
    const pararOriginal = motor.parar;
    motor.parar = async (id) => { ordem.push(`parar:${id}`); await pararOriginal(id); };

    const out = await trocarContaAoVivo(pool, motor, aplicarTroca, () => {});

    expect(motor.paradas.sort()).toEqual(['s1', 's2']);
    expect(ordem.filter(o => o.startsWith('parar')).length).toBe(2);
    expect(ordem.indexOf('troca')).toBeGreaterThan(ordem.lastIndexOf('parar:s2') - 1);
    // a troca só acontece depois de parar as duas
    expect(ordem[ordem.length - 1]).toBe('troca');

    expect(motor.turnos).toHaveLength(2);
    for (const t of motor.turnos) expect(t.prompt).toBe(`[Orion] ${TROCA_CONTA_PROMPT}`);
    expect(motor.turnos.find((t: any) => t.sessionId === 's1')).toMatchObject({ userId: 10, mode: 'acceptEdits', model: 'claude-sonnet-5', effort: undefined, isNew: false });
    expect(motor.turnos.find((t: any) => t.sessionId === 's2')).toMatchObject({ userId: 20, mode: 'auto', model: undefined, effort: 'ultracode', isNew: false });
    expect(out.sort()).toEqual(['s1', 's2']);
  });

  it('modo de permissão inválido/ausente no banco cai pra acceptEdits', async () => {
    const motor = motorFake([{ id: 's1', status: 'running' }]);
    const pool = poolFake([{ id: 's1', user_id: 1, permission_mode: null, model: null, effort: null }]);
    await trocarContaAoVivo(pool, motor, async () => {}, () => {});
    expect(motor.turnos[0].mode).toBe('acceptEdits');
  });

  it('uma sessão falhando ao parar ou ao reabrir não impede as outras nem lança', async () => {
    const motor = motorFake([{ id: 'boa', status: 'running' }, { id: 'ruim', status: 'running' }]);
    const original = motor.iniciarTurno;
    motor.iniciarTurno = async (p) => { if (p.sessionId === 'ruim') throw new Error('deu ruim'); return original(p); };
    motor.parar = async (id) => { if (id === 'ruim') throw new Error('não parou'); };
    const pool = poolFake([
      { id: 'boa', user_id: 1, permission_mode: 'default', model: null, effort: null },
      { id: 'ruim', user_id: 2, permission_mode: 'default', model: null, effort: null },
    ]);
    const logs: string[] = [];
    const out = await trocarContaAoVivo(pool, motor, async () => {}, (m) => logs.push(m));
    expect(out.sort()).toEqual(['boa', 'ruim']); // a consulta ao banco devolve as duas; só o iniciarTurno de 'ruim' falhou
    expect(motor.turnos.map((t: any) => t.sessionId)).toEqual(['boa']);
    expect(logs.some(l => l.includes('parar ruim falhou'))).toBe(true);
    expect(logs.some(l => l.includes('retomar ruim falhou'))).toBe(true);
  });
});
