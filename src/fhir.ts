/**
 * FHIR R4 resource builders.
 *
 * Every resource carries the HL7 `HTEST` security label, which is the standard
 * way to say "this is test data, not a record about a real person". Do not strip it.
 *
 * Resources also carry a `meta.tag` naming the app or service that wrote them.
 * See writers.ts and config/writers.json.
 */
import type { ComponentDefinition, MetricDefinition, ReferenceRange, Unit } from "./metrics.ts";
import type { Profile } from "./profiles.ts";
import type { Writer, WritersDocument } from "./writers.ts";

export const LOINC = "http://loinc.org";
export const SNOMED = "http://snomed.info/sct";
export const UCUM = "http://unitsofmeasure.org";
export const OBSERVATION_CATEGORY = "http://terminology.hl7.org/CodeSystem/observation-category";
export const INTERPRETATION = "http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation";
export const IDENTIFIER_ROOT = "urn:fhir-load";

const SECURITY = [
  {
    system: "http://terminology.hl7.org/CodeSystem/v3-ActReason",
    code: "HTEST",
    display: "test health data",
  },
];
const SOURCE_TAG = {
  system: `${IDENTIFIER_ROOT}:source`,
  code: "fhir-load",
  display: "fhir-load generator",
};

/** Meta with the generator tag only, used when no writers are configured. */
const META: ResourceMeta = { security: SECURITY, tag: [SOURCE_TAG] };

export interface ResourceMeta {
  security: Array<{ system: string; code: string; display: string }>;
  tag: Array<{ system: string; code: string; display: string }>;
}

/**
 * One `meta` object per writer, built once and shared across every resource that
 * writer produces. There are only a handful of writers and the object is treated
 * as immutable, so this avoids allocating a fresh meta for each of what may be
 * hundreds of thousands of resources.
 */
export function buildMetaByWriter(document: WritersDocument): ResourceMeta[] {
  return document.writers.map((writer: Writer) => ({
    security: SECURITY,
    tag: [SOURCE_TAG, { system: document.system, code: writer.code, display: writer.display }],
  }));
}

export { META as DEFAULT_META };

const CATEGORY_DISPLAY: Record<string, string> = {
  "vital-signs": "Vital Signs",
  laboratory: "Laboratory",
  activity: "Activity",
  survey: "Survey",
  exam: "Exam",
  procedure: "Procedure",
  "social-history": "Social History",
};

const COHORT_CONDITIONS: Record<string, { code: string; display: string }> = {
  hypertension: { code: "59621000", display: "Essential hypertension" },
  t2_diabetes: { code: "44054006", display: "Type 2 diabetes mellitus" },
  t1_diabetes: { code: "46635009", display: "Type 1 diabetes mellitus" },
  chf_remote_monitored: { code: "42343007", display: "Congestive heart failure" },
  copd: { code: "13645005", display: "Chronic obstructive lung disease" },
};

const STREETS = [
  "Alder Way", "Birchwood Ln", "Cedar Hollow Rd", "Dogwood Ct", "Elmspring Dr",
  "Foxglove Pl", "Grasslea Ave", "Hawthorn Row", "Ivybank St", "Junegrass Trl",
] as const;

const CITIES = [
  { city: "Aberdene", state: "OH", postalCode: "45011" },
  { city: "Brookvale", state: "PA", postalCode: "15206" },
  { city: "Calder Springs", state: "TX", postalCode: "78745" },
  { city: "Dunmoor", state: "NC", postalCode: "27604" },
  { city: "Easthaven", state: "MI", postalCode: "48226" },
  { city: "Fairmount Glen", state: "WA", postalCode: "98052" },
] as const;

export interface FhirResource {
  resourceType: string;
  id: string;
  [key: string]: unknown;
}

function quantity(value: number, unit: Unit): Record<string, unknown> {
  return { value, unit: unit.text, system: UCUM, code: unit.code };
}

function interpretationOf(value: number, range: ReferenceRange | undefined): unknown[] | undefined {
  if (range === undefined) return undefined;
  let code = "N";
  let display = "Normal";
  if (range.low !== undefined && value < range.low) {
    code = "L";
    display = "Low";
  } else if (range.high !== undefined && value > range.high) {
    code = "H";
    display = "High";
  }
  return [{ coding: [{ system: INTERPRETATION, code, display }] }];
}

function referenceRangeOf(range: ReferenceRange | undefined, unit: Unit): unknown[] | undefined {
  if (range === undefined) return undefined;
  const entry: Record<string, unknown> = {};
  if (range.low !== undefined) entry["low"] = quantity(range.low, unit);
  if (range.high !== undefined) entry["high"] = quantity(range.high, unit);
  return Object.keys(entry).length > 0 ? [entry] : undefined;
}

export function categoryConcept(code: string): Record<string, unknown> {
  return { coding: [{ system: OBSERVATION_CATEGORY, code, display: CATEGORY_DISPLAY[code] ?? code }] };
}

export function buildPatient(profile: Profile, meta: ResourceMeta = META): FhirResource {
  const addressSeed = profile.seed % 977;
  const street = STREETS[addressSeed % STREETS.length] as string;
  const place = CITIES[Math.floor(addressSeed / 7) % CITIES.length] as (typeof CITIES)[number];

  return {
    resourceType: "Patient",
    id: profile.patientId,
    meta,
    identifier: [
      {
        use: "usual",
        type: {
          coding: [
            {
              system: "http://terminology.hl7.org/CodeSystem/v2-0203",
              code: "MR",
              display: "Medical Record Number",
            },
          ],
        },
        system: `${IDENTIFIER_ROOT}:mrn`,
        value: `FL${String(profile.index).padStart(6, "0")}`,
      },
    ],
    active: true,
    name: [{ use: "official", family: profile.family, given: [profile.given] }],
    telecom: [{ system: "phone", value: `555-01${String(profile.index % 100).padStart(2, "0")}`, use: "mobile" }],
    gender: profile.gender,
    birthDate: profile.birthDate,
    address: [
      {
        use: "home",
        line: [`${100 + (addressSeed % 880)} ${street}`],
        city: place.city,
        state: place.state,
        postalCode: place.postalCode,
        country: "US",
      },
    ],
  };
}

export function buildCondition(
  profile: Profile,
  onsetDate: string,
  meta: ResourceMeta = META,
): FhirResource | null {
  const entry = COHORT_CONDITIONS[profile.cohort];
  if (entry === undefined) return null;

  return {
    resourceType: "Condition",
    id: `fl-condition-${String(profile.index).padStart(4, "0")}`,
    meta,
    clinicalStatus: {
      coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-clinical", code: "active" }],
    },
    verificationStatus: {
      coding: [{ system: "http://terminology.hl7.org/CodeSystem/condition-ver-status", code: "confirmed" }],
    },
    category: [
      {
        coding: [
          {
            system: "http://terminology.hl7.org/CodeSystem/condition-category",
            code: "problem-list-item",
            display: "Problem List Item",
          },
        ],
      },
    ],
    code: { coding: [{ system: SNOMED, code: entry.code, display: entry.display }], text: entry.display },
    subject: { reference: `Patient/${profile.patientId}`, display: profile.fullName },
    onsetDateTime: onsetDate,
  };
}

function buildComponent(definition: ComponentDefinition, value: number): Record<string, unknown> {
  const component: Record<string, unknown> = {
    code: { coding: [{ system: LOINC, code: definition.code, display: definition.display }] },
    valueQuantity: quantity(value, definition.unit),
  };
  const interpretation = interpretationOf(value, definition.referenceRange);
  if (interpretation) component["interpretation"] = interpretation;
  const ranges = referenceRangeOf(definition.referenceRange, definition.unit);
  if (ranges) component["referenceRange"] = ranges;
  return component;
}

/** Observation.effective[x]: either an instant or an interval. */
export type Effective =
  | { kind: "dateTime"; value: string }
  | { kind: "period"; start: string; end: string };

export function buildObservation(
  observationId: string,
  profile: Profile,
  metric: MetricDefinition,
  effective: Effective,
  issued: string,
  values: readonly number[],
  meta: ResourceMeta = META,
): FhirResource {
  const resource: FhirResource = {
    resourceType: "Observation",
    id: observationId,
    meta,
    identifier: [{ system: `${IDENTIFIER_ROOT}:observation`, value: observationId }],
    status: "final",
    category: [categoryConcept(metric.category)],
    code: {
      coding: [{ system: LOINC, code: metric.code.code, display: metric.code.display }],
      text: metric.label,
    },
    subject: { reference: `Patient/${profile.patientId}`, display: profile.fullName },
    issued,
  };

  if (effective.kind === "period") {
    resource["effectivePeriod"] = { start: effective.start, end: effective.end };
  } else {
    resource["effectiveDateTime"] = effective.value;
  }

  if (metric.components) {
    resource["component"] = metric.components.map((definition, index) =>
      buildComponent(definition, values[index] ?? 0),
    );
  } else {
    const unit = metric.unit as Unit;
    const value = values[0] ?? 0;
    resource["valueQuantity"] = quantity(value, unit);
    const interpretation = interpretationOf(value, metric.referenceRange);
    if (interpretation) resource["interpretation"] = interpretation;
    const ranges = referenceRangeOf(metric.referenceRange, unit);
    if (ranges) resource["referenceRange"] = ranges;
  }

  return resource;
}

export function buildMedicationAdministration(
  id: string,
  profile: Profile,
  effective: string,
  meta: ResourceMeta = META,
): FhirResource {
  return {
    resourceType: "MedicationAdministration",
    id,
    meta,
    identifier: [{ system: `${IDENTIFIER_ROOT}:medication-administration`, value: id }],
    status: "completed",
    medicationCodeableConcept: { text: "Synthetic test medication" },
    subject: { reference: `Patient/${profile.patientId}`, display: profile.fullName },
    effectiveDateTime: effective,
  };
}
