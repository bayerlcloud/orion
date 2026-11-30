import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { noDrive } from '../server/routes/claude.js';

describe('anexo do chat entra no Drive', () => {
  it('cria link no Drive e linha em drive_files; apagar no Drive não apaga o anexo', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'nodrive-'));
    process.env.DRIVE_DIR = path.join(base, 'drive');
    const origem = path.join(base, 'abc-print.png');
    await writeFile(origem, 'png');
    const linhas: unknown[][] = [];
    const app = { pool: { query: async (_sql: string, p: unknown[]) => { linhas.push(p); return { rows: [] }; } } } as never;
    await noDrive(app, 1, 'print.png', 3, 'image/png', origem);
    const dest = path.join(base, 'drive', '1', 'abc-print.png');
    expect(linhas).toEqual([[1, 'print.png', 3, 'image/png', dest]]);
    expect((await stat(dest)).ino).toBe((await stat(origem)).ino);
    await unlink(dest);
    expect(await readFile(origem, 'utf8')).toBe('png');
    delete process.env.DRIVE_DIR;
  });
});
