/**
 * Device cases: which device elements each resource carries, which resources are
 * later updated or deleted, and what a correct count of the result is.
 *
 * Only used with `--devices`; without it nothing here runs and the generated data
 * is unchanged.
 *
 * Each case in config/devices.json states its payload and, separately, its
 * expected outcome. The tally is built from the expected outcome alone and never
 * by reading the payload back, so a query that parses the payload can be checked
 * against it.
 */
import { readFileSync } from "node:fs";

import type { FhirResource } from "./fhir.ts";
import { Rng, hashString } from "./rng.ts";

const ROLES = [
  "data-source",
  "validic-source-type",
  "personal-healthcare-app",
  "gen-purpose-software-platform",
  "gen-purpose-hardware-platform",
  "personal-healthcare-device",
] as const;

const NOTE_ROLE = "legacy-note";
/** The deprecated role-less extension: a device, but only when no role extension is present. */
const LEGACY_EXTENSION_ROLE = "legacy-extension";
const DEPRECATED_EXTENSION = "va-pghd-observation-deviceDefinition-extension-v1.0";

export interface DeviceCase {
  key: string;
  weight: number;
  /** [role, device alias] pairs, in document order. */
  extensions?: Array<[string, string]>;
  /** Device alias carried by the deprecated role-less extension. */
  deprecatedExtension?: string;
  /** Annotation texts, in document order. */
  notes?: string[];
  /** Role (or "legacy-extension") -> device alias, or "legacy-note" -> the expected device value. */
  expect: Record<string, string>;
  /** Roles that name more than one distinct device. */
  conflicts?: string[];
}

export interface DevicesDocument {
  extensionUrlBase: string;
  legacyPatientShare: number;
  updateShare: number;
  deleteShare: number;
  medicationsPerCurrentPatient: number;
  deviceDefinitions: Record<string, string>;
  current: DeviceCase[];
  legacy: DeviceCase[];
  medication: DeviceCase[];
}

export class DevicesConfigError extends Error {
  override name = "DevicesConfigError";
}

function fail(where: string, message: string): never {
  throw new DevicesConfigError(`${where}: ${message}`);
}

export function parseDevicesDocument(raw: unknown): DevicesDocument {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("devices config", "expected an object");
  const document = raw as DevicesDocument;

  if (typeof document.extensionUrlBase !== "string") fail("extensionUrlBase", "expected a string");
  for (const key of ["legacyPatientShare", "updateShare", "deleteShare"] as const) {
    const value = document[key];
    if (typeof value !== "number" || value < 0 || value > 1) fail(key, "expected a number from 0 to 1");
  }
  if (document.updateShare + document.deleteShare > 1) fail("updateShare", "updateShare + deleteShare exceeds 1");
  if (!Number.isInteger(document.medicationsPerCurrentPatient) || document.medicationsPerCurrentPatient < 0) {
    fail("medicationsPerCurrentPatient", "expected a non-negative integer");
  }

  const aliases = document.deviceDefinitions ?? {};
  const knownAlias = (alias: string, where: string): void => {
    if (aliases[alias] === undefined) fail(where, `unknown device alias ${JSON.stringify(alias)}`);
  };
  const knownRole = (role: string, where: string, extra: readonly string[] = []): void => {
    if (![...ROLES, ...extra].includes(role as never)) fail(where, `unknown role ${JSON.stringify(role)}`);
  };

  for (const group of ["current", "legacy", "medication"] as const) {
    const cases = document[group];
    if (!Array.isArray(cases) || cases.length === 0) fail(group, "expected a non-empty array");
    for (const [index, entry] of cases.entries()) {
      const where = `${group}[${index}]`;
      if (!Number.isInteger(entry.weight) || entry.weight < 1) fail(`${where}.weight`, "expected a positive integer");
      if (typeof entry.expect !== "object" || entry.expect === null) fail(`${where}.expect`, "expected an object");
      for (const [role, alias] of entry.extensions ?? []) {
        knownRole(role, `${where}.extensions`);
        knownAlias(alias, `${where}.extensions`);
      }
      if (entry.deprecatedExtension !== undefined) knownAlias(entry.deprecatedExtension, `${where}.deprecatedExtension`);
      for (const [role, value] of Object.entries(entry.expect)) {
        if (role === NOTE_ROLE) continue;
        knownRole(role, `${where}.expect`, [LEGACY_EXTENSION_ROLE]);
        knownAlias(value, `${where}.expect`);
      }
      for (const role of entry.conflicts ?? []) knownRole(role, `${where}.conflicts`, [LEGACY_EXTENSION_ROLE]);
    }
  }
  return document;
}

export function loadDevicesDocument(path: string): DevicesDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new DevicesConfigError(`${path}: ${(error as Error).message}`);
  }
  return parseDevicesDocument(raw);
}

/** What happens to a resource after it is created. */
export type Change = "none" | "update" | "delete";

interface Counts {
  patients: Set<string>;
  observationCreates: number;
  observationUpdates: number;
  medicationAdministrationCreates: number;
  medicationAdministrationUpdates: number;
  conflictCount: number;
}

function emptyCounts(): Counts {
  return {
    patients: new Set(),
    observationCreates: 0,
    observationUpdates: 0,
    medicationAdministrationCreates: 0,
    medicationAdministrationUpdates: 0,
    conflictCount: 0,
  };
}

export class DevicePlanner {
  #document: DevicesDocument;
  #cycles: Record<"current" | "legacy" | "medication", DeviceCase[]>;
  #cursors = { current: 0, legacy: 0, medication: 0 };
  #seed: number;
  #changeRng: Rng;
  #rows = new Map<string, Counts>();
  #total = emptyCounts();
  #deletes = { observationDeletes: 0, medicationAdministrationDeletes: 0 };
  #caseCounts: Record<string, number> = {};

  constructor(document: DevicesDocument, seed: number) {
    this.#document = document;
    this.#seed = seed;
    this.#changeRng = new Rng((seed ^ hashString("device-changes")) >>> 0);
    const cycle = (cases: DeviceCase[]): DeviceCase[] =>
      cases.flatMap((entry) => new Array<DeviceCase>(entry.weight).fill(entry));
    this.#cycles = {
      current: cycle(document.current),
      legacy: cycle(document.legacy),
      medication: cycle(document.medication),
    };
  }

  get medicationsPerCurrentPatient(): number {
    return this.#document.medicationsPerCurrentPatient;
  }

  /**
   * A patient runs either current or legacy software for the whole dataset, so
   * no patient sends both role extensions and note-only Observations.
   */
  softwareOf(patientId: string): "current" | "legacy" {
    const rng = new Rng((this.#seed ^ hashString(`software:${patientId}`)) >>> 0);
    return rng.next() < this.#document.legacyPatientShare ? "legacy" : "current";
  }

  /**
   * Adds the next case's device elements to a newly built resource, decides
   * whether it is later updated or deleted, and records the expected counts.
   */
  apply(resource: FhirResource, patientId: string): Change {
    const group =
      resource.resourceType === "MedicationAdministration" ? "medication" : this.softwareOf(patientId);
    const cycle = this.#cycles[group];
    const entry = cycle[this.#cursors[group]++ % cycle.length] as DeviceCase;
    this.#caseCounts[`${group}/${entry.key}`] = (this.#caseCounts[`${group}/${entry.key}`] ?? 0) + 1;

    const extension = (entry.extensions ?? []).map(([role, alias]) =>
      this.#reference(`deviceDefinition-${role}-extension-v1.0`, alias),
    );
    if (entry.deprecatedExtension !== undefined) {
      extension.push(this.#reference(DEPRECATED_EXTENSION, entry.deprecatedExtension));
    }
    if (extension.length > 0) resource["extension"] = extension;
    if (entry.notes) resource["note"] = entry.notes.map((text) => ({ text }));

    const draw = this.#changeRng.next();
    const { deleteShare, updateShare } = this.#document;
    const change: Change = draw < deleteShare ? "delete" : draw < deleteShare + updateShare ? "update" : "none";

    this.#record(resource.resourceType, patientId, entry, change);
    return change;
  }

  #reference(name: string, alias: string): { url: string; valueReference: { reference: string } } {
    return {
      url: `${this.#document.extensionUrlBase}${name}`,
      valueReference: { reference: `DeviceDefinition/${this.#document.deviceDefinitions[alias]}` },
    };
  }

  #record(resourceType: string, patientId: string, entry: DeviceCase, change: Change): void {
    const medication = resourceType === "MedicationAdministration";
    const prefix = medication ? "medicationAdministration" : "observation";

    // Every create counts, and so does every update. A delete has no payload in
    // the journal, so it reaches only the day total.
    const count = (counts: Counts, conflict: boolean): void => {
      counts.patients.add(patientId);
      const writes = change === "update" ? 2 : 1;
      counts[`${prefix}Creates`] += 1;
      if (change === "update") counts[`${prefix}Updates`] += 1;
      if (conflict) counts.conflictCount += writes;
    };

    for (const [role, expected] of Object.entries(entry.expect)) {
      const device = role === NOTE_ROLE ? expected : (this.#document.deviceDefinitions[expected] as string);
      const key = JSON.stringify([role, device]);
      let counts = this.#rows.get(key);
      if (counts === undefined) this.#rows.set(key, (counts = emptyCounts()));
      count(counts, entry.conflicts?.includes(role) ?? false);
    }

    // Conflicts belong to a role's row, not to the day total.
    count(this.#total, false);
    if (change === "delete") this.#deletes[`${prefix}Deletes`] += 1;
  }

  /** Expected counts for the journal day the load lands on. */
  expected(): Record<string, unknown> {
    const shape = ({ patients, ...counts }: Counts) => ({ patientCount: patients.size, ...counts });
    const rows = [...this.#rows]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, counts]) => {
        const [deviceRole, device] = JSON.parse(key) as [string, string];
        return { deviceRole, device, ...shape(counts) };
      });
    const { conflictCount: _unused, ...total } = shape(this.#total);
    return { rows, total: { ...total, ...this.#deletes } };
  }

  caseCounts(): Record<string, number> {
    return Object.fromEntries(Object.entries(this.#caseCounts).sort(([a], [b]) => a.localeCompare(b)));
  }

  /** Cases that no resource received: the dataset is too small to cover them. */
  uncovered(): string[] {
    return (["current", "legacy", "medication"] as const).flatMap((group) =>
      this.#document[group]
        .map((entry) => `${group}/${entry.key}`)
        .filter((key) => this.#caseCounts[key] === undefined),
    );
  }
}
