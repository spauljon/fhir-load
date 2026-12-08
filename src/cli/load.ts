#!/usr/bin/env node
/**
 * POST generated NDJSON to a FHIR server as transaction bundles.
 *
 *   node src/cli/load.ts --dry-run
 *   node src/cli/load.ts
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";

import { ConfigError, describeEndpoint, isLocalEndpoint, loadConfig } from "../config.ts";
import { countTagged, deleteBundle, discover, LoadError, loadFile, Poster } from "../load.ts";
import { confirm } from "./prompt.ts";

const OPTIONS = {
  input: { type: "string" },
  "bundle-size": { type: "string" },
  concurrency: { type: "string" },
  "patients-only": { type: "boolean", default: false },
  "limit-per-file": { type: "string" },
  "max-observations": { type: "string" },
  "dry-run": { type: "boolean", default: false },
  yes: { type: "boolean", short: "y", default: false },
  help: { type: "boolean", short: "h", default: false },
} as const;

const USAGE = `POST generated NDJSON to a FHIR server as transaction bundles.

  node src/cli/load.ts [options]
  npm run load -- [options]

Options:
  --input <dir>          directory written by the generator (default GEN_OUTPUT_DIR)
  --bundle-size <n>      override LOAD_BUNDLE_SIZE
  --concurrency <n>      override LOAD_CONCURRENCY
  --patients-only        load Patient and Condition resources, skip Observations
  --limit-per-file <n>   load at most N resources from each file, for smoke tests
  --max-observations <n> stop after N Observations total (override LOAD_MAX_OBSERVATIONS)
  --dry-run              build the bundles and report volume without sending
  -y, --yes              skip the confirmation prompt for non-local endpoints
  -h, --help             show this message
`;

function readInteger(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`${flag} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: OPTIONS, allowPositionals: false });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const config = loadConfig();
  const inputDir = values.input === undefined
    ? config.generation.outputDir
    : resolve(process.cwd(), values.input);
  const bundleSize = readInteger(values["bundle-size"], "--bundle-size") ?? config.load.bundleSize;
  const concurrency = readInteger(values.concurrency, "--concurrency") ?? config.load.concurrency;
  const limit = readInteger(values["limit-per-file"], "--limit-per-file");
  const maxObservations =
    readInteger(values["max-observations"], "--max-observations") ?? config.load.maxObservations;
  const dryRun = values["dry-run"];

  const source = await discover(inputDir);
  const counts = source.manifest?.["counts"] as Record<string, number> | undefined;

  console.log();
  console.log(`Source     ${inputDir}`);
  console.log(`Target     ${describeEndpoint(config.endpoint)}`);
  console.log(`Bundles    ${bundleSize} resources per transaction, ${concurrency} in flight`);
  if (counts) {
    console.log(
      `Manifest   ${(counts["patients"] ?? 0).toLocaleString("en-US")} patients, ` +
        `${(counts["conditions"] ?? 0).toLocaleString("en-US")} conditions, ` +
        `${(counts["observations"] ?? 0).toLocaleString("en-US")} observations`,
    );
  }
  if (maxObservations > 0) {
    console.log(`Cap        ${maxObservations.toLocaleString("en-US")} observations, then stop`);
  }
  if (dryRun) console.log("Mode       DRY RUN, nothing will be sent");

  // Loading the same dataset twice is idempotent; loading a *different* one
  // merges, because non-colliding ids coexist. Surface that before the load.
  const alreadyThere = dryRun ? null : await countTagged(config.endpoint, "Observation");
  if (alreadyThere !== null && alreadyThere > 0) {
    const expected = counts?.["observations"] ?? 0;
    console.log(`On server  ${alreadyThere.toLocaleString("en-US")} Observations already tagged fhir-load`);
    if (expected > 0 && alreadyThere !== expected) {
      console.log(
        "           These are NOT replaced. Ids that do not collide with this dataset\n" +
          "           will remain, leaving a merge of both. Purge first for a clean load.",
      );
    }
  }
  console.log();

  if (!dryRun && !values.yes && !isLocalEndpoint(config.endpoint)) {
    if (!(await confirm(`POST to ${config.endpoint.baseUrl} ?`))) {
      console.log("cancelled (pass -y to skip this prompt)");
      return 1;
    }
  }

  const poster = new Poster(config.endpoint, config.load, dryRun);
  const started = Date.now();

  // Order matters: Patient before Condition and Observation, so references resolve.
  const groups: Array<[string, string[]]> = [
    ["patients", source.patients],
    ["conditions", source.conditions],
  ];
  if (values["patients-only"] !== true) {
    groups.push(["observations", source.observations], ["medications", source.medications]);
  }

  let observationBudget = maxObservations > 0 ? maxObservations : Infinity;

  for (const [name, paths] of groups) {
    if (paths.length === 0 || poster.abortReason !== null) continue;
    const groupStarted = Date.now();
    const capped = name === "observations";
    let groupCount = 0;

    for (const path of paths) {
      if (poster.abortReason !== null) break;
      if (capped && observationBudget <= 0) break;
      const fileLimit = capped
        ? Math.min(limit ?? Infinity, observationBudget)
        : limit ?? Infinity;
      const loaded = await loadFile(
        path,
        poster,
        bundleSize,
        concurrency,
        Number.isFinite(fileLimit) ? fileLimit : undefined,
      );
      groupCount += loaded;
      if (capped) observationBudget -= loaded;
    }

    console.log(
      name.padEnd(13) +
        groupCount.toLocaleString("en-US").padStart(9) +
        ` resources in ${((Date.now() - groupStarted) / 1000).toFixed(1)}s` +
        (capped && observationBudget <= 0 ? "  (cap reached)" : ""),
    );
  }

  // Updates and deletes of a --devices dataset run only after every create has
  // landed: updating a missing resource would create it, and the expected counts
  // describe the whole dataset or nothing.
  if (source.updates.length > 0 || source.deletes.length > 0) {
    const partial = limit !== undefined || maxObservations > 0 || values["patients-only"] === true;
    if (partial || poster.failures.length > 0 || poster.abortReason !== null) {
      console.log("updates and deletes SKIPPED: the creates were capped or did not all succeed");
    } else {
      for (const [name, paths, toBundle] of [
        ["updates", source.updates, undefined],
        ["deletes", source.deletes, deleteBundle],
      ] as const) {
        let count = 0;
        for (const path of paths) {
          count += await loadFile(path, poster, bundleSize, concurrency, undefined, toBundle);
        }
        console.log(name.padEnd(13) + count.toLocaleString("en-US").padStart(9) + " resources");
      }
    }
  }

  const elapsed = (Date.now() - started) / 1000;
  const rate = elapsed > 0 ? Math.round(poster.resources / elapsed) : 0;
  console.log();
  console.log(
    `${poster.sent.toLocaleString("en-US")} bundles, ` +
      `${poster.resources.toLocaleString("en-US")} resources, ` +
      `${elapsed.toFixed(1)}s (${rate.toLocaleString("en-US")} resources/s)`,
  );

  if (poster.abortReason !== null) {
    console.log();
    console.log(`ABORTED: ${poster.abortReason}`);
    console.log(
      "The server is out of storage; retrying would fail identically. Free space or raise the\n" +
        "tablespace quota, then re-run -- the load is idempotent and will not duplicate what landed.",
    );
  }

  if (poster.failures.length > 0) {
    console.log();
    console.log(`${poster.failures.length} bundle(s) failed. First few:`);
    for (const failure of poster.failures.slice(0, 5)) {
      console.log(`  ${failure.label}: ${failure.error}`);
    }
    return 1;
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof ConfigError || error instanceof LoadError) {
    console.error(`error: ${error.message}`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}
