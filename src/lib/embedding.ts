/**
 * Deterministic local embedder. A hashed bag-of-words projected into a fixed
 * 64-dim unit vector. Not a semantic model — but stable, dependency-free, and
 * good enough that similar style descriptors land near each other for pgvector
 * cosine ranking and dedupe. In production this slot is where a real embedding
 * provider goes; the interface (text -> number[64]) is unchanged.
 */
export const EMBED_DIM = 64;

export function embed(text: string): number[] {
  const vec = new Array<number>(EMBED_DIM).fill(0);
  const tokens = tokenize(text);
  for (const tok of tokens) {
    const h = hash(tok);
    const idx = h % EMBED_DIM;
    const sign = (h >> 16) % 2 === 0 ? 1 : -1;
    vec[idx]! += sign;
    // second hash bucket for a bit more spread
    const idx2 = (h * 2654435761) % EMBED_DIM;
    vec[(idx2 + EMBED_DIM) % EMBED_DIM]! += sign * 0.5;
  }
  return normalize(vec);
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function normalize(vec: number[]): number[] {
  let mag = 0;
  for (const v of vec) mag += v * v;
  mag = Math.sqrt(mag);
  if (mag === 0) return vec;
  return vec.map((v) => v / mag);
}

/** pgvector literal, e.g. "[0.1,0.2,...]". */
export function toVectorLiteral(vec: number[]): string {
  return `[${vec.join(',')}]`;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    ma += a[i]! * a[i]!;
    mb += b[i]! * b[i]!;
  }
  if (ma === 0 || mb === 0) return 0;
  return dot / (Math.sqrt(ma) * Math.sqrt(mb));
}
