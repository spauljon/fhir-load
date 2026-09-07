/**
 * Signal models: one per physiological metric.
 *
 * Each model takes the patient's profile and the shared DayPlan for the day
 * being sampled, and returns one value per Observation component. Every model
 * carries an Ornstein-Uhlenbeck term so consecutive samples are correlated
 * rather than independent draws -- that is what makes a 5-minute CGM stream
 * look like a trace instead of static.
 */
import { localHour, MS_PER_DAY, MS_PER_HOUR, MS_PER_SECOND } from "./dates.ts";
import { clamp, isAsleep, type DayPlan, type Profile } from "./profiles.ts";
import type { Rng } from "./rng.ts";

/** Mean-reverting noise. sigma is per sqrt(hour), reversion is per hour. */
class OrnsteinUhlenbeck {
  #rng: Rng;
  #sigma: number;
  #reversion: number;
  #limit: number;
  #value = 0;
  #lastMs: number | null = null;

  constructor(rng: Rng, sigma: number, reversion: number, limit = 4) {
    this.#rng = rng;
    this.#sigma = sigma;
    this.#reversion = reversion;
    this.#limit = (limit * sigma) / Math.sqrt(Math.max(reversion, 1e-6) * 2);
  }

  step(atMs: number): number {
    if (this.#lastMs === null) {
      this.#value = this.#rng.gauss(0, this.#sigma);
    } else {
      const elapsedHours = Math.min((atMs - this.#lastMs) / MS_PER_HOUR, 24);
      if (elapsedHours <= 0) return this.#value;
      const decay = Math.exp(-this.#reversion * elapsedHours);
      const driftSd = this.#sigma * Math.sqrt(Math.max(1e-9, (1 - decay * decay) / (2 * this.#reversion)));
      this.#value = clamp(this.#value * decay + this.#rng.gauss(0, driftSd), -this.#limit, this.#limit);
    }
    this.#lastMs = atMs;
    return this.#value;
  }
}

/** Local-time interval a measurement covers, for metrics using effectivePeriod. */
export interface MeasurementPeriod {
  startMs: number;
  endMs: number;
}

export interface SignalModel {
  /** One value per component; single-valued metrics return a one-element array. */
  sample(atMs: number, plan: DayPlan): number[];
  /**
   * The interval this measurement covers, when it is not a point in time. Models
   * that omit it fall back to the calendar day, which suits a daily summary.
   */
  periodFor?(atMs: number, plan: DayPlan): MeasurementPeriod;
}

/** Slow per-30-day trend, applied linearly across the window. */
function drift(profile: Profile, key: string, plan: DayPlan): number {
  return (profile.trends[key] ?? 0) * (plan.day.index / 30);
}

class GlucoseModel implements SignalModel {
  #profile: Profile;
  #noise: OrnsteinUhlenbeck;
  #brittle: boolean;
  #dawnGain: number;

  constructor(profile: Profile, rng: Rng) {
    this.#profile = profile;
    this.#noise = new OrnsteinUhlenbeck(rng, profile.baselines["glucoseVariability"] ?? 6, 1.4);
    this.#brittle = profile.cohort === "t1_diabetes";
    this.#dawnGain = profile.cohort === "healthy" ? rng.gauss(5, 2) : rng.gauss(14, 5);
  }

  sample(atMs: number, plan: DayPlan): number[] {
    const base = (this.#profile.baselines["glucoseFasting"] ?? 92) + drift(this.#profile, "glucoseFasting", plan);
    const hour = localHour(atMs);

    // Dawn phenomenon: hepatic glucose output rises in the hours before waking.
    let dawn = 0;
    const windowStart = plan.wakeHour - 3;
    const windowEnd = plan.wakeHour + 1.5;
    if (hour >= windowStart && hour <= windowEnd) {
      const position = (hour - windowStart) / Math.max(0.5, windowEnd - windowStart);
      dawn = this.#dawnGain * Math.sin(Math.PI * position);
    }

    let excursion = 0;
    for (const meal of plan.meals) {
      const minutes = (atMs - meal.atMs) / 60_000;
      if (minutes < 0 || minutes > 6 * meal.tauMinutes) continue;
      excursion += meal.carbGain * (minutes / meal.tauMinutes) * Math.exp(1 - minutes / meal.tauMinutes);
    }

    // Insulin correction overshoot: brittle control undershoots after a big rise.
    const undershoot =
      this.#brittle && excursion > 0
        ? -0.22 * excursion * Math.exp(-((hour - plan.wakeHour) ** 2) / 400)
        : 0;

    const illnessBump = (this.#profile.cohort === "healthy" ? 6 : 22) * plan.illness;
    const activityDrop = -8 * Math.max(0, plan.activityScale - 1);

    const value = base + dawn + excursion + undershoot + illnessBump + activityDrop + this.#noise.step(atMs);
    return [clamp(value, 38, 420)];
  }
}

class BloodPressureModel implements SignalModel {
  #profile: Profile;
  #systolicNoise: OrnsteinUhlenbeck;
  #diastolicNoise: OrnsteinUhlenbeck;

  constructor(profile: Profile, rng: Rng) {
    this.#profile = profile;
    this.#systolicNoise = new OrnsteinUhlenbeck(rng, 7.5, 2);
    this.#diastolicNoise = new OrnsteinUhlenbeck(rng, 4.5, 2.2);
  }

  sample(atMs: number, plan: DayPlan): number[] {
    const hour = localHour(atMs);
    let systolic = (this.#profile.baselines["systolic"] ?? 118) + drift(this.#profile, "systolic", plan);
    let diastolic = this.#profile.baselines["diastolic"] ?? 74;

    if (isAsleep(plan, hour)) {
      const dip = this.#profile.baselines["nocturnalDip"] ?? 0.11;
      systolic *= 1 - dip;
      diastolic *= 1 - dip * 0.85;
    } else {
      const sinceWake = ((hour - plan.wakeHour) % 24 + 24) % 24;
      if (sinceWake < 2.5) {
        const surge = 9 * Math.exp(-((sinceWake - 0.9) ** 2) / 0.8);
        systolic += surge;
        diastolic += surge * 0.45;
      }
      systolic += 5 * Math.max(0, plan.activityScale - 0.9);
      diastolic += 2 * Math.max(0, plan.activityScale - 0.9);
    }

    systolic += 4 * plan.illness;
    const shared = this.#systolicNoise.step(atMs);
    systolic += shared;
    diastolic += 0.42 * shared + this.#diastolicNoise.step(atMs);

    systolic = clamp(systolic, 78, 232);
    diastolic = clamp(diastolic, 42, Math.min(systolic - 18, 138));
    return [systolic, diastolic];
  }
}

class HeartRateModel implements SignalModel {
  #profile: Profile;
  #rng: Rng;
  #noise: OrnsteinUhlenbeck;

  constructor(profile: Profile, rng: Rng) {
    this.#profile = profile;
    this.#rng = rng;
    this.#noise = new OrnsteinUhlenbeck(rng, 5.5, 2.5);
  }

  sample(atMs: number, plan: DayPlan): number[] {
    const hour = localHour(atMs);
    let value = this.#profile.baselines["restingHr"] ?? 64;

    if (isAsleep(plan, hour)) {
      value -= 7.5;
    } else {
      const sinceWake = ((hour - plan.wakeHour) % 24 + 24) % 24;
      value += 6 * Math.sin(Math.PI * clamp(sinceWake / 15, 0, 1));
      value += 9 * (plan.activityScale - 1);
      if (this.#rng.next() < 0.06) {
        value += (this.#profile.baselines["hrReserve"] ?? 52) * this.#rng.uniform(0.18, 0.62);
      }
    }

    value += 11 * plan.illness + this.#noise.step(atMs);
    return [clamp(value, 38, 186)];
  }
}

class Spo2Model implements SignalModel {
  #profile: Profile;
  #rng: Rng;
  #noise: OrnsteinUhlenbeck;
  #desatChance: number;

  constructor(profile: Profile, rng: Rng) {
    this.#profile = profile;
    this.#rng = rng;
    this.#noise = new OrnsteinUhlenbeck(rng, 0.75, 3);
    this.#desatChance = profile.cohort === "copd" ? 0.055 : profile.cohort === "chf_remote_monitored" ? 0.02 : 0.004;
  }

  sample(atMs: number, plan: DayPlan): number[] {
    let value = (this.#profile.baselines["spo2"] ?? 97.3) + this.#noise.step(atMs);
    if (isAsleep(plan, localHour(atMs))) value -= 0.6;
    value -= 1.8 * plan.illness;
    if (this.#rng.next() < this.#desatChance) value -= this.#rng.uniform(2, 7.5);
    return [clamp(value, 78, 100)];
  }
}

class RespiratoryRateModel implements SignalModel {
  #profile: Profile;
  #noise: OrnsteinUhlenbeck;

  constructor(profile: Profile, rng: Rng) {
    this.#profile = profile;
    this.#noise = new OrnsteinUhlenbeck(rng, 1.3, 3);
  }

  sample(atMs: number, plan: DayPlan): number[] {
    let value = (this.#profile.baselines["respRate"] ?? 15) + this.#noise.step(atMs);
    if (isAsleep(plan, localHour(atMs))) value -= 1.4;
    value += 3 * plan.illness + 1.2 * Math.max(0, plan.activityScale - 1);
    return [clamp(value, 8, 38)];
  }
}

class BodyTemperatureModel implements SignalModel {
  #profile: Profile;
  #noise: OrnsteinUhlenbeck;

  constructor(profile: Profile, rng: Rng) {
    this.#profile = profile;
    this.#noise = new OrnsteinUhlenbeck(rng, 0.14, 3);
  }

  sample(atMs: number, plan: DayPlan): number[] {
    const hour = localHour(atMs);
    const nadir = ((plan.wakeHour - 2) % 24 + 24) % 24;
    const phase = (((hour - nadir) % 24) + 24) % 24 / 24;
    const value =
      (this.#profile.baselines["temperature"] ?? 36.75) -
      0.32 * Math.cos(2 * Math.PI * phase) +
      1.5 * plan.illness +
      this.#noise.step(atMs);
    return [clamp(value, 35.2, 40.6)];
  }
}

class BodyWeightModel implements SignalModel {
  #profile: Profile;
  #noise: OrnsteinUhlenbeck;

  constructor(profile: Profile, rng: Rng) {
    this.#profile = profile;
    this.#noise = new OrnsteinUhlenbeck(rng, 0.7, 0.35);
  }

  sample(atMs: number, plan: DayPlan): number[] {
    let value = (this.#profile.baselines["weight"] ?? 82) + drift(this.#profile, "weight", plan);
    // Fluid retention episodes: a decompensation signal worth having in the data.
    if (this.#profile.cohort === "chf_remote_monitored") value += 2.4 * plan.illness;
    value += this.#noise.step(atMs);
    return [clamp(value, 36, 210)];
  }
}

class StepsModel implements SignalModel {
  sample(_atMs: number, plan: DayPlan): number[] {
    return [plan.steps];
  }

  /**
   * LOINC 41950-7 counts steps over 24 hours: the whole local calendar day.
   *
   * FHIR Period is inclusive at both ends, so the end is the last instant of the
   * day rather than midnight of the next one. Ending at the next midnight would
   * make consecutive days overlap on that instant, and anything summing a range
   * would double-count the boundary.
   */
  periodFor(_atMs: number, plan: DayPlan): MeasurementPeriod {
    return { startMs: plan.day.ms, endMs: plan.day.ms + MS_PER_DAY - MS_PER_SECOND };
  }
}

class SleepDurationModel implements SignalModel {
  sample(_atMs: number, plan: DayPlan): number[] {
    return [plan.sleepHours];
  }

  /**
   * The sleep episode itself: it ends when they woke on this day and began
   * sleepHours earlier, which is usually the previous evening.
   */
  periodFor(_atMs: number, plan: DayPlan): MeasurementPeriod {
    const endMs = plan.day.ms + plan.wakeHour * MS_PER_HOUR;
    return { startMs: endMs - plan.sleepHours * MS_PER_HOUR, endMs };
  }
}

type ModelFactory = (profile: Profile, rng: Rng) => SignalModel;

export const MODELS: Record<string, ModelFactory> = {
  glucose: (profile, rng) => new GlucoseModel(profile, rng),
  blood_pressure: (profile, rng) => new BloodPressureModel(profile, rng),
  heart_rate: (profile, rng) => new HeartRateModel(profile, rng),
  spo2: (profile, rng) => new Spo2Model(profile, rng),
  respiratory_rate: (profile, rng) => new RespiratoryRateModel(profile, rng),
  body_temperature: (profile, rng) => new BodyTemperatureModel(profile, rng),
  body_weight: (profile, rng) => new BodyWeightModel(profile, rng),
  steps: () => new StepsModel(),
  sleep_duration: () => new SleepDurationModel(),
};

export function buildModel(name: string, profile: Profile, rng: Rng): SignalModel {
  const factory = MODELS[name];
  if (factory === undefined) {
    throw new Error(`unknown model ${JSON.stringify(name)}; known models: ${Object.keys(MODELS).sort().join(", ")}`);
  }
  return factory(profile, rng);
}
