/**
 * Preço oficial por milhão de tokens dos modelos Claude atuais (tabela pública da Anthropic, não
 * precisa de Admin API key nem de nenhuma chamada externa — é isto que dá pra calcular sozinho a
 * partir dos tokens que o Orion já registra em claude_sessions.input_tokens/output_tokens). Usado só
 * quando a conta ativa é de chave de API (C/D, sem percentual real — ver claude/realUsage.ts).
 *
 * Prefixo, não igualdade: o id real em `claude_sessions.model` às vezes carrega sufixo de data (ex.
 * `claude-haiku-4-5-20251001`, usado nos turnos internos do próprio Orion). Ordem importa — prefixos
 * que são substring de outro (ex. "claude-opus-5" de "claude-opus-5-5") ficam depois do mais específico.
 */
const TABELA_PRECOS: { prefixo: string; inputPorMi: number; outputPorMi: number }[] = [
  { prefixo: 'claude-opus-5-5', inputPorMi: 4, outputPorMi: 20 },
  { prefixo: 'claude-mythos-5-1', inputPorMi: 10, outputPorMi: 50 },
  { prefixo: 'claude-fable-5-1', inputPorMi: 10, outputPorMi: 50 },
  { prefixo: 'claude-fable-5', inputPorMi: 10, outputPorMi: 50 },
  { prefixo: 'claude-opus-5', inputPorMi: 5, outputPorMi: 25 },
  { prefixo: 'claude-opus-4-8', inputPorMi: 5, outputPorMi: 25 },
  { prefixo: 'claude-opus-4-7', inputPorMi: 5, outputPorMi: 25 },
  { prefixo: 'claude-opus-4-6', inputPorMi: 5, outputPorMi: 25 },
  { prefixo: 'claude-sonnet-4-6', inputPorMi: 3, outputPorMi: 15 },
  { prefixo: 'claude-sonnet-5', inputPorMi: 2, outputPorMi: 10 },
  { prefixo: 'claude-haiku-4-5', inputPorMi: 1, outputPorMi: 5 },
];

/** Preço do modelo (id real, pode ter sufixo de data) — null se não reconhecido, nunca chuta. */
export function precoPorModelo(model: string | null): { inputPorMi: number; outputPorMi: number } | null {
  if (!model) return null;
  const m = TABELA_PRECOS.find(p => model.startsWith(p.prefixo));
  return m ? { inputPorMi: m.inputPorMi, outputPorMi: m.outputPorMi } : null;
}

/** Custo em USD de um lote de tokens desse modelo; null se o modelo não é reconhecido. */
export function custoUsd(model: string | null, inputTokens: number, outputTokens: number): number | null {
  const preco = precoPorModelo(model);
  if (!preco) return null;
  return (inputTokens / 1_000_000) * preco.inputPorMi + (outputTokens / 1_000_000) * preco.outputPorMi;
}

/** Soma o custo de várias linhas (ex.: uma por modelo, de uma janela de tempo). Modelo não
 * reconhecido entra como 0 (silenciosamente excluído) — melhor subestimar que inventar um preço. */
export function custoTotalUsd(rows: { model: string | null; inputTokens: number; outputTokens: number }[]): number {
  return rows.reduce((total, r) => total + (custoUsd(r.model, r.inputTokens, r.outputTokens) ?? 0), 0);
}
