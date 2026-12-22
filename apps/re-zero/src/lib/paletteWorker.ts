import { extractPaletteFromPixels } from './paletteExtractor';

interface PaletteWorkerRequest {
  id: number;
  buffer: ArrayBuffer;
  width: number;
  height: number;
}

self.onmessage = (event: MessageEvent<PaletteWorkerRequest>) => {
  const { id, buffer, width, height } = event.data;
  try {
    const rgba = new Uint8ClampedArray(buffer);
    const result = extractPaletteFromPixels(rgba, width, height);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : 'Palette worker failed',
    });
  }
};
