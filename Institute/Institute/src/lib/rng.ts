/**
 * Seeded PRNG (08 §4.2): `mulberry32` — deterministic re-runs for the random
 * paper generator, no dependency. NOT cryptographic; never use for tokens.
 */

/** 32-bit seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** In-place Fisher–Yates shuffle driven by `rng`. Returns the same array. */
export function shuffleInPlace<T>(items: T[], rng: () => number): T[] {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const a = items[i]!;
    items[i] = items[j]!;
    items[j] = a;
  }
  return items;
}

/**
 * Weighted sampling WITHOUT replacement: picks `count` items, probability
 * proportional to `weight(item)` (must be > 0). Deterministic given `rng`.
 * Throws RangeError when `count` exceeds the population.
 */
export function weightedSampleWithoutReplacement<T>(
  items: readonly T[],
  count: number,
  weight: (item: T) => number,
  rng: () => number,
): T[] {
  if (count > items.length) {
    throw new RangeError(
      `Cannot sample ${count} from a population of ${items.length}.`,
    );
  }
  const pool = items.map((item) => ({ item, weight: weight(item) }));
  const picked: T[] = [];
  for (let round = 0; round < count; round += 1) {
    const total = pool.reduce((sum, entry) => sum + entry.weight, 0);
    let target = rng() * total;
    let index = pool.length - 1;
    for (let i = 0; i < pool.length; i += 1) {
      target -= pool[i]!.weight;
      if (target <= 0) {
        index = i;
        break;
      }
    }
    picked.push(pool[index]!.item);
    pool.splice(index, 1);
  }
  return picked;
}
