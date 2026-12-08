/**
 * POSTs generated NDJSON to a FHIR server as transaction bundles.
 *
 * Entries use PUT with client-assigned ids, so re-running is idempotent: the
 * same generated data lands on the same resource ids rather than duplicating.
 */
import { request as httpRequest, get as httpGet } from "node:http";
import { request as httpsRequest, get as httpsGet } from "node:https";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { describeEndpoint, requestHeaders, type Endpoint, type LoadSettings } from "./config.ts";
import { IDENTIFIER_ROOT, type FhirResource } from "./fhir.ts";
import { readNdjson } from "./ndjson.ts";

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

/**
 * Signatures meaning "the server is out of room", not "try again".
 *
 * Oracle surfaces a full tablespace as an ORA- error inside an OperationOutcome
 * on an HTTP 500, which would otherwise look retryable and burn the full retry
 * budget on every remaining bundle. Retrying cannot help: the next insert fails
 * for the same reason, so the load aborts instead.
 */
const STORAGE_EXHAUSTED =
  /\bORA-0165[34]\b|\bORA-0168[389]\b|\bORA-0169[12]\b|\bORA-30036\b|\bORA-01536\b|unable to extend|tablespace[^.]{0,40}\bfull\b|no space left on device|disk (?:is )?full|quota exceeded/i;

/** Returns the matched signature when a response body means storage is exhausted. */
export function detectStorageExhaustion(body: string): string | null {
  const match = STORAGE_EXHAUSTED.exec(body);
  return match === null ? null : match[0];
}

export class LoadError extends Error {
  override name = "LoadError";
}

export interface SourceFiles {
  patients: string[];
  conditions: string[];
  observations: string[];
  /** The next three exist only for a --devices dataset. */
  medications: string[];
  updates: string[];
  deletes: string[];
  manifest: Record<string, unknown> | null;
}

export async function discover(inputDir: string): Promise<SourceFiles> {
  if (!existsSync(inputDir)) {
    throw new LoadError(`input directory not found: ${inputDir} (run the generator first)`);
  }
  const entries = await readdir(inputDir);
  const patients = entries.filter((name) => name.startsWith("patients.ndjson")).map((name) => join(inputDir, name));
  const conditions = entries.filter((name) => name.startsWith("conditions.ndjson")).map((name) => join(inputDir, name));
  if (patients.length === 0) throw new LoadError(`no patients.ndjson in ${inputDir}`);

  const observationsDir = join(inputDir, "observations");
  let observations: string[] = [];
  if (existsSync(observationsDir)) {
    observations = (await readdir(observationsDir))
      .filter((name) => name.includes(".ndjson"))
      .sort()
      .map((name) => join(observationsDir, name));
  }

  const named = async (dir: string, prefix: string): Promise<string[]> =>
    existsSync(dir)
      ? (await readdir(dir)).filter((name) => name.startsWith(`${prefix}.ndjson`)).map((name) => join(dir, name))
      : [];
  const medications = await named(inputDir, "medications");
  const updates = await named(join(inputDir, "changes"), "updates");
  const deletes = await named(join(inputDir, "changes"), "deletes");

  const manifestPath = join(inputDir, "manifest.json");
  const manifest = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>)
    : null;

  return { patients: patients.sort(), conditions: conditions.sort(), observations, medications, updates, deletes, manifest };
}

export function transactionBundle(resources: readonly FhirResource[]): Record<string, unknown> {
  return {
    resourceType: "Bundle",
    type: "transaction",
    entry: resources.map((resource) => ({
      fullUrl: `${process.env.FHIR_BASE_URL}/${resource.resourceType}/${resource.id}`,
      resource,
      request: { method: "PUT", url: `${resource.resourceType}/${resource.id}` },
    })),
  };
}

export function deleteBundle(resources: readonly FhirResource[]): Record<string, unknown> {
  return {
    resourceType: "Bundle",
    type: "transaction",
    entry: resources.map((resource) => ({
      request: { method: "DELETE", url: `${resource.resourceType}/${resource.id}` },
    })),
  };
}

interface HttpResult {
  status: number;
  body: string;
}

function postJson(endpoint: Endpoint, payload: Buffer): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(endpoint.baseUrl);
    } catch {
      reject(new LoadError(`FHIR_BASE_URL is not a valid URL: ${endpoint.baseUrl}`));
      return;
    }
    const secure = url.protocol === "https:";
    const send = secure ? httpsRequest : httpRequest;

    const req = send(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === "" ? (secure ? 443 : 80) : url.port,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: { ...requestHeaders(endpoint), "content-length": String(payload.byteLength) },
        ...(secure ? { rejectUnauthorized: endpoint.verifyTls } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );

    req.setTimeout(endpoint.timeoutSeconds * 1000, () => {
      req.destroy(new Error(`timed out after ${endpoint.timeoutSeconds}s`));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How many resources of this type the server already holds under the generator's
 * tag. Best-effort: returns null if the server cannot answer, since neither
 * _tag search nor _summary=count is universally supported.
 *
 * Loading is idempotent for the *same* dataset, but a different dataset merges
 * rather than replaces -- ids that do not collide simply coexist. Reporting the
 * prior count up front makes that visible before the load, not after.
 */
export function countTagged(endpoint: Endpoint, resourceType: string): Promise<number | null> {
  const url =
    `${endpoint.baseUrl}/${resourceType}` +
    `?_tag=${encodeURIComponent(`${IDENTIFIER_ROOT}:source|fhir-load`)}&_summary=count`;
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      resolve(null);
      return;
    }
    const secure = parsed.protocol === "https:";
    const send = secure ? httpsGet : httpGet;
    const req = send(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port === "" ? (secure ? 443 : 80) : parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: requestHeaders(endpoint),
        ...(secure ? { rejectUnauthorized: endpoint.verifyTls } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { total?: number };
            resolve(typeof body.total === "number" ? body.total : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.setTimeout(15_000, () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

export class Poster {
  #endpoint: Endpoint;
  #settings: LoadSettings;
  #dryRun: boolean;
  sent = 0;
  resources = 0;
  failures: Array<{ label: string; error: string }> = [];
  /** Set when the server reports it is out of storage; halts the whole load. */
  abortReason: string | null = null;

  constructor(endpoint: Endpoint, settings: LoadSettings, dryRun: boolean) {
    this.#endpoint = endpoint;
    this.#settings = settings;
    this.#dryRun = dryRun;
  }

  async post(bundle: Record<string, unknown>, label: string, entryCount: number): Promise<boolean> {
    if (this.abortReason !== null) return false;

    if (this.#dryRun) {
      this.sent += 1;
      this.resources += entryCount;
      return true;
    }

    const payload = Buffer.from(JSON.stringify(bundle), "utf8");
    let lastError = "unknown";

    for (let attempt = 0; attempt <= this.#settings.maxRetries; attempt += 1) {
      try {
        const result = await postJson(this.#endpoint, payload);
        if (result.status >= 200 && result.status < 300) {
          this.sent += 1;
          this.resources += entryCount;
          return true;
        }
        lastError = `HTTP ${result.status} ${result.body.slice(0, 1000)}`;

        // Out of storage: retrying just fails the same way, so stop everything.
        const exhausted = detectStorageExhaustion(result.body);
        if (exhausted !== null) {
          this.abortReason =
            `server reported exhausted storage (${exhausted}) after ` +
            `${this.resources.toLocaleString("en-US")} resources`;
          this.failures.push({ label, error: lastError });
          return false;
        }

        if (!RETRYABLE_STATUS.has(result.status)) break;
      } catch (error) {
        lastError = (error as Error).message;
      }
      if (attempt < this.#settings.maxRetries) {
        await delay(this.#settings.retryBackoffSeconds * 1000 * 2 ** attempt);
      }
      if (this.abortReason !== null) return false;
    }

    this.failures.push({ label, error: lastError });
    return false;
  }
}

/** Batches a file's resources into bundles and POSTs them with bounded concurrency. */
export async function loadFile(
  path: string,
  poster: Poster,
  bundleSize: number,
  concurrency: number,
  limit?: number,
  toBundle: (resources: readonly FhirResource[]) => Record<string, unknown> = transactionBundle,
): Promise<number> {
  const inFlight = new Set<Promise<unknown>>();
  let batch: FhirResource[] = [];
  let batchIndex = 0;
  let loaded = 0;
  const name = path.split("/").at(-1) ?? path;

  const dispatch = async (resources: FhirResource[]): Promise<void> => {
    const label = `${name}#${batchIndex}`;
    batchIndex += 1;
    const promise = poster
      .post(toBundle(resources), label, resources.length)
      .finally(() => inFlight.delete(promise));
    inFlight.add(promise);
    if (inFlight.size >= concurrency) await Promise.race(inFlight);
  };

  for await (const resource of readNdjson<FhirResource>(path)) {
    if (poster.abortReason !== null) break;
    if (limit !== undefined && loaded >= limit) break;
    batch.push(resource);
    loaded += 1;
    if (batch.length >= bundleSize) {
      await dispatch(batch);
      batch = [];
    }
  }
  if (batch.length > 0 && poster.abortReason === null) await dispatch(batch);
  await Promise.all(inFlight);
  return loaded;
}

export function endpointSummary(endpoint: Endpoint): string {
  return describeEndpoint(endpoint);
}
