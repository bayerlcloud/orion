import { describe, it, expect } from 'vitest';
import { precoPorModelo, custoUsd, custoTotalUsd } from '../server/claude/pricing';

describe('precoPorModelo', () => {
  it('reconhece o id exato', () => expect(precoPorModelo('claude-sonnet-5')).toEqual({ inputPorMi: 2, outputPorMi: 10 }));
  it('reconhece com sufixo de data', () => expect(precoPorModelo('claude-haiku-4-5-20251001')).toEqual({ inputPorMi: 1, outputPorMi: 5 }));
  it('opus-5-5 não cai no prefixo de opus-5', () => expect(precoPorModelo('claude-opus-5-5')).toEqual({ inputPorMi: 4, outputPorMi: 20 }));
  it('opus-5 simples continua certo', () => expect(precoPorModelo('claude-opus-5')).toEqual({ inputPorMi: 5, outputPorMi: 25 }));
  it('fable-5-1 não cai no prefixo de fable-5', () => expect(precoPorModelo('claude-fable-5-1')).toEqual({ inputPorMi: 10, outputPorMi: 50 }));
  it('modelo desconhecido: null', () => expect(precoPorModelo('gpt-5')).toBeNull());
  it('null: null', () => expect(precoPorModelo(null)).toBeNull());
});

describe('custoUsd', () => {
  it('calcula input e output separados', () => {
    // sonnet-5: $2/$10 por milhão. 500k input + 100k output.
    expect(custoUsd('claude-sonnet-5', 500_000, 100_000)).toBeCloseTo(2 * 0.5 + 10 * 0.1, 6);
  });
  it('modelo desconhecido: null', () => expect(custoUsd('gpt-5', 1000, 1000)).toBeNull());
  it('zero tokens: zero', () => expect(custoUsd('claude-opus-5', 0, 0)).toBe(0));
});

describe('custoTotalUsd', () => {
  it('soma várias linhas, ignora modelo desconhecido', () => {
    const total = custoTotalUsd([
      { model: 'claude-sonnet-5', inputTokens: 1_000_000, outputTokens: 0 }, // $2
      { model: 'claude-haiku-4-5-20251001', inputTokens: 0, outputTokens: 1_000_000 }, // $5
      { model: 'gpt-5', inputTokens: 1_000_000, outputTokens: 1_000_000 }, // ignorado
      { model: null, inputTokens: 500, outputTokens: 500 }, // ignorado
    ]);
    expect(total).toBeCloseTo(7, 6);
  });
  it('lista vazia: zero', () => expect(custoTotalUsd([])).toBe(0));
});
