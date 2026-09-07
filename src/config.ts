/**
 * Environment-driven configuration.
 *
 * Values resolve in this order: real environment variables, then .env at the
 * repo root (or $FHIR_LOAD_ENV_FILE), then the defaults here.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  addDays,
  formatIsoDate,
  parseIsoDate,
  parseUtcOffset,
  todayLocalMs,
  MS_PER_DAY,
} from "./dates.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export class ConfigError extends Error {
  override name = "ConfigError";
}

const TRUTHY = new Set(["1", "true", "yes", "on", "y"]);
const FALSY = new Set(["0", "false", "no", "off", "n"]);

/** Parse a .env file. Comments must be on their own lines. */
export function readDotenv(path?: string): Record<string, string> {
  const target = path ?? process.env["FHIR_LOAD_ENV_FILE"] ?? resolve(REPO_ROOT, ".env");
  if (!existsSync(target)) return {};
  const values: Record<string, string> = {};
  for (const raw of readFileSync(target, "utf8").split(/\r?\n/)) {
    let line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (value.length >= 2 && value[0] === value.at(-1) && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/** Populate process.env from .env without clobbering real environment variables. */
export function applyDotenv(path?: string): void {
  for (const [key, value] of Object.entries(readDotenv(path))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function readString(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new ConfigError(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function readFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`${name} must be a number, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const lowered = raw.trim().toLowerCase();
  if (TRUTHY.has(lowered)) return true;
  if (FALSY.has(lowered)) return false;
  throw new ConfigError(`${name} must be a boolean, got ${JSON.stringify(raw)}`);
}

function readPath(name: string, fallback: string): string {
  const value = readString(name, fallback);
  return isAbsolute(value) ? value : resolve(REPO_ROOT, value);
}

export interface Endpoint {
  baseUrl: string;
  authHeader: string;
  authValue: string;
  extraHeaders: Record<string, string>;
  contentType: string;
  timeoutSeconds: number;
  verifyTls: boolean;
}

export interface LoadSettings {
  bundleSize: number;
  concurrency: number;
  maxRetries: number;
  retryBackoffSeconds: number;
  /** Stop after this many Observations. 0 means no cap. */
  maxObservations: number;
}

export interface GenerationSettings {
  patientCount: number;
  days: number;
  /** Local midnight of the last day in the window, inclusive. */
  endDateMs: number;
  seed: number;
  outputDir: string;
  metricsConfig: string;
  writersConfig: string;
  utcOffsetMinutes: number;
  gzip: boolean;
  /** Refuse to generate more than this many Observations. 0 means no cap. */
  maxObservations: number;
}

export interface AppConfig {
  endpoint: Endpoint;
  load: LoadSettings;
  generation: GenerationSettings;
}

export function startDateMs(generation: GenerationSettings): number {
  return addDays(generation.endDateMs, -(generation.days - 1));
}

export function windowLabel(generation: GenerationSettings): string {
  return `${formatIsoDate(startDateMs(generation))} .. ${formatIsoDate(generation.endDateMs)}`;
}

export function requestHeaders(endpoint: Endpoint): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": endpoint.contentType,
    accept: "application/fhir+json",
  };
  if (endpoint.authValue !== "") headers[endpoint.authHeader.toLowerCase()] = endpoint.authValue;
  for (const [name, value] of Object.entries(endpoint.extraHeaders)) {
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

/** Endpoint description safe to print: the auth value is redacted. */
export function describeEndpoint(endpoint: Endpoint): string {
  if (endpoint.authValue === "") return `${endpoint.baseUrl}  [auth none]`;
  const { authValue: value } = endpoint;
  const preview = value.length > 12 ? `${value.slice(0, 6)}...${value.slice(-4)}` : "***";
  return `${endpoint.baseUrl}  [auth ${endpoint.authHeader}: ${preview} (${value.length} chars)]`;
}

export function isLocalEndpoint(endpoint: Endpoint): boolean {
  const lowered = endpoint.baseUrl.toLowerCase();
  return lowered.includes("localhost") || lowered.includes("127.0.0.1") || lowered.includes("://[::1]");
}

function parseExtraHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const chunk of raw.split("|")) {
    const entry = chunk.trim();
    if (entry === "") continue;
    const separator = entry.indexOf(":");
    if (separator === -1) {
      throw new ConfigError(
        `FHIR_EXTRA_HEADERS entries must look like 'Name: value', got ${JSON.stringify(entry)}`,
      );
    }
    headers[entry.slice(0, separator).trim()] = entry.slice(separator + 1).trim();
  }
  return headers;
}

export function loadConfig(envFile?: string): AppConfig {
  applyDotenv(envFile);

  const endpoint: Endpoint = {
    baseUrl: readString("FHIR_BASE_URL", "http://localhost:8080/fhir").replace(/\/+$/, ""),
    authHeader: readString("FHIR_AUTH_HEADER", "Authorization"),
    authValue: readString("FHIR_AUTH_VALUE", ""),
    extraHeaders: parseExtraHeaders(readString("FHIR_EXTRA_HEADERS", "")),
    contentType: readString("FHIR_CONTENT_TYPE", "application/fhir+json"),
    timeoutSeconds: readFloat("FHIR_TIMEOUT_SECONDS", 120),
    verifyTls: readBool("FHIR_VERIFY_TLS", true),
  };

  const load: LoadSettings = {
    bundleSize: readInt("LOAD_BUNDLE_SIZE", 200),
    concurrency: readInt("LOAD_CONCURRENCY", 4),
    maxRetries: readInt("LOAD_MAX_RETRIES", 3),
    retryBackoffSeconds: readFloat("LOAD_RETRY_BACKOFF_SECONDS", 2),
    maxObservations: readInt("LOAD_MAX_OBSERVATIONS", 0),
  };

  const endRaw = readString("GEN_END_DATE", "");
  let endDateMs: number;
  try {
    endDateMs = endRaw === "" ? todayLocalMs() : parseIsoDate(endRaw);
  } catch (error) {
    throw new ConfigError(`GEN_END_DATE: ${(error as Error).message}`);
  }

  let utcOffsetMinutes: number;
  try {
    utcOffsetMinutes = parseUtcOffset(readString("GEN_TIMEZONE_OFFSET", "+00:00"));
  } catch (error) {
    throw new ConfigError(`GEN_TIMEZONE_OFFSET: ${(error as Error).message}`);
  }

  const generation: GenerationSettings = {
    patientCount: readInt("GEN_PATIENT_COUNT", 50),
    days: readInt("GEN_DAYS", 90),
    endDateMs,
    seed: readInt("GEN_SEED", 20260828),
    outputDir: readPath("GEN_OUTPUT_DIR", "./out"),
    metricsConfig: readPath("GEN_METRICS_CONFIG", "./config/metrics.json"),
    writersConfig: readPath("GEN_WRITERS_CONFIG", "./config/writers.json"),
    utcOffsetMinutes,
    gzip: readBool("GEN_GZIP", true),
    maxObservations: readInt("GEN_MAX_OBSERVATIONS", 0),
  };

  if (generation.days < 1) throw new ConfigError("GEN_DAYS must be at least 1");
  if (generation.patientCount < 1) throw new ConfigError("GEN_PATIENT_COUNT must be at least 1");
  if (load.bundleSize < 1) throw new ConfigError("LOAD_BUNDLE_SIZE must be at least 1");
  if (load.concurrency < 1) throw new ConfigError("LOAD_CONCURRENCY must be at least 1");
  if (load.maxObservations < 0) throw new ConfigError("LOAD_MAX_OBSERVATIONS must not be negative");
  if (generation.maxObservations < 0) throw new ConfigError("GEN_MAX_OBSERVATIONS must not be negative");
  if (generation.days * MS_PER_DAY < 0) throw new ConfigError("GEN_DAYS is out of range");

  return { endpoint, load, generation };
}
