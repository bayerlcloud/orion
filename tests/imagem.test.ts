import { describe, it, expect, vi } from 'vitest';
import { dimensoesReduzidas, valeReduzir, reduzirImagem, IMAGEM_LADO_MAX } from '../web/src/claude/imagem';

describe('redução de imagem antes do upload', () => {
  it('mantém a proporção e nunca aumenta', () => {
    expect(dimensoesReduzidas(4096, 2048)).toEqual({ w: 2000, h: 1000 });
    expect(dimensoesReduzidas(1000, 3000)).toEqual({ w: 667, h: 2000 });
    expect(dimensoesReduzidas(800, 600)).toEqual({ w: 800, h: 600 });
    expect(dimensoesReduzidas(0, 0)).toEqual({ w: 1, h: 1 });
  });
  it('só vale pra png/jpeg/webp grandes ou largas; gif e svg ficam', () => {
    expect(valeReduzir('image/png', 1_500_000)).toBe(true);
    expect(valeReduzir('image/png', 100_000)).toBe(false);
    expect(valeReduzir('image/png', 100_000, 4000, 100)).toBe(true);
    expect(valeReduzir('image/gif', 5_000_000)).toBe(false);
    expect(valeReduzir('image/svg+xml', 5_000_000)).toBe(false);
    expect(valeReduzir('application/pdf', 5_000_000)).toBe(false);
    expect(IMAGEM_LADO_MAX).toBe(2000);
  });
  it('print largo e leve também é reduzido, mesmo que o JPEG pese mais', async () => {
    vi.stubGlobal('createImageBitmap', async () => ({ width: 3476, height: 929, close() {} }));
    const canvas = { width: 0, height: 0, getContext: () => ({ fillRect() {}, drawImage() {} }), toBlob: (cb: (b: Blob) => void) => cb(new Blob(['x'.repeat(90_000)])) };
    vi.stubGlobal('document', { createElement: () => canvas });
    const r = await reduzirImagem(new File(['x'.repeat(54_000)], 'p.png', { type: 'image/png' }));
    expect([r.name, canvas.width, canvas.height]).toEqual(['p.jpg', 2000, 535]);
    vi.unstubAllGlobals();
  });
});
