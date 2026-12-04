import { describe, it, expect } from 'vitest';
import { emFila, envDosTestes, rodarIsolado } from '../server/tasks/git';

describe('testes de projeto', () => {
  it('ambiente não leva segredos nem NODE_ENV do serviço', () => {
    const e = envDosTestes({ PATH: '/bin', HOME: '/h', DATABASE_URL: 'x', SESSION_SECRET: 'y', NODE_ENV: 'production' });
    expect(e.PATH).toBe('/bin');
    expect(Object.keys(e)).not.toEqual(expect.arrayContaining(['DATABASE_URL']));
    expect(e.SESSION_SECRET).toBeUndefined();
    expect(e.NODE_ENV).toBeUndefined();
  });

  it('uma por vez, e falha de uma não trava a fila', async () => {
    const ordem: string[] = [];
    const um = emFila(async () => { ordem.push('a+'); await new Promise(r => setTimeout(r, 30)); ordem.push('a-'); throw new Error('x'); });
    const dois = emFila(async () => { ordem.push('b'); return 2; });
    await expect(um).rejects.toThrow('x');
    expect(await dois).toBe(2);
    expect(ordem).toEqual(['a+', 'a-', 'b']);
  });

  it('filho órfão que segura a saída é morto quando o comando principal sai', async () => {
    const t0 = Date.now();
    const r = await rodarIsolado('sh', ['-c', 'sleep 30 & echo pronto'], '/tmp', 20_000);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('pronto');
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('estouro de tempo encerra e reprova', async () => {
    const r = await rodarIsolado('sh', ['-c', 'sleep 30'], '/tmp', 300);
    expect(r.code).toBe(1);
  });
});
