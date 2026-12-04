import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { criarEnvio, type Envio } from '../web/src/claude/envioDecisao';

describe('envio da resposta de permissão', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('avisa a demora, ignora clique repetido e limpa quando confirma', async () => {
    const vistos: Envio[] = [];
    const enviar = criarEnvio((e) => vistos.push(e), 5000);
    let soltar!: (ok: boolean) => void;
    const chamada = vi.fn(() => new Promise<boolean>((r) => { soltar = r; }));
    const primeira = enviar(chamada);
    await enviar(chamada);
    await vi.advanceTimersByTimeAsync(5000);
    soltar(true);
    await primeira;
    expect(chamada).toHaveBeenCalledTimes(1);
    expect(vistos).toEqual(['enviando', 'demorando', null]);
  });

  it('falha libera nova tentativa', async () => {
    const vistos: Envio[] = [];
    const enviar = criarEnvio((e) => vistos.push(e));
    await enviar(async () => false);
    await enviar(async () => { throw new Error('rede'); });
    await enviar(async () => true);
    expect(vistos).toEqual(['enviando', 'falhou', 'enviando', 'falhou', 'enviando', null]);
  });
});
