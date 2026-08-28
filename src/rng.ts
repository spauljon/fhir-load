/**
 * Deterministic pseudo-random source.
 *
 * Node has no seedable RNG, and reproducibility is the whole point of a fixed
 * GEN_SEED, so this is sfc32 seeded through splitmix32. The same seed produces
 * the same dataset on any machine and any Node version.
 */

const TWO_POW_32 = 4294967296;

/** FNV-1a. Used to derive stable substream seeds from metric names. */
export function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function splitmix32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    return (z ^ (z >>> 15)) >>> 0;
  };
}

export class Rng {
  #a: number;
  #b: number;
  #c: number;
  #d: number;
  #spare: number | null = null;

  constructor(seed: number) {
    const mix = splitmix32(seed >>> 0);
    this.#a = mix();
    this.#b = mix();
    this.#c = mix();
    this.#d = mix();
    // Discard the first few outputs so nearby seeds diverge immediately.
    for (let index = 0; index < 12; index += 1) this.next();
  }

  /** Uniform float in [0, 1). */
  next(): number {
    const t = (this.#a + this.#b) >>> 0;
    this.#a = this.#b ^ (this.#b >>> 9);
    this.#b = (this.#c + (this.#c << 3)) >>> 0;
    this.#c = ((this.#c << 21) | (this.#c >>> 11)) >>> 0;
    this.#d = (this.#d + 1) >>> 0;
    const result = (t + this.#d) >>> 0;
    this.#c = (this.#c + result) >>> 0;
    return result / TWO_POW_32;
  }

  /** Uniform float in [low, high). */
  uniform(low: number, high: number): number {
    return low + (high - low) * this.next();
  }

  /** Integer in [low, high], inclusive. */
  int(low: number, high: number): number {
    return low + Math.floor(this.next() * (high - low + 1));
  }

  /** Integer in [0, bound). */
  below(bound: number): number {
    return Math.floor(this.next() * bound);
  }

  /** Normal deviate, Box-Muller with a cached spare. */
  gauss(mean: number, sd: number): number {
    if (this.#spare !== null) {
      const value = this.#spare;
      this.#spare = null;
      return mean + sd * value;
    }
    let u = 0;
    let v = 0;
    let s = 0;
    do {
      u = this.next() * 2 - 1;
      v = this.next() * 2 - 1;
      s = u * u + v * v;
    } while (s >= 1 || s === 0);
    const scale = Math.sqrt((-2 * Math.log(s)) / s);
    this.#spare = v * scale;
    return mean + sd * u * scale;
  }

  choice<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error("choice() on an empty array");
    return items[this.below(items.length)] as T;
  }

  /** Fisher-Yates, in place. */
  shuffle<T>(items: T[]): T[] {
    for (let index = items.length - 1; index > 0; index -= 1) {
      const swap = this.below(index + 1);
      const held = items[index] as T;
      items[index] = items[swap] as T;
      items[swap] = held;
    }
    return items;
  }

  /** A derived independent stream, stable for a given salt. */
  fork(salt: number): Rng {
    return new Rng((this.#a ^ Math.imul(salt, 0x9e3779b1)) >>> 0);
  }
}
