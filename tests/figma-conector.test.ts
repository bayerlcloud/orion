import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { accessTokenValido, figmaParaHeader, figmaTokenExpirado, maskFigmaToken, nomeConectorFigma, type FigmaAccount } from '../server/tools/figmaAccounts.js';
import { buildSystemAppend } from '../server/claude/header.js';

const bayerl: FigmaAccount = {
  id: 1, label: 'bayerl', email: 'bayerlstudio@gmail.com',
  access_token: 'figd_abcdef123456', refresh_token: 'figr_xyz', expires_at: new Date(Date.now() + 3600_000).toISOString(),
  notes: 'conta Bayerl, convidada nos arquivos dos clientes',
};

describe('contas Figma (OAuth; MCP in-process chamando a REST API)', () => {
  it('nome do MCP é figma-<slug do label>', () => {
    expect(nomeConectorFigma('bayerl')).toBe('figma-bayerl');
    expect(nomeConectorFigma('Bayerl Studio!')).toBe('figma-bayerl-studio');
    expect(nomeConectorFigma('')).toBe('figma-conta');
  });
  it('mascara o token mostrando só as pontas', () => {
    expect(maskFigmaToken('figd_abcdef123456')).toBe('figd_ab…3456');
  });
  it('token expirado considera margem de 60s; sem margem é só o instante', () => {
    const quaseExpirando = new Date(Date.now() + 30_000).toISOString();
    expect(figmaTokenExpirado(quaseExpirando)).toBe(true);
    expect(figmaTokenExpirado(new Date(Date.now() + 3600_000).toISOString())).toBe(false);
    expect(figmaTokenExpirado(new Date(Date.now() - 1000).toISOString())).toBe(true);
  });
  it('a explicação de cada conta entra no header da sessão', () => {
    const txt = buildSystemAppend({ projectName: 'p', projectPath: '/p', createdBy: 'Danilo', figma: figmaParaHeader([bayerl]) });
    expect(txt).toContain('- figma-bayerl (bayerlstudio@gmail.com): conta Bayerl, convidada nos arquivos dos clientes');
    expect(buildSystemAppend({ projectName: 'p', projectPath: '/p', createdBy: 'Danilo', figma: [] })).not.toContain('Contas Figma');
  });
  it('token ainda válido: devolve direto, sem precisar de client_id/secret', async () => {
    const pool = {} as Pool; // não deve ser tocado nesse caminho
    expect(await accessTokenValido(pool, bayerl, null, null)).toBe('figd_abcdef123456');
  });
  it('token expirado sem client_id/secret configurados: não dá pra renovar', async () => {
    const expirada = { ...bayerl, expires_at: new Date(Date.now() - 1000).toISOString() };
    const pool = {} as Pool;
    expect(await accessTokenValido(pool, expirada, null, null)).toBeNull();
    expect(await accessTokenValido(pool, expirada, 'client-id', null)).toBeNull();
  });
});
