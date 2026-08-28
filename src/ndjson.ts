/**
 * Buffered NDJSON writer, optionally gzipped.
 *
 * Lines are batched before hitting the stream, and backpressure is respected,
 * so writing a million observations does not build an unbounded queue.
 */
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { once } from "node:events";
import { createGunzip, createGzip } from "node:zlib";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";

const FLUSH_EVERY = 2048;

export class NdjsonWriter {
  #sink: Writable;
  #fileDone: Promise<void>;
  #buffer: string[] = [];

  private constructor(sink: Writable, fileDone: Promise<void>) {
    this.#sink = sink;
    this.#fileDone = fileDone;
  }

  static async open(path: string, useGzip: boolean): Promise<NdjsonWriter> {
    await mkdir(dirname(path), { recursive: true });
    const file = createWriteStream(path);
    if (!useGzip) return new NdjsonWriter(file, finished(file));
    const gzip = createGzip({ level: 6 });
    gzip.pipe(file);
    return new NdjsonWriter(gzip, finished(file));
  }

  async write(value: unknown): Promise<void> {
    this.#buffer.push(`${JSON.stringify(value)}\n`);
    if (this.#buffer.length >= FLUSH_EVERY) await this.#flush();
  }

  async #flush(): Promise<void> {
    if (this.#buffer.length === 0) return;
    const chunk = this.#buffer.join("");
    this.#buffer.length = 0;
    if (!this.#sink.write(chunk)) await once(this.#sink, "drain");
  }

  async close(): Promise<void> {
    await this.#flush();
    this.#sink.end();
    await this.#fileDone;
  }
}

/** Reads an .ndjson or .ndjson.gz file one parsed record at a time. */
export async function* readNdjson<T = unknown>(path: string): AsyncGenerator<T> {
  const file = createReadStream(path);
  const source = path.endsWith(".gz") ? file.pipe(createGunzip()) : file;
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (trimmed !== "") yield JSON.parse(trimmed) as T;
  }
}
