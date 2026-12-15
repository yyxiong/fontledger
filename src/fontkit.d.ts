declare module 'fontkit' {
  export interface Font {
    familyName?: string;
    fontRevision?: number;
    numGlyphs?: number;
    characterSet?: number[];
    variationAxes?: Record<string, unknown>;
    name?: { getDebugName?: (id: number) => string | null };
  }

  export function openSync(path: string): Font;
  export function create(buffer: Uint8Array | Buffer): Font;

  const fontkit: { openSync: typeof openSync; create: typeof create };
  export default fontkit;
}
