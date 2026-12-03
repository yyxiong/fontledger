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

  const fontkit: { openSync: typeof openSync };
  export default fontkit;
}
