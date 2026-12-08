#!/usr/bin/env node
/**
 * Generate longitudinal synthetic FHIR data.
 *
 *   node src/cli/generate.ts --estimate
 *   node src/cli/generate.ts
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";

import { ConfigError, loadConfig, startDateMs, windowLabel, type AppConfig } from "../config.ts";
import { formatIsoDate, parseIsoDate } from "../dates.ts";
import { DevicesConfigError, loadDevicesDocument } from "../devices.ts";
import { loadMetricsDocument, MetricsConfigError } from "../metrics.ts";
import {
  loadWritersDocument,
  WriterPicker,
  WritersConfigError,
  type WritersDocument,
} from "../writers.ts";
import {
  CONFIRM_THRESHOLD,
  estimate,
  generate,
  type Estimate,
  type GenerateOptions,
} from "../generate.ts";
import { confirm } from "./prompt.ts";

const OPTIONS = {
  estimate: { type: "boolean", default: false },
  patients: { type: "string" },
  days: { type: "string" },
  "end-date": { type: "string" },
  seed: { type: "string" },
  out: { type: "string" },
  metrics: { type: "string" },
  writers: { type: "string" },
  budget: { type: "string" },
  devices: { type: "string" },
  "run-id": { type: "string" },
  "no-gzip": { type: "boolean", default: false },
  quiet: { type: "boolean", default: false },
  yes: { type: "boolean", short: "y", default: false },
  help: { type: "boolean", short: "h", default: false },
} as const;

const USAGE = `Generate longitudinal synthetic FHIR R4 data.

  node src/cli/generate.ts [options]
  npm run generate -- [options]

Options:
  --estimate          print the projected volume and exit
  --patients <n>      override GEN_PATIENT_COUNT
  --days <n>          override GEN_DAYS
  --end-date <date>   override GEN_END_DATE (YYYY-MM-DD)
  --seed <n>          override GEN_SEED
  --out <dir>         override GEN_OUTPUT_DIR
  --metrics <file>    override GEN_METRICS_CONFIG
  --writers <file>    override GEN_WRITERS_CONFIG
  --budget <n>        override GEN_MAX_OBSERVATIONS; refuse to exceed it
  --devices <file>    add device cases, MedicationAdministrations, updates and
                      deletes (see config/devices.json)
  --run-id <id>       id prefix for a --devices run (default: from the clock)
  --no-gzip           write plain .ndjson
  --quiet             suppress per-patient progress
  -y, --yes           skip the confirmation prompt for large volumes
  -h, --help          show this message
`;

function readInteger(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new ConfigError(`${flag} must be an integer, got ${JSON.stringify(raw)}`);
  return value;
}

function applyOverrides(config: AppConfig, values: Record<string, unknown>): void {
  const { generation } = config;
  const patients = readInteger(values["patients"] as string | undefined, "--patients");
  if (patients !== undefined) generation.patientCount = patients;
  const days = readInteger(values["days"] as string | undefined, "--days");
  if (days !== undefined) generation.days = days;
  const seed = readInteger(values["seed"] as string | undefined, "--seed");
  if (seed !== undefined) generation.seed = seed;
  const endDate = values["end-date"] as string | undefined;
  if (endDate !== undefined) generation.endDateMs = parseIsoDate(endDate);
  const out = values["out"] as string | undefined;
  if (out !== undefined) generation.outputDir = resolve(process.cwd(), out);
  const metrics = values["metrics"] as string | undefined;
  if (metrics !== undefined) generation.metricsConfig = resolve(process.cwd(), metrics);
  const writers = values["writers"] as string | undefined;
  if (writers !== undefined) generation.writersConfig = resolve(process.cwd(), writers);
  const budget = readInteger(values["budget"] as string | undefined, "--budget");
  if (budget !== undefined) generation.maxObservations = budget;
  if (values["no-gzip"] === true) generation.gzip = false;

  if (generation.days < 1) throw new ConfigError("--days must be at least 1");
  if (generation.patientCount < 1) throw new ConfigError("--patients must be at least 1");
}

function printEstimate(config: AppConfig, projection: Estimate): void {
  const { generation } = config;
  const cohorts = Object.entries(projection.cohorts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${count} ${name}`)
    .join(", ");

  console.log();
  console.log(`Window       ${windowLabel(generation)}  (${generation.days} days)`);
  console.log(`Patients     ${generation.patientCount}`);
  console.log(`Seed         ${generation.seed}`);
  console.log(`Cohorts      ${cohorts}`);
  console.log();

  const header =
    "METRIC".padEnd(27) +
    "CADENCE".padEnd(26) +
    "PTS".padStart(5) +
    "PER PATIENT".padStart(13) +
    "OBSERVATIONS".padStart(14);
  console.log(header);
  console.log("-".repeat(header.length));
  for (const row of projection.rows) {
    console.log(
      row.metric.padEnd(27) +
        row.cadence.padEnd(26) +
        String(row.patients).padStart(5) +
        Math.round(row.perPatient).toLocaleString("en-US").padStart(13) +
        Math.round(row.total).toLocaleString("en-US").padStart(14),
    );
  }
  console.log("-".repeat(header.length));
  console.log("TOTAL".padEnd(71) + Math.round(projection.total).toLocaleString("en-US").padStart(14));

  const approxMb = (projection.total * 900) / 1_048_576;
  console.log();
  console.log(
    `Roughly ${Math.round(approxMb).toLocaleString("en-US")} MB of NDJSON uncompressed, ` +
      `${Math.round(approxMb / 12).toLocaleString("en-US")} MB gzipped.`,
  );

  const budget = generation.maxObservations;
  if (budget > 0) {
    const total = Math.round(projection.total);
    const headroom = budget - total;
    if (headroom >= 0) {
      console.log(
        `Budget       ${budget.toLocaleString("en-US")} observations, ` +
          `${headroom.toLocaleString("en-US")} to spare.`,
      );
    } else {
      console.log(
        `Budget       ${budget.toLocaleString("en-US")} observations, ` +
          `OVER BY ${Math.abs(headroom).toLocaleString("en-US")} ` +
          `(${(total / budget).toFixed(1)}x capacity).`,
      );
    }
  }
  console.log();
}


/**
 * Projected writer shares, accounting for pins.
 *
 * A pinned metric's whole volume goes to one writer, so weights only govern the
 * remainder. Pinning something as large as CGM moves its writer's real share far
 * above its weight -- showing both here means that is visible before generating
 * rather than discovered in the output.
 */
function printWriters(document: WritersDocument, projection: Estimate): void {
  const picker = new WriterPicker(document);
  const totalWeight = document.writers.reduce((sum, writer) => sum + writer.weight, 0);

  const pinnedTotals = new Array<number>(document.writers.length).fill(0);
  let unpinned = 0;
  for (const row of projection.rows) {
    const index = document.pinnedByMetric[row.metric];
    if (index === undefined) unpinned += row.total;
    else pinnedTotals[index] = (pinnedTotals[index] ?? 0) + row.total;
  }
  const total = unpinned + pinnedTotals.reduce((sum, value) => sum + value, 0);

  console.log(`Writers      scope "${document.scope}", ${picker.writers.length} apps`);
  const header =
    "  " + "WRITER".padEnd(28) + "WEIGHT".padStart(8) + "PROJECTED".padStart(11) + "  PINNED";
  console.log(header);
  for (const [index, writer] of document.writers.entries()) {
    const pinnedHere = pinnedTotals[index] ?? 0;
    const projected = pinnedHere + (unpinned * writer.weight) / totalWeight;
    const pins = Object.entries(document.pinnedByMetric)
      .filter(([, target]) => target === index)
      .map(([metric]) => metric);
    console.log(
      "  " +
        writer.display.padEnd(28) +
        `${((writer.weight / totalWeight) * 100).toFixed(1)}%`.padStart(8) +
        `${total === 0 ? 0 : ((projected / total) * 100).toFixed(1)}%`.padStart(11) +
        (pins.length > 0 ? `  ${pins.join(", ")}` : ""),
    );
  }
  console.log();
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: OPTIONS, allowPositionals: false });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const config = loadConfig();
  applyOverrides(config, values as Record<string, unknown>);
  const document = loadMetricsDocument(config.generation.metricsConfig);
  const writersDocument = loadWritersDocument(config.generation.writersConfig);

  const projection = estimate(config.generation, document);
  printEstimate(config, projection);

  printWriters(writersDocument, projection);

  if (values.estimate) return 0;

  const budget = config.generation.maxObservations;
  if (budget > 0 && projection.total > budget && !values.yes) {
    console.error(
      `refusing to generate ${Math.round(projection.total).toLocaleString("en-US")} observations ` +
        `against a budget of ${budget.toLocaleString("en-US")}.`,
    );
    console.error(
      "Lower --days or --patients, use a sparser profile " +
        "(--metrics config/metrics.compact.json), or pass -y to override.",
    );
    return 1;
  }

  if (projection.total > CONFIRM_THRESHOLD && !values.yes) {
    const total = Math.round(projection.total).toLocaleString("en-US");
    if (!(await confirm(`Generate ${total} observations into ${config.generation.outputDir}?`))) {
      console.log("cancelled (pass -y to skip this prompt)");
      return 1;
    }
  }

  console.log(`Writing to ${config.generation.outputDir}`);
  const options: GenerateOptions = {};
  if (!values.quiet) {
    options.onPatient = (profile, observations) => {
      console.log(
        `  ${profile.patientId}  ${profile.cohort.padEnd(24)}` +
          `${observations.toLocaleString("en-US").padStart(9)} observations`,
      );
    };
  }
  if (values.devices !== undefined) {
    // New ids each run, so every resource is a create in the change journal.
    const runId = values["run-id"] ?? `d${Math.floor(Date.now() / 1000).toString(36)}`;
    if (!/^[A-Za-z0-9]{1,10}$/.test(runId)) throw new ConfigError("--run-id must be 1-10 letters or digits");
    options.devices = { document: loadDevicesDocument(resolve(process.cwd(), values.devices)), runId };
  } else if (values["run-id"] !== undefined) {
    throw new ConfigError("--run-id only applies with --devices");
  }
  const manifest = await generate(config, document, writersDocument, options);

  console.log();
  console.log(
    `Done in ${manifest.elapsedSeconds}s: ` +
      `${manifest.counts.patients.toLocaleString("en-US")} patients, ` +
      `${manifest.counts.conditions.toLocaleString("en-US")} conditions, ` +
      `${manifest.counts.observations.toLocaleString("en-US")} observations`,
  );
  console.log(`Start date   ${formatIsoDate(startDateMs(config.generation))}`);
  console.log(`Manifest     ${config.generation.outputDir}/manifest.json`);
  if (manifest.devices) {
    console.log(
      `Devices      run ${manifest.devices.runId}, ` +
        `${manifest.devices.medications.toLocaleString("en-US")} medication administrations`,
    );
    console.log(`Expected     ${config.generation.outputDir}/${manifest.devices.expectedFile}`);
    if (manifest.devices.uncoveredCases.length > 0) {
      console.log(`NOT COVERED  ${manifest.devices.uncoveredCases.join(", ")}`);
    }
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  if (
    error instanceof ConfigError ||
    error instanceof DevicesConfigError ||
    error instanceof MetricsConfigError ||
    error instanceof WritersConfigError
  ) {
    console.error(`configuration error: ${error.message}`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}
