import { describe, it, expect, vi, afterEach } from 'vitest';
import { api } from '../web/src/api';

const cortado = () => new Response('{"a":', { status: 200 });
afterEach(() => vi.unstubAllGlobals());

describe('resposta cortada no meio', () => {
  it('leitura repete uma vez e segue', async () => {
    const f = vi.fn().mockResolvedValueOnce(cortado()).mockResolvedValueOnce(new Response('{"a":1}'));
    vi.stubGlobal('fetch', f);
    await expect(api('/x')).resolves.toEqual({ a: 1 });
    expect(f).toHaveBeenCalledTimes(2);
  });
  it('envio não repete', async () => {
    const f = vi.fn().mockResolvedValue(cortado());
    vi.stubGlobal('fetch', f);
    await expect(api('/x', { method: 'POST' })).rejects.toThrow('Resposta incompleta');
    expect(f).toHaveBeenCalledTimes(1);
  });
});
