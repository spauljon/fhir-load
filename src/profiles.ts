/**
 * Patient profiles and per-day plans.
 *
 * A profile fixes what is stable about a person over the window: cohort,
 * baseline physiology, slow trends. A DayPlan fixes what varies day to day but
 * is shared across every metric: when they slept, when they ate, how much they
 * moved, whether they were unwell. Sharing the day plan is what makes the
 * metrics cohere -- heart rate rises on the days step count rises, and glucose
 * spikes at the same clock time the meal happened.
 */
import { buildDays, MS_PER_HOUR, MS_PER_DAY, type CalendarDay } from "./dates.ts";
import { Rng } from "./rng.ts";

const GIVEN_NAMES_FEMALE = [
  "Alma", "Brianne", "Carla", "Dorothy", "Elena", "Frances", "Gina", "Harriet",
  "Imani", "Joanne", "Kendra", "Lorna", "Marisol", "Nadia", "Odette", "Priya",
  "Rosalind", "Simone", "Teresa", "Ursula", "Vivian", "Willa", "Yolanda",
] as const;

const GIVEN_NAMES_MALE = [
  "Alvin", "Bertram", "Cyrus", "Desmond", "Emmett", "Fletcher", "Gideon", "Horace",
  "Ignacio", "Jarrod", "Kelvin", "Lionel", "Milton", "Norris", "Oswald", "Percival",
  "Quentin", "Rueben", "Sylvester", "Thaddeus", "Ulysses", "Vernon", "Waldo",
] as const;

const FAMILY_NAMES = [
  "Ashfield", "Brackenbury", "Cottrell", "Dunmore", "Eversham", "Fairholt",
  "Greaves", "Hollingsworth", "Inglewood", "Jessup", "Kirkbride", "Lomax",
  "Merriweather", "Northcott", "Ormsby", "Pemberton", "Quimby", "Ravensworth",
  "Stallworth", "Thorncastle", "Underhill", "Vandermeer", "Wexford", "Yarborough",
] as const;

export const COHORT_LABELS: Record<string, string> = {
  healthy: "No active chronic condition",
  hypertension: "Hypertension, on therapy",
  t2_diabetes: "Type 2 diabetes",
  t1_diabetes: "Type 1 diabetes",
  chf_remote_monitored: "Heart failure, remote monitoring program",
  copd: "COPD",
};

export interface Meal {
  /** Local timestamp, epoch ms in the UTC frame. */
  atMs: number;
  carbGain: number;
  tauMinutes: number;
}

export interface DayPlan {
  day: CalendarDay;
  wakeHour: number;
  bedHour: number;
  sleepHours: number;
  steps: number;
  activityScale: number;
  illness: number;
  meals: Meal[];
}

export interface Profile {
  index: number;
  patientId: string;
  cohort: string;
  given: string;
  family: string;
  fullName: string;
  gender: "male" | "female";
  birthDate: string;
  baselines: Record<string, number>;
  trends: Record<string, number>;
  /** Indexed by day offset from the start of the window. */
  dayPlans: DayPlan[];
  seed: number;
}

export function isAsleep(plan: DayPlan, hour: number): boolean {
  if (plan.bedHour >= 24) return hour >= plan.bedHour - 24 && hour < plan.wakeHour;
  return hour >= plan.bedHour || hour < plan.wakeHour;
}

export function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

/** Largest-remainder allocation, so small cohorts are never rounded away. */
function allocateCohorts(prevalence: Record<string, number>, count: number, rng: Rng): string[] {
  const names = Object.keys(prevalence);
  const total = names.reduce((sum, name) => sum + (prevalence[name] ?? 0), 0);
  const exact = names.map((name) => ((prevalence[name] ?? 0) / total) * count);
  const counts = exact.map((value) => Math.floor(value));
  let remainder = count - counts.reduce((sum, value) => sum + value, 0);
  const order = names
    .map((_, index) => index)
    .sort((a, b) => (exact[b] ?? 0) - (counts[b] ?? 0) - ((exact[a] ?? 0) - (counts[a] ?? 0)));
  let position = 0;
  while (remainder > 0) {
    const index = order[position % order.length] as number;
    counts[index] = (counts[index] ?? 0) + 1;
    remainder -= 1;
    position += 1;
  }
  const assigned: string[] = [];
  names.forEach((name, index) => {
    for (let n = 0; n < (counts[index] ?? 0); n += 1) assigned.push(name);
  });
  return rng.shuffle(assigned).slice(0, count);
}

interface Physiology {
  baselines: Record<string, number>;
  trends: Record<string, number>;
}

function drawPhysiology(cohort: string, rng: Rng): Physiology {
  const baselines: Record<string, number> = {
    systolic: rng.gauss(118, 7),
    diastolic: rng.gauss(74, 5),
    nocturnalDip: clamp(rng.gauss(0.11, 0.03), 0, 0.22),
    restingHr: rng.gauss(64, 7),
    hrReserve: rng.gauss(52, 8),
    spo2: clamp(rng.gauss(97.3, 0.7), 94, 99.5),
    respRate: rng.gauss(15, 1.4),
    temperature: rng.gauss(36.75, 0.18),
    weight: rng.gauss(82, 15),
    glucoseFasting: rng.gauss(92, 7),
    glucoseMealGain: rng.gauss(28, 6),
    glucoseVariability: rng.gauss(6, 1.2),
    steps: rng.gauss(7200, 2200),
    sleepHours: clamp(rng.gauss(7.1, 0.7), 4.6, 9.4),
  };
  const trends: Record<string, number> = {
    weight: rng.gauss(0, 0.25),
    systolic: rng.gauss(0, 0.8),
    glucoseFasting: rng.gauss(0, 0.8),
  };

  const bump = (key: string, amount: number): void => {
    baselines[key] = (baselines[key] ?? 0) + amount;
  };

  switch (cohort) {
    case "hypertension":
      bump("systolic", rng.gauss(24, 8));
      bump("diastolic", rng.gauss(12, 5));
      baselines["nocturnalDip"] = clamp((baselines["nocturnalDip"] ?? 0) - 0.05, 0, 0.2);
      bump("weight", rng.gauss(8, 6));
      trends["systolic"] = rng.gauss(-1.6, 1);
      break;
    case "t2_diabetes":
      bump("glucoseFasting", rng.gauss(48, 16));
      bump("glucoseMealGain", rng.gauss(45, 15));
      bump("glucoseVariability", rng.gauss(6, 2));
      bump("systolic", rng.gauss(12, 8));
      bump("diastolic", rng.gauss(5, 4));
      bump("weight", rng.gauss(14, 9));
      bump("steps", -rng.gauss(1200, 700));
      trends["glucoseFasting"] = rng.gauss(-2, 2);
      trends["weight"] = rng.gauss(-0.4, 0.5);
      break;
    case "t1_diabetes":
      bump("glucoseFasting", rng.gauss(38, 20));
      bump("glucoseMealGain", rng.gauss(62, 22));
      bump("glucoseVariability", rng.gauss(16, 4));
      bump("weight", -rng.gauss(6, 5));
      trends["glucoseFasting"] = rng.gauss(0, 2.5);
      break;
    case "chf_remote_monitored":
      bump("restingHr", rng.gauss(11, 6));
      bump("systolic", rng.gauss(6, 10));
      bump("diastolic", -rng.gauss(2, 4));
      baselines["spo2"] = clamp((baselines["spo2"] ?? 0) - rng.gauss(1.4, 0.6), 90, 99);
      bump("respRate", rng.gauss(2.6, 1));
      bump("weight", rng.gauss(10, 8));
      bump("steps", -rng.gauss(3000, 900));
      bump("hrReserve", -rng.gauss(14, 5));
      trends["weight"] = rng.gauss(0.7, 0.7);
      break;
    case "copd":
      baselines["spo2"] = clamp((baselines["spo2"] ?? 0) - rng.gauss(3.2, 1), 88, 97);
      bump("respRate", rng.gauss(4.2, 1.4));
      bump("restingHr", rng.gauss(7, 5));
      bump("steps", -rng.gauss(2600, 900));
      bump("weight", -rng.gauss(4, 6));
      break;
    default:
      break;
  }

  baselines["weight"] = clamp(baselines["weight"] ?? 0, 44, 175);
  baselines["restingHr"] = clamp(baselines["restingHr"] ?? 0, 44, 105);
  baselines["systolic"] = clamp(baselines["systolic"] ?? 0, 95, 195);
  baselines["diastolic"] = clamp(baselines["diastolic"] ?? 0, 52, 118);
  baselines["glucoseFasting"] = clamp(baselines["glucoseFasting"] ?? 0, 70, 235);
  baselines["glucoseVariability"] = Math.max(3, baselines["glucoseVariability"] ?? 0);
  baselines["steps"] = clamp(baselines["steps"] ?? 0, 600, 21000);
  baselines["respRate"] = clamp(baselines["respRate"] ?? 0, 10, 26);

  return { baselines, trends };
}

function buildDayPlans(
  profileSeed: number,
  cohort: string,
  baselines: Record<string, number>,
  days: CalendarDay[],
): DayPlan[] {
  const rng = new Rng(profileSeed ^ 0x5eed);
  const plans: DayPlan[] = [];

  const wakeCenter = rng.gauss(6.6, 0.7);
  const bedCenter = rng.gauss(22.9, 0.8);
  const mealCenters = [rng.gauss(7.6, 0.5), rng.gauss(12.5, 0.6), rng.gauss(18.6, 0.7)];
  const snackProbability = cohort === "t1_diabetes" || cohort === "t2_diabetes" ? 0.45 : 0.3;
  const baseSteps = baselines["steps"] ?? 7000;
  const baseMealGain = baselines["glucoseMealGain"] ?? 30;

  let illness = 0;
  for (const day of days) {
    const weekend = day.weekday >= 5;

    // Illness decays; new episodes start rarely and last a few days.
    illness *= 0.62;
    if (illness < 0.05 && rng.next() < 0.006) illness = rng.uniform(0.45, 1);
    if (illness < 0.05) illness = 0;

    const wake = clamp(wakeCenter + rng.gauss(0, 0.45) + (weekend ? 0.9 : 0), 4, 11);
    const bed = clamp(bedCenter + rng.gauss(0, 0.6) + (weekend ? 0.7 : 0), 20, 26.5);
    let sleepHours = clamp((((wake + 24 - bed) % 24) + rng.gauss(0, 0.35)), 3.2, 11);
    sleepHours *= 1 - 0.18 * illness;

    let stepScale = 1 - 0.55 * illness;
    stepScale *= weekend ? rng.gauss(1.05, 0.18) : rng.gauss(1, 0.22);
    const steps = Math.round(clamp(baseSteps * Math.max(0.08, stepScale), 120, 34000));

    const meals: Meal[] = [];
    for (const center of mealCenters) {
      if (rng.next() > 0.9 - 0.25 * illness) continue;
      const hour = clamp(center + rng.gauss(0, 0.55) + (weekend ? 0.8 : 0), 4.5, 23);
      meals.push({
        atMs: day.ms + hour * MS_PER_HOUR,
        carbGain: baseMealGain * clamp(rng.gauss(1, 0.32), 0.25, 2.3),
        tauMinutes: clamp(rng.gauss(48, 10), 25, 90),
      });
    }
    if (rng.next() < snackProbability) {
      const hour = clamp(rng.gauss(21, 1.1), 14, 23.5);
      meals.push({
        atMs: day.ms + hour * MS_PER_HOUR,
        carbGain: baseMealGain * clamp(rng.gauss(0.45, 0.2), 0.1, 1.2),
        tauMinutes: clamp(rng.gauss(40, 8), 20, 70),
      });
    }
    meals.sort((a, b) => a.atMs - b.atMs);

    plans.push({
      day,
      wakeHour: wake,
      bedHour: bed,
      sleepHours,
      steps,
      activityScale: steps / Math.max(1, baseSteps),
      illness,
      meals,
    });
  }
  return plans;
}

export function buildProfiles(
  count: number,
  prevalence: Record<string, number>,
  startMs: number,
  dayCount: number,
  seed: number,
): Profile[] {
  const rng = new Rng(seed);
  const cohorts = allocateCohorts(prevalence, count, rng);
  const days = buildDays(startMs, dayCount);
  const startYear = new Date(startMs).getUTCFullYear();

  return cohorts.map((cohort, offset) => {
    const index = offset + 1;
    const profileSeed = (Math.imul(seed, 1000003) + index) >>> 0;
    const personRng = new Rng(profileSeed);
    const gender = personRng.next() < 0.5 ? "male" : "female";
    const givenPool = gender === "male" ? GIVEN_NAMES_MALE : GIVEN_NAMES_FEMALE;
    const given = givenPool[(index * 7 + personRng.below(givenPool.length)) % givenPool.length] as string;
    const family = FAMILY_NAMES[(index * 11 + personRng.below(FAMILY_NAMES.length)) % FAMILY_NAMES.length] as string;

    let age: number;
    if (cohort === "t1_diabetes") age = personRng.int(22, 58);
    else if (cohort === "chf_remote_monitored" || cohort === "copd") age = personRng.int(58, 88);
    else if (cohort === "hypertension" || cohort === "t2_diabetes") age = personRng.int(42, 79);
    else age = personRng.int(24, 72);

    const birthMs = Date.UTC(startYear - age, personRng.int(0, 11), personRng.int(1, 28));
    const { baselines, trends } = drawPhysiology(cohort, personRng);

    if (gender === "female") {
      baselines["weight"] = clamp((baselines["weight"] ?? 0) - 9, 42, 165);
      baselines["restingHr"] = (baselines["restingHr"] ?? 0) + 3;
    }
    baselines["restingHr"] = (baselines["restingHr"] ?? 0) + (age - 50) * 0.03;
    baselines["systolic"] = clamp((baselines["systolic"] ?? 0) + Math.max(0, age - 45) * 0.28, 95, 200);

    return {
      index,
      patientId: `fl-patient-${String(index).padStart(4, "0")}`,
      cohort,
      given,
      family,
      fullName: `${given} ${family}`,
      gender,
      birthDate: new Date(birthMs).toISOString().slice(0, 10),
      baselines,
      trends,
      dayPlans: buildDayPlans(profileSeed, cohort, baselines, days),
      seed: profileSeed,
    };
  });
}

export function dayPlanAt(profile: Profile, localMs: number, startMs: number): DayPlan {
  const index = Math.floor((localMs - startMs) / MS_PER_DAY);
  const plan = profile.dayPlans[index];
  if (plan === undefined) throw new Error(`no day plan at index ${index} for ${profile.patientId}`);
  return plan;
}
