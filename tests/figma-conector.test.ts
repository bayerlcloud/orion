import { describe, expect, it } from 'vitest';
import { figmaMcpServers, figmaParaHeader, figmaTokenExpirado, maskFigmaToken, nomeConectorFigma, type FigmaAccount } from '../server/tools/figmaAccounts.js';
import { buildSystemAppend } from '../server/claude/header.js';

const bayerl: FigmaAccount = {
  id: 1, label: 'bayerl', email: 'bayerlstudio@gmail.com',
  access_token: 'figd_abcdef123456', refresh_token: 'figr_xyz', expires_at: new Date(Date.now() + 3600_000).toISOString(),
  notes: 'conta Bayerl, convidada nos arquivos dos clientes',
};

describe('contas Figma (OAuth; MCP via proxy local)', () => {
  it('nome do conector/MCP é figma-<slug do label>', () => {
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
  it('cada conta vira um MCP http apontando pro proxy local /conector/figma-<slug>/mcp', () => {
    const servers = figmaMcpServers([bayerl], 'http://127.0.0.1:3000');
    expect(servers['figma-bayerl']).toEqual({ type: 'http', url: 'http://127.0.0.1:3000/conector/figma-bayerl/mcp', headers: {} });
  });
  it('a explicação de cada conta entra no header da sessão', () => {
    const txt = buildSystemAppend({ projectName: 'p', projectPath: '/p', createdBy: 'Danilo', figma: figmaParaHeader([bayerl]) });
    expect(txt).toContain('- figma-bayerl (bayerlstudio@gmail.com): conta Bayerl, convidada nos arquivos dos clientes');
    expect(buildSystemAppend({ projectName: 'p', projectPath: '/p', createdBy: 'Danilo', figma: [] })).not.toContain('Contas Figma');
  });
});
