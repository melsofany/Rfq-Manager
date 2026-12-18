/**
 * bidi-js ships no type declarations. This describes the surface we use: the
 * Unicode bidi algorithm applied to a paragraph so an Arabic line can be laid
 * out in correct visual order (lines in reading order, brackets on the right
 * words, Latin tokens kept in Latin order).
 */
declare module "bidi-js" {
  interface Bidi {
    getEmbeddingLevels: (text: string, direction?: string) => unknown;
    getReorderedString: (text: string, embeddingLevels: unknown) => string;
    getReorderSegments: (text: string, embeddingLevels: unknown) => Array<[number, number]>;
  }
  export default function bidiFactory(): Bidi;
}
