#!/usr/bin/env node
/**
 * Structural and statistical check over a generated dataset.
 *
 *   node src/cli/validate.ts [--input <dir>]
 *
 * Verifies FHIR id syntax, dateTime format, resource references, id uniqueness,
 * and per-stream time ordering, then prints observed value ranges per LOINC code
 * so an implausible model change is visible before anything is loaded.
 */
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { loadConfig } from "../config.ts";
import type { FhirResource } from "../fhir.ts";
import { readNdjson } from "../ndjson.ts";

const ID_PATTERN = /^[A-Za-z0-9\-.]{1,64}$/;
const DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}([+-]\d{2}:\d{2}|Z)$/;
const MAX_REPORTED_ERRORS = 12;

interface Stat {
  n: number;
  min: number;
  max: number;
  sum: number;
}

function record(stats: Map<string, Stat>, key: string, value: number): void {
  const existing = stats.get(key);
  if (existing === undefined) {
    stats.set(key, { n: 1, min: value, max: value, sum: value });
    return;
  }
  existing.n += 1;
  existing.sum += value;
  if (value < existing.min) existing.min = value;
  if (value > existing.max) existing.max = value;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { input: { type: "string" } }, allowPositionals: false });
  const config = loadConfig();
  const inputDir = values.input === undefined ? config.generation.outputDir : resolve(process.cwd(), values.input);

  if (!existsSync(inputDir)) {
    console.error(`error: input directory not found: ${inputDir}`);
    return 2;
  }

  const writerCounts = new Map<string, { code: string; n: number }>();
  let untagged = 0;

  const WRITER_SYSTEM_HINT = "wiki.mobilehealth.va.gov";
  const creditWriter = (resource: FhirResource): void => {
    const meta = resource["meta"] as
      | { tag?: Array<{ system?: string; code?: string; display?: string }> }
      | undefined;
    const tag = meta?.tag?.find((entry) => (entry.system ?? "").includes(WRITER_SYSTEM_HINT));
    if (tag === undefined || tag.code === undefined) {
      untagged += 1;
      return;
    }
    const key = tag.display ?? tag.code;
    const existing = writerCounts.get(key);
    if (existing === undefined) writerCounts.set(key, { code: tag.code, n: 1 });
    else existing.n += 1;
  };

  const errors: string[] = [];
  const note = (message: string): void => {
    if (errors.length < 5000) errors.push(message);
  };

  const entries = await readdir(inputDir);
  const patientFile = entries.find((name) => name.startsWith("patients.ndjson"));
  const conditionFile = entries.find((name) => name.startsWith("conditions.ndjson"));
  if (patientFile === undefined) {
    console.error(`error: no patients.ndjson in ${inputDir}`);
    return 2;
  }

  const patientIds = new Set<string>();
  for await (const resource of readNdjson<FhirResource>(join(inputDir, patientFile))) {
    if (resource.resourceType !== "Patient") note(`unexpected resourceType ${resource.resourceType}`);
    if (!ID_PATTERN.test(resource.id)) note(`bad Patient id ${resource.id}`);
    const meta = resource["meta"] as { security?: Array<{ code?: string }> } | undefined;
    if (meta?.security?.[0]?.code !== "HTEST") note(`missing HTEST label on ${resource.id}`);
    creditWriter(resource);
    patientIds.add(resource.id);
  }

  let conditionCount = 0;
  if (conditionFile !== undefined) {
    for await (const resource of readNdjson<FhirResource>(join(inputDir, conditionFile))) {
      const subject = (resource["subject"] as { reference?: string } | undefined)?.reference ?? "";
      if (!patientIds.has(subject.replace("Patient/", ""))) note(`dangling Condition subject ${subject}`);
      creditWriter(resource);
      conditionCount += 1;
    }
  }

  const stats = new Map<string, Stat>();
  const seenIds = new Set<string>();
  let duplicates = 0;
  let danglingSubjects = 0;
  let observations = 0;
  let instants = 0;
  let periods = 0;

  const observationsDir = join(inputDir, "observations");
  const observationFiles = existsSync(observationsDir)
    ? (await readdir(observationsDir)).filter((name) => name.includes(".ndjson")).sort()
    : [];

  for (const name of observationFiles) {
    const lastEffective = new Map<string, string>();
    const lastPeriodEnd = new Map<string, string>();
    for await (const resource of readNdjson<FhirResource>(join(observationsDir, name))) {
      observations += 1;
      creditWriter(resource);
      if (resource.resourceType !== "Observation") note(`unexpected resourceType ${resource.resourceType}`);
      if (!ID_PATTERN.test(resource.id)) note(`bad Observation id ${resource.id}`);
      if (seenIds.has(resource.id)) duplicates += 1;
      seenIds.add(resource.id);
      if (resource["status"] !== "final") note(`unexpected status on ${resource.id}`);

      // effective[x] is either an instant or an interval; exactly one must be present.
      const dateTime = resource["effectiveDateTime"] as string | undefined;
      const period = resource["effectivePeriod"] as { start?: string; end?: string } | undefined;
      let effective: string;
      if (dateTime !== undefined && period !== undefined) {
        note(`both effectiveDateTime and effectivePeriod on ${resource.id}`);
        effective = dateTime;
      } else if (period !== undefined) {
        const { start, end } = period;
        if (start === undefined || !DATETIME_PATTERN.test(start)) {
          note(`bad effectivePeriod.start ${start} on ${resource.id}`);
        }
        if (end === undefined || !DATETIME_PATTERN.test(end)) {
          note(`bad effectivePeriod.end ${end} on ${resource.id}`);
        }
        if (start !== undefined && end !== undefined && end < start) {
          note(`effectivePeriod ends before it starts on ${resource.id}`);
        }
        periods += 1;
        effective = start ?? "";
      } else if (dateTime !== undefined) {
        if (!DATETIME_PATTERN.test(dateTime)) note(`bad effectiveDateTime ${dateTime}`);
        instants += 1;
        effective = dateTime;
      } else {
        note(`no effective[x] on ${resource.id}`);
        effective = "";
      }

      const issued = resource["issued"] as string;
      if (!DATETIME_PATTERN.test(issued)) note(`bad issued ${issued}`);

      const subject = (resource["subject"] as { reference?: string } | undefined)?.reference ?? "";
      if (!patientIds.has(subject.replace("Patient/", ""))) danglingSubjects += 1;

      const code = (resource["code"] as { coding: Array<{ code: string }> }).coding[0]?.code ?? "?";
      const components = resource["component"] as Array<Record<string, unknown>> | undefined;
      if (components) {
        for (const component of components) {
          const componentCode = (component["code"] as { coding: Array<{ code: string }> }).coding[0]?.code ?? "?";
          const value = (component["valueQuantity"] as { value: number }).value;
          record(stats, `${code}/${componentCode}`, value);
        }
      } else {
        const quantity = resource["valueQuantity"] as { value: number } | undefined;
        if (quantity === undefined) {
          note(`no value on ${resource.id}`);
        } else {
          record(stats, code, quantity.value);
        }
      }

      // Period bounds are inclusive, so a stream's next period must START AFTER
      // the previous one ended. Abutting at the same instant is an overlap.
      if (period !== undefined && period.start !== undefined && period.end !== undefined) {
        const streamKey = resource.id.slice(0, resource.id.lastIndexOf("-"));
        const previousEnd = lastPeriodEnd.get(streamKey);
        if (previousEnd !== undefined && period.start <= previousEnd) {
          note(
            `overlapping effectivePeriod in ${streamKey}: ` +
              `starts ${period.start}, previous ended ${previousEnd}`,
          );
        }
        lastPeriodEnd.set(streamKey, period.end);
      }

      const stream = resource.id.slice(0, resource.id.lastIndexOf("-"));
      const previous = lastEffective.get(stream);
      if (previous !== undefined && effective < previous) note(`out-of-order effective time in ${stream}`);
      lastEffective.set(stream, effective);
    }
  }

  console.log();
  console.log(`patients            ${patientIds.size.toLocaleString("en-US")}`);
  console.log(`conditions          ${conditionCount.toLocaleString("en-US")}`);
  console.log(`observations        ${observations.toLocaleString("en-US")}`);
  console.log(`duplicate ids       ${duplicates.toLocaleString("en-US")}`);
  console.log(`dangling subjects   ${danglingSubjects.toLocaleString("en-US")}`);
  console.log(`untagged writer     ${untagged.toLocaleString("en-US")}`);
  console.log(`effectiveDateTime   ${instants.toLocaleString("en-US")}`);
  console.log(`effectivePeriod     ${periods.toLocaleString("en-US")}`);
  console.log();

  const totalTagged = [...writerCounts.values()].reduce((sum, entry) => sum + entry.n, 0);
  if (totalTagged > 0) {
    console.log("WRITER".padEnd(30) + "RESOURCES".padStart(12) + "SHARE".padStart(9));
    for (const [display, entry] of [...writerCounts].sort((a, b) => b[1].n - a[1].n)) {
      console.log(
        display.padEnd(30) +
          entry.n.toLocaleString("en-US").padStart(12) +
          `${((entry.n / totalTagged) * 100).toFixed(2)}%`.padStart(9),
      );
    }
    console.log();
  }
  console.log("LOINC".padEnd(22) + "N".padStart(10) + "MIN".padStart(10) + "MEAN".padStart(10) + "MAX".padStart(10));
  for (const [key, stat] of [...stats].sort((a, b) => b[1].n - a[1].n)) {
    console.log(
      key.padEnd(22) +
        stat.n.toLocaleString("en-US").padStart(10) +
        stat.min.toFixed(1).padStart(10) +
        (stat.sum / stat.n).toFixed(1).padStart(10) +
        stat.max.toFixed(1).padStart(10),
    );
  }
  console.log();

  if (errors.length > 0 || duplicates > 0 || danglingSubjects > 0 || untagged > 0) {
    console.log(`FAILED: ${errors.length} structural error(s)`);
    for (const message of errors.slice(0, MAX_REPORTED_ERRORS)) console.log(`   ${message}`);
    return 1;
  }
  console.log("no structural errors");
  return 0;
}

process.exitCode = await main();
