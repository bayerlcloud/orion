/**
 * Tool MCP in-process "figma-<conta>": acesso à REST API da Figma com o token OAuth da conta (figma_accounts).
 *
 * Não é proxy pro MCP remoto oficial (https://mcp.figma.com/mcp): esse exige o scope `mcp:connect`, restrito
 * a uma lista fechada de clientes aprovados (Figma MCP Catalog); um app OAuth próprio não consegue pedir esse
 * scope (a Figma recusa com "Invalid scopes for app"). Em vez disso, as tools abaixo chamam a REST API normal
 * da Figma (api.figma.com/v1), que o token OAuth já alcança sem escopo especial.
 */
import { z } from 'zod';
import type { Pool } from 'pg';
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { KEYS, getSetting } from '../settings.js';
import { accessTokenValido, type FigmaAccount } from '../tools/figmaAccounts.js';

const FIGMA_API = 'https://api.figma.com/v1';
const RESPOSTA_MAX = 20_000; // igual ao orion-root: últimos 20 KB

async function tokenDaConta(pool: Pool, contaId: number): Promise<string | null> {
  const { rows } = await pool.query<FigmaAccount>('SELECT id, label, email, access_token, refresh_token, expires_at, notes FROM figma_accounts WHERE id = $1', [contaId]);
  const conta = rows[0];
  if (!conta) return null;
  const clientId = await getSetting(pool, KEYS.figmaClientId);
  const clientSecret = await getSetting(pool, KEYS.figmaClientSecret);
  return accessTokenValido(pool, conta, clientId, clientSecret);
}

async function figmaGet(pool: Pool, contaId: number, caminho: string): Promise<{ texto: string; isError?: boolean }> {
  const token = await tokenDaConta(pool, contaId);
  if (!token) return { texto: 'Token do Figma indisponível (renovação falhou); reconecte a conta na aba Tools › Figma.', isError: true };
  let r: Response;
  try {
    r = await fetch(`${FIGMA_API}${caminho}`, { headers: { Authorization: `Bearer ${token}` } });
  } catch (e: any) { return { texto: `Falha ao chamar a Figma: ${e?.message ?? e}`, isError: true }; }
  const corpo = await r.text();
  if (!r.ok) return { texto: `Figma recusou (${r.status}): ${corpo.slice(0, 2000)}`, isError: true };
  return { texto: corpo.length > RESPOSTA_MAX ? corpo.slice(0, RESPOSTA_MAX) + `\n…(cortado, ${corpo.length} bytes no total)` : corpo };
}

export function figmaAccountServer(pool: Pool, contaId: number, nome: string): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: nome,
    version: '1.0.0',
    instructions: 'Acesso de leitura à Figma (arquivos, nós, imagens, comentários) via REST API, com o token OAuth já conectado. '
      + 'file_key é o trecho depois de /file/ ou /design/ na URL do Figma (ex.: figma.com/design/cTnsPu8WIowZhCAGVIykqE/... → file_key = cTnsPu8WIowZhCAGVIykqE).',
    tools: [
      tool(
        'get_figma_file',
        'Estrutura completa (ou até `depth` níveis) de um arquivo Figma: páginas, frames, componentes, estilos.',
        { file_key: z.string().min(1).describe('ID do arquivo (trecho da URL depois de /file/ ou /design/)'), depth: z.number().int().min(1).max(10).optional().describe('Limita a profundidade da árvore de nós') },
        async (a) => {
          const qs = a.depth ? `?depth=${a.depth}` : '';
          const r = await figmaGet(pool, contaId, `/files/${encodeURIComponent(a.file_key)}${qs}`);
          return { content: [{ type: 'text' as const, text: r.texto }], ...(r.isError ? { isError: true } : {}) };
        },
      ),
      tool(
        'get_figma_node',
        'Um ou mais nós específicos de um arquivo Figma (mais leve que baixar o arquivo inteiro).',
        { file_key: z.string().min(1).describe('ID do arquivo'), node_ids: z.array(z.string()).min(1).describe('IDs dos nós (ex.: "123:456"), vistos na URL ao selecionar algo no Figma') },
        async (a) => {
          const r = await figmaGet(pool, contaId, `/files/${encodeURIComponent(a.file_key)}/nodes?ids=${a.node_ids.map(encodeURIComponent).join(',')}`);
          return { content: [{ type: 'text' as const, text: r.texto }], ...(r.isError ? { isError: true } : {}) };
        },
      ),
      tool(
        'get_figma_image',
        'URL temporária (S3, expira) de uma imagem renderizada a partir de um nó do Figma.',
        {
          file_key: z.string().min(1).describe('ID do arquivo'),
          node_ids: z.array(z.string()).min(1).describe('IDs dos nós a renderizar'),
          format: z.enum(['png', 'svg', 'jpg', 'pdf']).optional().describe('Padrão png'),
          scale: z.number().min(0.01).max(4).optional().describe('Padrão 1'),
        },
        async (a) => {
          const qs = new URLSearchParams({ ids: a.node_ids.join(','), format: a.format ?? 'png', ...(a.scale ? { scale: String(a.scale) } : {}) });
          const r = await figmaGet(pool, contaId, `/images/${encodeURIComponent(a.file_key)}?${qs.toString()}`);
          return { content: [{ type: 'text' as const, text: r.texto }], ...(r.isError ? { isError: true } : {}) };
        },
      ),
      tool(
        'get_figma_comments',
        'Comentários de um arquivo Figma.',
        { file_key: z.string().min(1).describe('ID do arquivo') },
        async (a) => {
          const r = await figmaGet(pool, contaId, `/files/${encodeURIComponent(a.file_key)}/comments`);
          return { content: [{ type: 'text' as const, text: r.texto }], ...(r.isError ? { isError: true } : {}) };
        },
      ),
    ],
  });
}
