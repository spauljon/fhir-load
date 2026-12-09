# fhir-load

Generates longitudinal synthetic FHIR R4 data — Patients, Conditions, and a dense
Observation history — and loads it into a FHIR server as transaction bundles.

Node 22.18+ and TypeScript, run directly through Node's native type stripping.
No build step, and TypeScript itself is the only dependency (for typechecking).

## Requirements

Node **22.18 or newer**. The CLIs are TypeScript executed through Node's native type
stripping, which is unflagged from 23.6 and was backported to 22.18. No transpiler,
loader, or build step is involved — `ts-node` and `tsx` are unnecessary here.

`.nvmrc` pins a known-good version:

```bash
nvm use
```

On an older Node the `.ts` entry point cannot be parsed at all, and Node reports
`ERR_UNKNOWN_FILE_EXTENSION: Unknown file extension ".ts"`, which says nothing about
the real cause. The npm scripts go through `scripts/run.mjs`, a plain-JavaScript
launcher that loads on any Node, checks the version, and prints the actual problem
first. Running the CLIs directly with `node src/cli/generate.ts` also works and skips
the check.

## Quick start

```bash
npm install
cp .env.example .env      # then edit FHIR_BASE_URL and the auth values
npm run estimate          # project the volume, write nothing
npm run generate
npm run validate
npm run load -- --dry-run
npm run load
```

Every script is also runnable directly, which is easier when passing flags:

```bash
node src/cli/generate.ts --patients 10 --days 30 --no-gzip
```

`--estimate` runs before generation regardless, so the size is always on screen
before anything is written. Above 250,000 projected observations the generator
asks for confirmation unless you pass `-y`.

If your target server has a row budget, set `GEN_MAX_OBSERVATIONS` and start from
`config/metrics.compact.json` — see [Capacity](#capacity).

## Configuration

All configuration is environment-driven. Values resolve in this order: real
environment variables, then `.env` at the repo root (or `$FHIR_LOAD_ENV_FILE`),
then built-in defaults. `.env` is gitignored; `.env.example` is the template.

### Endpoint

| Variable | Default | Notes |
| --- | --- | --- |
| `FHIR_BASE_URL` | `http://localhost:8080/fhir` | Base URL, no trailing slash. Bundles POST here. |
| `FHIR_AUTH_HEADER` | `Authorization` | Header name. Use any name your gateway expects. |
| `FHIR_AUTH_VALUE` | *(empty)* | Full header value, e.g. `Bearer eyJ...`. Empty means no auth header. |
| `FHIR_EXTRA_HEADERS` | *(empty)* | Pipe-separated `Name: value` pairs. |
| `FHIR_CONTENT_TYPE` | `application/fhir+json` | |
| `FHIR_TIMEOUT_SECONDS` | `120` | Per-request. |
| `FHIR_VERIFY_TLS` | `true` | Set false only for a dev server with a self-signed cert. |

Any of these can be overridden per-invocation without touching `.env`:

```bash
FHIR_BASE_URL=https://dev.example.org/fhir npm run load
```

The loader prints the target with the auth value redacted, and prompts for
confirmation before POSTing to anything that is not localhost. `-y` skips it.

### Load behavior

| Variable | Default |
| --- | --- |
| `LOAD_BUNDLE_SIZE` | `200` resources per transaction bundle |
| `LOAD_CONCURRENCY` | `4` bundles in flight |
| `LOAD_MAX_RETRIES` | `3` |
| `LOAD_RETRY_BACKOFF_SECONDS` | `2` (doubles per attempt) |
| `LOAD_MAX_OBSERVATIONS` | `0` — stop after this many Observations; 0 means no cap |

Retries fire on 408, 409, 425, 429, and 5xx, and on connection errors. Anything
else fails the bundle immediately and is reported in the summary; the process
exits non-zero if any bundle failed.

One class of 5xx is deliberately **not** retried: a server reporting exhausted
storage. See [Capacity](#capacity).

### Generation

| Variable | Default |
| --- | --- |
| `GEN_PATIENT_COUNT` | `50` |
| `GEN_DAYS` | `90` |
| `GEN_END_DATE` | today (blank) — last day of the window, inclusive |
| `GEN_SEED` | `20260828` — same seed reproduces the dataset exactly |
| `GEN_OUTPUT_DIR` | `./out` |
| `GEN_METRICS_CONFIG` | `./config/metrics.json` |
| `GEN_WRITERS_CONFIG` | `./config/writers.json` |
| `GEN_MAX_OBSERVATIONS` | `0` — refuse to generate more than this; 0 means no cap |
| `GEN_TIMEZONE_OFFSET` | `+00:00` — fixed offset for all local-time reasoning |
| `GEN_GZIP` | `true` — write `.ndjson.gz`, roughly 12x smaller |

## Capacity

Servers with a fixed row budget — a local Oracle container whose tablespace stops
accepting inserts, a trial-tier database, a disk quota — need the dataset sized to
fit and the loader to fail sensibly when it does not.

### Sizing before you generate

Set `GEN_MAX_OBSERVATIONS` to the server's budget (or pass `--budget`). The estimate
then reports headroom, and generation refuses rather than writing a dataset that
cannot land:

```
Budget       10,000 observations, OVER BY 861,993 (87.2x capacity).

refusing to generate 871,993 observations against a budget of 10,000.
Lower --days or --patients, use a sparser profile
(--metrics config/metrics.compact.json), or pass -y to override.
```

`-y` overrides, for when you intend to generate a large set and load only part of it.

### Choosing a profile

| Profile | Observations | Measured size in HAPI | Use when |
| --- | --- | --- | --- |
| `config/metrics.compact.json` | ~9,000 | ~100 MB | A hard row budget in the low thousands |
| `config/metrics.standard.json` | ~200,000 | ~2.2 GB | Normal headroom; the usual choice |
| `config/metrics.json` | ~872,000 | ~9.4 GB | Full device cadence, on a server with real capacity |

Sizes come from two measured loads against HAPI on Oracle 26ai Free:

| Load | Resources | `USERS` growth | Per resource |
| --- | --- | --- | --- |
| compact | 9,086 | 100 MB | 11.3 KB |
| standard | 201,150 | 2,046 MB | 10.4 KB |

About **10.5 KB per resource**, several times the size of the resource itself, because
the cost is dominated by the `HFJ_SPIDX_*` search-index tables and their indexes rather
than the serialized JSON. The marginal rate barely improved between the two loads, so
one-time extent allocation is not a significant part of it -- extrapolating linearly is
sound. It will still vary with your server's schema and indexing configuration.

**Undo costs twice what the data does.** The same standard load grew `UNDOTBS1` by
**4,210 MB, or 21.4 KB per resource** -- more than double the user data. See
[Undo](#undo) below, because on a large load it, not storage, is the binding constraint.

All three cover the same 50 patients over the same 90 days with all 12 metrics. They
differ only in sampling density, and each documents its reasoning in its `notes` and
per-metric `cadence_note` fields.

`metrics.standard.json` keeps every metric spanning the full window at its real
adherence, and takes the savings only from the two that dominate the row count: CGM
runs at its true 5-minute cadence but on a 7-days-per-month sensor duty cycle, and
wearable heart rate drops from 15-minute to 2-hourly. Everything else is unchanged from
full density.

### Sizing against a byte limit

Row counts are the wrong unit when the constraint is bytes. Load a slice, then measure
what a resource actually costs in your schema:

```sql
-- after loading a known number of Observations
SELECT SUM(bytes)/1024/1024 AS mb
  FROM user_segments
 WHERE segment_name LIKE 'HFJ%';
```

Divide by the count loaded to get bytes per resource, then divide your remaining space
by that. In HAPI the cost is dominated by the `HFJ_SPIDX_*` search-index tables rather
than the serialized resource, so it moves with how many searchable elements each
Observation carries — a two-component blood pressure panel costs more than a single
glucose value.

Two caveats when extrapolating from a first load:

- **A first load pays one-time extent allocation** across every `HFJ_*` table and index.
  Measured, this was worth only about 8% — 11.3 KB/resource on the first load against
  10.4 KB on a 22x larger second one. Not enough to plan around.
- **Undo is not user data, but it needs disk.** See below.

### Undo

Measured on the standard load: 201,150 resources generated **4,210 MB of undo**, 21.4 KB
per resource — twice what the resources themselves cost. `UNDOTBS1` ended up the largest
tablespace in the database.

Undo does not count toward Oracle Free's 12 GB user-data cap, but it does consume real
disk, and datafiles never shrink on their own. Extrapolated to the full-density profile,
`USERS` needs about 8.7 GB (which fits under the cap) while undo needs about 17.8 GB
transiently — so on a constrained host, undo is the binding constraint, not storage.

It grows this way because a fast load finishes well inside `UNDO_RETENTION` (900 s by
default), so every byte generated is still retained, and an uncapped `AUTOEXTEND` datafile
extends rather than recycles. Capping it flips that decision — with the default
`RETENTION NOGUARANTEE`, Oracle overwrites unexpired undo instead of erroring:

```sql
ALTER DATABASE DATAFILE '<undo_datafile>' AUTOEXTEND ON NEXT 128M MAXSIZE 2G;
```

Note that `LOAD_BUNDLE_SIZE` does **not** control this. Smaller transactions hold less
undo open *uncommitted* at any instant, but total undo generated tracks total rows
inserted, and committed undo is retained regardless. Only capping the datafile, lowering
`UNDO_RETENTION`, or spreading the load beyond the retention window changes the peak.

### The compact profile

`config/metrics.compact.json` fits ~9,000 observations for the full 50 patients over
90 days:

```bash
node src/cli/generate.ts --metrics ./config/metrics.compact.json --budget 10000
```

```
METRIC                     CADENCE                     PTS  PER PATIENT  OBSERVATIONS
cgm_glucose                every 15m (1d on/89d off)    15           95         1,418
heart_rate                 every 1h (1d on/89d off)     50           23         1,140
steps_daily                1x/day                       50           20           990
glucose_fingerstick        4x/day                       15           65           972
blood_pressure_home        2x/day                       43           22           929
body_weight                1x/day                       50           18           900
sleep_duration             1x/day                       50           14           675
blood_pressure_ambulatory  every 30m (1d on/89d off)    18           30           541
body_temperature           2x/day                       50           11           540
respiratory_rate           2x/day                        9           45           405
spo2_spot                  1x/day                       50            7           360
spo2_continuous            every 1h (1d on/89d off)      9           22           194
TOTAL                                                                            9,065
```

At roughly 2 observations per patient-day, you cannot have breadth (50 patients ×
90 days), depth (real device cadence), and coverage (every metric) at once. Something
has to give, and this profile chooses **where** it gives rather than thinning
everything uniformly:

- **Self-reported metrics stay spread across all 90 days**, at lower adherence. Weight
  lands roughly every fifth day, which still renders the 90-day trend that matters for
  the heart-failure cohort.
- **Device metrics keep their real cadence inside a one-day `duty_cycle` window.** Each
  diabetic patient gets one full day of 15-minute CGM; each patient gets one day of
  hourly heart rate; the ABPM cohort gets one day at the real 30-minute protocol cadence.
  The intraday shape — meal excursions, nocturnal dip, circadian trough — is present and
  queryable, instead of being flattened into a daily average that misrepresents what the
  device does.

Uniform thinning would have made CGM "one glucose reading per day," which is not a
sparse CGM — it is a fingerstick wearing a CGM's LOINC code.

To trade the other way, shorten the window instead: `--days 14` at full density is
about 135,000 observations, and `--patients 5 --days 14` is about 13,500. Shortening the
window costs you the longitudinal trends; the compact profile keeps them and costs you
intraday resolution instead.

### When the server fills up anyway

Oracle reports a full tablespace as `ORA-01653` inside an `OperationOutcome` on an
HTTP 500. That looks retryable and is not — the next insert fails identically. The
loader recognizes the storage-exhaustion signatures (`ORA-01653/01654/01683/01688/01691/01692`,
`ORA-30036`, `unable to extend`, `no space left on device`, quota errors) and aborts the
entire load on the first one, instead of spending the retry budget on every remaining
bundle:

```
observations     3,934 resources in 0.1s

ABORTED: server reported exhausted storage (ORA-01653) after 3,954 resources
The server is out of storage; retrying would fail identically. Free space or raise the
tablespace quota, then re-run -- the load is idempotent and will not duplicate what landed.
```

Because entries are `PUT` with client-assigned ids, re-running after freeing space
resumes cleanly rather than duplicating what already landed.

Two other things worth setting against a constrained server:

- **`LOAD_BUNDLE_SIZE=50` or lower.** A transaction bundle is all-or-nothing, so the
  bundle that hits the wall is rolled back entirely. Smaller bundles lose less.
- **`LOAD_MAX_OBSERVATIONS`** caps the load independently of what was generated, so you
  can generate a full-density set once and load a slice of it.

### Oracle Database Free

Oracle Database Free (and XE before it) caps **user data at 12 GB**, with 2 GB of RAM and
2 CPU cores. Only user tablespaces count toward it; `SYSTEM`, `SYSAUX`, `UNDO`, and `TEMP`
do not.

At the measured 10.4 KB per resource, `metrics.standard.json` lands near 2.1 GB and is
comfortable. Full density projects to about **8.7 GB**, which does fit under the cap —
but it also implies roughly 17.8 GB of undo during the load, so the practical limit on
Free is disk for undo rather than the edition cap itself.

So an `ORA-01653` after only a few thousand resources is almost certainly **not** the
edition limit. Far more likely the tablespace datafile cannot extend:

```sql
SELECT tablespace_name, file_name, bytes/1024/1024 AS mb,
       maxbytes/1024/1024 AS max_mb, autoextensible
  FROM dba_data_files ORDER BY tablespace_name;
```

`AUTOEXTENSIBLE = NO`, or a `MAX_MB` well below the 12 GB cap, is the usual cause:

```sql
ALTER DATABASE DATAFILE '<file_name>' AUTOEXTEND ON NEXT 128M MAXSIZE 8G;
```

Check the container's disk too, since a datafile cannot extend into space the volume
does not have:

```bash
docker exec <container> df -h /opt/oracle/oradata
```

Worth ruling both out before designing around a row budget — the 2 GB RAM and 2 CPU
limits are the ones that will actually shape a load test on Free.

## Cadence is per metric

`config/metrics.json` defines each metric: its LOINC code, category, units, which
cohorts carry it, and — the part that drives everything — how often the device or
the person actually produces a reading. Each entry carries a `cadence_note`
recording the real-world basis for its default. The file is validated on load, and
errors name the offending path (`metrics.cgm_glucose.cadence.seconds: must be at
least 1`) rather than surfacing later as a bad reading.

Three cadence shapes:

```jsonc
{ "type": "interval", "seconds": 300 }                                 // a device sampling on a clock
{ "type": "episodic", "at_hours": [7, 12, 18], "jitter_minutes": 50 }  // a person taking readings
{ "type": "daily", "at_hour": 7, "jitter_minutes": 45 }                // one summary per day
```

Modifiers that keep the volume honest:

- `adherence` — probability a scheduled reading actually happens. Home BP sits at
  0.68 because that is what real telemonitoring adherence looks like.
- `gaps` — device-offline windows (charging, sensor changes, not worn), given as
  `starts_per_30d` and a `duration_hours` range.
- `duty_cycle` — `days_on` / `days_off`, for hardware worn intermittently. Ambulatory
  BP uses 2 days on, 26 off, because that is how ABPM is actually prescribed.

### On sampling rates

Two corrections to the rates in the original brief, both reflected in the defaults:

- **Glucose is not every 15 seconds.** Dexcom G6/G7 and FreeStyle Libre 3 publish one
  reading every **5 minutes**; Libre 2 historical data is every 15 minutes. Nothing
  clinical or consumer-grade samples glucose at 15 s. Default is `300`.
- **5-minute blood pressure is ambulatory/ICU cadence, not home cuff.** Home BP is
  1–2 readings per day. Both exist here as separate metrics: `blood_pressure_home`
  (episodic, 2×/day) and `blood_pressure_ambulatory` (5-minute interval on an ABPM
  duty cycle). They share the same LOINC panel, so a query for `85354-9` returns both.

Neither is enforced. Set `"seconds": 15` on `cgm_glucose` and you get 5,760 readings
per patient-day — run `npm run estimate` first, because for 15 diabetic patients over
90 days that is 7.8 million observations from one metric.

Current defaults, 50 patients over 90 days:

```
METRIC                     CADENCE                     PTS  PER PATIENT  OBSERVATIONS
heart_rate                 every 15m                    50        8,046       402,278
cgm_glucose                every 5m                     15       25,123       376,851
spo2_continuous            every 30m                     9        3,737        33,631
blood_pressure_ambulatory  every 5m (2d on/26d off)     18        1,740        31,326
blood_pressure_home        2x/day                       43          122         5,263
steps_daily                1x/day                       50           84         4,185
body_temperature           2x/day                       50           81         4,050
sleep_duration             1x/day                       50           79         3,960
glucose_fingerstick        4x/day                       15          259         3,888
body_weight                1x/day                       50           56         2,790
spo2_spot                  1x/day                       50           50         2,475
respiratory_rate           2x/day                        9          144         1,296
TOTAL                                                                          871,993
```

That takes about 7 s to generate and lands at 18 MB gzipped.

## How the data is built

Cohort prevalence lives at the top of `config/metrics.json`. At the default 50
patients: 14 healthy, 12 hypertension, 11 type 2 diabetes, 6 heart failure on remote
monitoring, 4 type 1 diabetes, 3 COPD. Each non-healthy cohort also gets a `Condition`
with the matching SNOMED code, so the vitals have a documented reason.

Realism comes from three layers:

1. **Profile** (`src/profiles.ts`) — stable per person: cohort, baseline physiology drawn
   from cohort-specific distributions, and slow 30-day trends. A hypertensive on therapy
   trends down ~1.6 mmHg systolic per month; a heart-failure patient trends up in weight.
2. **DayPlan** — per person per day, and *shared across every metric*: when they slept,
   when they ate and how much, how far they walked, whether they were unwell. This is what
   makes the metrics cohere. Heart rate rises on high-step days, glucose spikes at the clock
   time the meal actually happened, and an illness episode lifts temperature, heart rate,
   and respiratory rate together while suppressing steps.
3. **Signal models** (`src/models.ts`) — the physiology. Each carries an Ornstein-Uhlenbeck
   term so consecutive samples are correlated, which is what makes a 5-minute CGM trace look
   like a trace rather than independent draws. Blood pressure dips overnight and surges after
   waking; glucose has a dawn phenomenon and gamma-shaped meal excursions, with
   insulin-correction undershoot for type 1; SpO2 desaturates episodically in COPD.

Node has no seedable RNG, so `src/rng.ts` implements sfc32 seeded through splitmix32,
with Box-Muller for normal deviates. The same `GEN_SEED` reproduces the same dataset on
any machine and any Node version.

Observed ranges across the default dataset, from `npm run validate`:

| LOINC | Metric | Min | Mean | Max |
| --- | --- | --- | --- | --- |
| 8867-4 | Heart rate | 38 | 69.4 | 129 |
| 2339-0 | Glucose, CGM | 44 | 150.3 | 366 |
| 59408-5 | SpO2 | 84 | 95.5 | 99 |
| 8480-6 | Systolic | 86 | 134.1 | 177 |
| 8462-4 | Diastolic | 50 | 79.6 | 108 |
| 41950-7 | Steps | 297 | 6,498 | 18,249 |
| 8310-5 | Temperature (Cel) | 36.0 | 36.8 | 38.7 |
| 93832-4 | Sleep (h) | 3.2 | 7.7 | 11.0 |
| 41653-7 | Glucose, fingerstick | 65 | 148.9 | 323 |
| 29463-7 | Weight (kg) | 48.2 | 83.9 | 121.1 |
| 9279-1 | Respiratory rate | 14 | 19.0 | 24 |

Glucose and blood pressure means sit high because those metrics are carried only by the
cohorts that would have the device.

## Writers

Every resource carries a `meta.tag` naming the app or service that wrote it, following
the VA patient-generated-data convention — a fixed system, a UUID per app, and a
human-readable display:

```json
"tag": [
  { "system": "urn:fhir-load:source", "code": "fhir-load", "display": "fhir-load generator" },
  { "system": "https://wiki.mobilehealth.va.gov/x/Onc1C",
    "code": "a0e116eb-faa1-4703-aafe-1a270128607a", "display": "Health Hub" }
]
```

`config/writers.json` defines them. `Health Hub` carries the real code used by that
program; the other four are manufactured and their UUIDs are arbitrary but stable —
change them to whatever your environment expects. Weights are relative and need not
sum to 100. Point `GEN_WRITERS_CONFIG` or `--writers` at a different file to swap the
whole set.

### Pinning a metric to one writer

Real device data does not arrive through a randomly chosen app: every CGM reading comes
through the same vendor integration. `metric_writers` pins a metric to one writer,
overriding both `scope` and the weighted draw:

```json
"metric_writers": { "cgm_glucose": "a0e116eb-faa1-4703-aafe-1a270128607a" }
```

**Pinning a high-volume metric dominates the distribution**, and there is no way around
it: CGM is 44% of `metrics.standard.json`, so whichever writer owns it holds at least 44%
of all resources. Weights only govern what is left. The estimate shows both numbers
before you generate anything:

```
Writers      scope "resource", 5 apps
  WRITER                        WEIGHT  PROJECTED  PINNED
  Health Hub                     75.0%      85.9%  cgm_glucose
  Share My Health Data           10.0%       5.6%
  Annie Care Assistant            8.0%       4.5%
  Remote Monitoring Gateway       5.0%       2.8%
  Vendor Device Sync              2.0%       1.1%
```

Pinning CGM to a *small* writer distorts things further — pinned to the 2% writer, the
result is 44.9% / 42.1% / 5.6% / 4.6% / 2.8%, two near-equal giants rather than a long
tail. To hit exact final shares, solve for the residual: with CGM at 43.8% of resources
pinned to Health Hub, weights of roughly 55.5 / 17.8 / 14.2 / 8.9 / 3.6 on the remaining
56.2% yield 75 / 10 / 8 / 5 / 2 overall. Those numbers are profile-specific, since CGM's
share differs between profiles.

### Assignment scope

`scope` controls what a single unpinned assignment covers:

| scope | One writer per | Trade-off |
| --- | --- | --- |
| `resource` | each resource | Matches the weights most precisely; a patient's device stream shows many writers |
| `stream` | (patient, metric) | Realistic — a patient's data for one metric arrives through one app; observed shares drift, since streams differ enormously in size |
| `patient` | patient | Most realistic for a per-veteran app choice; drifts furthest from the weights |

Pins always win over scope. `npm run validate` reports the distribution that actually
landed, alongside a count of any resources missing a writer tag.

## effective[x]

Point-in-time samples use `effectiveDateTime`. Anything measured *over* an interval uses
`effectivePeriod`, set per metric:

```json
"steps_daily": { "model": "steps", "effective": "period", ... }
```

Two metrics ship as periods, because neither happened at an instant:

- **`41950-7` steps** — the code says "in 24 hour", so the period is the whole local
  calendar day. The moment it was reported is `issued`, not `effective`.
- **`93832-4` sleep duration** — the period is the sleep episode itself, ending when the
  patient woke and starting `sleepHours` earlier, so it usually crosses midnight.

```json
"effectivePeriod": { "start": "2026-06-12T23:16:57-05:00", "end": "2026-06-13T07:01:53-05:00" },
"valueQuantity": { "value": 7.75, "unit": "h", "system": "http://unitsofmeasure.org", "code": "h" }
```

The period and the value agree by construction — both derive from the same `DayPlan`, so
`end - start` always equals the reported duration.

### Period bounds are inclusive

FHIR R4 `Period` includes **both** endpoints: "the end value includes any matching
date/time." A whole-day period therefore ends at the last instant of that day, not at the
next midnight:

```json
"effectivePeriod": { "start": "2026-06-11T00:00:00-05:00", "end": "2026-06-11T23:59:59-05:00" }
```

Writing `end` as the next midnight is a real bug, not a rounding nicety — consecutive days
would both claim `T00:00:00`, and anything summing steps across a date range would
double-count every boundary. `npm run validate` fails on it: within a stream, each period
must start strictly after the previous one ended, and abutting at the same instant counts
as an overlap.

Sleep periods are unaffected, since sleep episodes are separated by waking hours and never
abut.

Everything else stays `effectiveDateTime`: a glucose reading, a blood pressure, a weight,
a temperature are all instants. Two are arguable and easy to flip if your consumer prefers
intervals — `9279-1` respiratory rate is counted over roughly a minute, and `8867-4` heart
rate is an interval average on some wearables rather than a spot sample. Setting
`"effective": "period"` on either makes the generator fall back to the calendar day, since
neither model defines a narrower span; add a `periodFor` to the model in `src/models.ts`
for something tighter.

`npm run validate` counts both forms, rejects a resource carrying neither or both, and
checks that no period ends before it starts. FHIR's `date` search parameter covers
`effective[x]` in either form, so date-range queries are unaffected.

## Output

```
out/
  manifest.json                     config, counts by metric and by patient, timing
  patients.ndjson.gz                50 Patient resources
  conditions.ndjson.gz              36 Condition resources
  observations/
    fl-patient-0001.ndjson.gz       one file per patient
    ...
```

NDJSON is the canonical form; the loader assembles transaction bundles on the fly, so
nothing is stored twice.

Every resource carries the HL7 `HTEST` security label
(`http://terminology.hl7.org/CodeSystem/v3-ActReason`), the standard marker for "this is
test data, not a record about a real person," plus a `urn:fhir-load:source` tag. Leave
both in place.

## Validating before you load

```bash
npm run validate
```

Checks FHIR id syntax, dateTime format, subject references, id uniqueness, and per-stream
time ordering across the whole dataset, then prints the observed range for every LOINC
code so an implausible model change is visible before anything reaches a server. Exits
non-zero on any structural error.

## Loading

```bash
npm run load -- --dry-run             # build bundles, send nothing
npm run load -- --patients-only       # Patients and Conditions only
npm run load -- --limit-per-file 500  # smoke test
npm run load                          # everything
```

Resources load in dependency order — Patients, then Conditions, then Observations — so
references resolve. Bundle entries use `PUT` with client-assigned ids, which makes
reloading idempotent: the same generated data lands on the same resource ids instead of
duplicating. Regenerating with the same `GEN_SEED` produces identical ids.

## Device cases

`--devices` produces data for testing daily counts by ingest day and device. Without
it, output is unchanged.

```bash
node src/cli/generate.ts --devices config/devices.json --metrics config/metrics.compact.json --days 7 --out out/devices
node src/cli/load.ts --input out/devices
```

It adds to each Observation the device elements of one case from `config/devices.json`,
and generates `MedicationAdministration` resources. A share of both are then updated or
deleted by the loader, after all creates have succeeded.

- Each patient runs **current** software (role extensions) or **legacy** software
  (`note` only), never both.
- Cases cover all six roles, a repeated and a conflicting role, extensions alongside a
  note, note variants (case and spacing, Bluetooth, second annotation, over-long text,
  none) and the deprecated role-less extension, which outranks a note. Weights set each case's share of a
  repeating cycle; the generator reports any case no resource received.
- The `DeviceDefinition` ids in the config **must already exist on the server**.
- Resource ids carry a run prefix (`--run-id`), so each run is new creates rather than
  updates of earlier data. Patient ids are not prefixed.

`expected.json` holds the counts a correct extract should produce, per
`(deviceRole, device)` and in total. It is built from each case's hand-written `expect`,
not by reading the payloads. `device` is a `DeviceDefinition` id (a `legacy-extension` row
is the deprecated role-less extension, used only when no role extension is present), or for
`legacy-note` the note value: trimmed, lowercased, cut to 100 characters, with every `bluetooth…`
value as `bluetooth (any)` and `none` when there is no note.

- `*Creates` and `*Updates` are writes. `patientCount` is distinct patients across them.
- `conflictCount` is the writes where that role named more than one device; the first
  in document order is the one counted.
- Deletes carry no payload in the change journal, so they appear only in `total`.
- Roles a resource does **not** carry have no row (no per-role "none" counts).

The counts describe one journal day. They match only if the whole load lands on one UTC
day (do not run it across 00:00 UTC) and nothing else writes these resource types that
day. A second run the same day adds to the first.

## Adding a metric

Add an entry to `config/metrics.json` pointing `model` at one of the models in
`src/models.ts` (`glucose`, `blood_pressure`, `heart_rate`, `spo2`, `respiratory_rate`,
`body_temperature`, `body_weight`, `steps`, `sleep_duration`). Reusing a model with a
different LOINC code and cadence is the cheap path — that is how the two glucose metrics
and the two blood pressure metrics are defined. A genuinely new signal shape means a new
class implementing `SignalModel` and an entry in the `MODELS` registry.

Set `"enabled": false` to drop a metric from generation without deleting its config.

## Layout

```
src/
  rng.ts          seeded PRNG (sfc32 + splitmix32) and Box-Muller normals
  dates.ts        local-time arithmetic against a fixed UTC offset
  config.ts       .env loading, typed settings
  metrics.ts      metric catalog types, parsing, validation
  writers.ts      writing apps, weighted selection, per-metric pinning
  profiles.ts     cohorts, baseline physiology, per-day plans
  models.ts       signal models, one per physiological metric
  schedule.ts     cadence -> sample timestamps, and volume estimation
  fhir.ts         FHIR R4 resource builders
  devices.ts      device cases, updates and deletes, expected counts
  ndjson.ts       buffered NDJSON reader/writer, gzip aware
  generate.ts     generation pipeline
  load.ts         bundling, HTTP, retry, concurrency
  cli/            generate.ts, load.ts, validate.ts, prompt.ts
scripts/
  run.mjs         Node version check, then hands off to the CLI
```

`npm run typecheck` runs `tsc --noEmit` in strict mode with `noUncheckedIndexedAccess`
and `exactOptionalPropertyTypes`. `erasableSyntaxOnly` is on, so the source stays
compatible with Node's native type stripping and never needs a build step.
