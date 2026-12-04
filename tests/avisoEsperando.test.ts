import { describe, it, expect } from 'vitest';
import { novasEsperando } from '../web/src/claude/notify';
import { avaliarSinais, tcpMbDe } from '../server/dash/c3Alerta';

describe('aviso de sessão esperando', () => {
  const s = (id: string, status: string, user_id = 1) => ({ id, status, user_id });
  it('avisa uma vez, só as minhas e fora da tela, e de novo se voltar a esperar', () => {
    const vistas = new Set<string>();
    const lista = [s('a', 'waiting'), s('b', 'waiting', 2), s('c', 'waiting'), s('d', 'running')];
    expect(novasEsperando(lista, 1, 'c', vistas).map(x => x.id)).toEqual(['a']);
    expect(novasEsperando(lista, 1, 'c', vistas)).toEqual([]);
    novasEsperando([s('a', 'running')], 1, null, vistas);
    expect(novasEsperando([s('a', 'waiting')], 1, null, vistas).map(x => x.id)).toEqual(['a']);
  });
});

describe('alerta de memória de rede', () => {
  const nada = { rssGb: null, swapPct: null, sessaoMb: null, compactacoes: null, turnosCortados: null, quedas: null };
  it('lê o sockstat e só alerta acima do limite', () => {
    expect(tcpMbDe('sockets: used 9\nTCP: inuse 223 orphan 0 tw 26 alloc 319 mem 260\n')).toBeCloseTo(1.02, 1);
    expect(avaliarSinais({ ...nada, tcpMb: 1 })).toEqual([]);
    expect(avaliarSinais({ ...nada, tcpMb: 646 }).map(a => a.chave)).toEqual(['tcp']);
  });
});
