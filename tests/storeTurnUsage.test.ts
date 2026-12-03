import { describe, it, expect, vi } from 'vitest';
import { pgStore } from '../server/claude/store';

function poolFake() {
  const calls: { sql: string; vals: unknown[] }[] = [];
  return { calls, query: vi.fn(async (sql: string, vals: unknown[] = []) => { calls.push({ sql, vals }); return { rows: [], rowCount: 0 }; }) };
}

describe('pgStore.updateSession — claude_turn_usage (uso por conta Claude)', () => {
  it('com tokens e claudeSlot: grava o incremento normal E uma linha em claude_turn_usage', async () => {
    const pool = poolFake();
    const store = pgStore(pool as any);
    await store.updateSession('sess1', { tokens: { input: 100, output: 20 }, claudeSlot: 'c', turnModel: 'claude-sonnet-5' });
    const insert = pool.calls.find(c => c.sql.includes('claude_turn_usage'));
    expect(insert).toBeTruthy();
    expect(insert!.vals).toEqual(['sess1', 'c', 'claude-sonnet-5', 100, 20]);
  });

  it('sem claudeSlot: não grava em claude_turn_usage (ex.: conta de login antiga, sem o campo novo)', async () => {
    const pool = poolFake();
    const store = pgStore(pool as any);
    await store.updateSession('sess1', { tokens: { input: 100, output: 20 } });
    expect(pool.calls.some(c => c.sql.includes('claude_turn_usage'))).toBe(false);
  });

  it('tokens zerados: não grava linha vazia mesmo com claudeSlot', async () => {
    const pool = poolFake();
    const store = pgStore(pool as any);
    await store.updateSession('sess1', { tokens: { input: 0, output: 0 }, claudeSlot: 'c' });
    expect(pool.calls.some(c => c.sql.includes('claude_turn_usage'))).toBe(false);
  });

  it('sem tokens nenhum (só status): não grava em claude_turn_usage', async () => {
    const pool = poolFake();
    const store = pgStore(pool as any);
    await store.updateSession('sess1', { status: 'idle', claudeSlot: 'c' });
    expect(pool.calls.some(c => c.sql.includes('claude_turn_usage'))).toBe(false);
  });

  it('turnModel ausente: grava null (nunca inventa um modelo)', async () => {
    const pool = poolFake();
    const store = pgStore(pool as any);
    await store.updateSession('sess1', { tokens: { input: 5, output: 1 }, claudeSlot: 'd' });
    const insert = pool.calls.find(c => c.sql.includes('claude_turn_usage'));
    expect(insert!.vals).toEqual(['sess1', 'd', null, 5, 1]);
  });
});
