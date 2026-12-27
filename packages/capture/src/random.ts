import type { Split } from "./types.js";

export type Rng = () => number;

/** mulberry32 over a mix of the given integers. */
export function createRng(...parts: number[]): Rng {
  let a = parts.reduce((hash, part) => Math.imul(hash ^ part, 0x9e3779b1) ^ (hash >>> 15), 0x1b873593);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

/**
 * 80/10/10 split that depends only on the seed. A seed therefore stays in the
 * same split across runs, even when datasets with different ranges are merged.
 */
export function splitForSeed(seed: number): Split {
  const bucket = seed % 10;
  return bucket === 8 ? "val" : bucket === 9 ? "test" : "train";
}

export interface SeedSlot {
  seed: number;
  /** Position of the seed within the run. */
  seedIndex: number;
  /** Position of the frame within its seed. */
  variant: number;
}

/**
 * Spread `count` frames over whole blocks of ten seeds, so every block adds
 * eight train seeds, one val seed and one test seed with equal frame counts.
 */
export function planSeeds(count: number, seedStart: number, maxFramesPerSeed: number): SeedSlot[] {
  const seeds = Math.ceil(count / (maxFramesPerSeed * 10)) * 10;
  return Array.from({ length: count }, (_, i) => ({
    seed: seedStart + (i % seeds),
    seedIndex: i % seeds,
    variant: Math.floor(i / seeds),
  }));
}
