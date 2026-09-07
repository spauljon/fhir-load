/**
 * Writing apps/services credited on each resource.
 *
 * Each resource carries a `meta.tag` entry naming the app or service that wrote
 * it, following the VA patient-generated-data convention: a fixed system, a UUID
 * per app, and a human-readable display.
 *
 * config/writers.json is hand-edited, so it is validated on load and errors name
 * the offending path rather than surfacing later as an undefined read.
 */
import { readFileSync } from "node:fs";

import type { Rng } from "./rng.ts";

/** What a single writer assignment covers. */
export type WriterScope = "resource" | "stream" | "patient";

const SCOPES: readonly WriterScope[] = ["resource", "stream", "patient"];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Writer {
  code: string;
  display: string;
  weight: number;
}

export interface WritersDocument {
  system: string;
  scope: WriterScope;
  writers: Writer[];
  /**
   * Metric key -> index into `writers`. A pinned metric always credits that one
   * writer, overriding both `scope` and the weighted draw. This is how a device
   * integration is modelled: every CGM reading in the dataset arrives through
   * the same vendor sync, not through whichever app a weighted draw picked.
   */
  pinnedByMetric: Record<string, number>;
}

export class WritersConfigError extends Error {
  override name = "WritersConfigError";
}

function fail(where: string, message: string): never {
  throw new WritersConfigError(`${where}: ${message}`);
}

export function parseWritersDocument(raw: unknown): WritersDocument {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("writers config", "expected an object");
  }
  const root = raw as Record<string, unknown>;

  const system = root["system"];
  if (typeof system !== "string" || system === "") {
    fail("system", "expected a non-empty string");
  }

  const rawScope = root["scope"] ?? "resource";
  if (typeof rawScope !== "string" || !SCOPES.includes(rawScope as WriterScope)) {
    fail("scope", `expected one of ${SCOPES.join(", ")}, got ${JSON.stringify(rawScope)}`);
  }
  const scope = rawScope as WriterScope;

  const list = root["writers"];
  if (!Array.isArray(list) || list.length === 0) {
    fail("writers", "expected a non-empty array");
  }

  const seen = new Set<string>();
  const writers: Writer[] = list.map((entry, index) => {
    const where = `writers[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      fail(where, "expected an object");
    }
    const record = entry as Record<string, unknown>;

    const code = record["code"];
    if (typeof code !== "string" || !UUID_PATTERN.test(code)) {
      fail(`${where}.code`, `expected a UUID, got ${JSON.stringify(code)}`);
    }
    if (seen.has(code.toLowerCase())) {
      fail(`${where}.code`, `duplicate code ${code}`);
    }
    seen.add(code.toLowerCase());

    const display = record["display"];
    if (typeof display !== "string" || display === "") {
      fail(`${where}.display`, "expected a non-empty string");
    }

    const weight = record["weight"] ?? 1;
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
      fail(`${where}.weight`, `expected a non-negative number, got ${JSON.stringify(weight)}`);
    }

    return { code, display, weight };
  });

  if (writers.reduce((sum, writer) => sum + writer.weight, 0) <= 0) {
    fail("writers", "weights must sum to more than zero");
  }

  const pinnedByMetric: Record<string, number> = {};
  const pins = root["metric_writers"] ?? root["metricWriters"];
  if (pins !== undefined) {
    if (typeof pins !== "object" || pins === null || Array.isArray(pins)) {
      fail("metric_writers", "expected an object mapping metric key to writer code or display");
    }
    for (const [metricKey, reference] of Object.entries(pins as Record<string, unknown>)) {
      const where = `metric_writers.${metricKey}`;
      if (typeof reference !== "string" || reference === "") {
        fail(where, "expected a writer code or display string");
      }
      const index = writers.findIndex(
        (writer) =>
          writer.code.toLowerCase() === reference.toLowerCase() || writer.display === reference,
      );
      if (index === -1) {
        fail(where, `no writer matches ${JSON.stringify(reference)}`);
      }
      pinnedByMetric[metricKey] = index;
    }
  }

  return { system, scope, writers, pinnedByMetric };
}

export function loadWritersDocument(path: string): WritersDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new WritersConfigError(`writers config not found: ${path}`);
    }
    throw new WritersConfigError(`${path}: ${(error as Error).message}`);
  }
  return parseWritersDocument(raw);
}

/** Weighted selection over the configured writers, driven by a seeded Rng. */
export class WriterPicker {
  #writers: Writer[];
  #cumulative: number[];
  #total: number;

  constructor(document: WritersDocument) {
    this.#writers = document.writers;
    this.#cumulative = [];
    let running = 0;
    for (const writer of document.writers) {
      running += writer.weight;
      this.#cumulative.push(running);
    }
    this.#total = running;
  }

  get writers(): readonly Writer[] {
    return this.#writers;
  }

  /** Index of the selected writer, so callers can reuse precomputed per-writer data. */
  pick(rng: Rng): number {
    const target = rng.next() * this.#total;
    for (let index = 0; index < this.#cumulative.length; index += 1) {
      if (target < (this.#cumulative[index] as number)) return index;
    }
    return this.#cumulative.length - 1;
  }

  /** Writer index pinned to this metric, or null when it follows the weighted draw. */
  pinnedFor(document: WritersDocument, metricKey: string): number | null {
    return document.pinnedByMetric[metricKey] ?? null;
  }

  /** Configured share of each writer, as a percentage. */
  expectedShares(): Array<{ display: string; percent: number }> {
    return this.#writers.map((writer) => ({
      display: writer.display,
      percent: (writer.weight / this.#total) * 100,
    }));
  }
}
