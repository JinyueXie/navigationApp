// PROTOTYPE predictive ETA model (capability E).
// There is no historical trip data, so the model is fitted on a REPRODUCIBLE SIMULATED DATASET
// (fixed seed). It is labelled as a prototype everywhere it is shown; it is not production-grade prediction.
//
// Idea: the provider gives one duration. Real trips vary around it, and how much depends on the time of day.
// From the simulated trips we learn, per hour of day, the P10 / P50 / P90 of (actual ÷ provider estimate).
// At prediction time we combine that with: live traffic (if the provider is traffic-aware), the user's
// observed pace on this trip, time at remaining stops, and any active disruption delay.

export const MODEL_LABEL = 'Prototype ETA model — fitted on a simulated dataset (seed 42, 5,000 trips); not production-grade';
export const SEED = 42;
export const N_TRIPS = 5000;

function mulberry32(seed) {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (rnd) => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());

// Assumed traffic pattern used to SIMULATE trips (documented so the dataset is reproducible and inspectable).
export function hourProfile(h) {
  if ((h >= 7 && h < 9) || (h >= 16 && h < 18)) return { mean: 1.15, sd: 0.12, label: 'rush hour' };
  if (h >= 9 && h < 16) return { mean: 1.05, sd: 0.07, label: 'daytime' };
  if (h >= 18 && h < 22) return { mean: 1.02, sd: 0.06, label: 'evening' };
  return { mean: 0.98, sd: 0.05, label: 'night' };
}

/** Generate the simulated dataset: [{ hour, providerS, actualS }]. Same seed -> same data. */
export function simulateTrips(n = N_TRIPS, seed = SEED) {
  const rnd = mulberry32(seed);
  const trips = [];
  for (let i = 0; i < n; i++) {
    const hour = Math.floor(rnd() * 24);
    const providerS = 300 + Math.floor(rnd() * 2700); // 5–50 min trips
    const { mean, sd } = hourProfile(hour);
    const ratio = Math.max(0.75, mean + sd * gauss(rnd) + (rnd() < 0.03 ? 0.4 * rnd() : 0)); // occasional incident tail
    trips.push({ hour, providerS, actualS: Math.round(providerS * ratio) });
  }
  return trips;
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

/** Fit: per hour, quantiles of actual/provider. */
export function fit(trips = simulateTrips()) {
  const byHour = Array.from({ length: 24 }, () => []);
  trips.forEach((t) => byHour[t.hour].push(t.actualS / t.providerS));
  return byHour.map((list, hour) => {
    const s = list.sort((a, b) => a - b);
    return { hour, n: s.length, p10: +quantile(s, 0.1).toFixed(3), p50: +quantile(s, 0.5).toFixed(3), p90: +quantile(s, 0.9).toFixed(3), label: hourProfile(hour).label };
  });
}

const MODEL = fit();
export const modelTable = () => MODEL;

/**
 * Predict an ETA range.
 * @param {object} p
 * @param {number} p.remainingDriveS    provider-based remaining driving time
 * @param {number} [p.dwellS]           time at remaining stops
 * @param {number} [p.staticDurationS]  provider's no-traffic duration for the same route (if any)
 * @param {number} [p.routeDurationS]   provider's traffic-aware duration for the whole route
 * @param {boolean} [p.trafficAware]
 * @param {number} [p.elapsedS]         time since the drive started
 * @param {number} [p.plannedElapsedS]  how long the provider expected the covered part to take
 * @param {number} [p.disruptionDelayS] known extra delay from an active disruption
 * @param {Date}   p.now
 * @param {number} p.utcOffsetMin
 * @param {string} [p.arriveBy]         ISO deadline (optional)
 */
export function predictRange({ remainingDriveS, dwellS = 0, staticDurationS, routeDurationS, trafficAware = false, elapsedS = 0, plannedElapsedS = 0, disruptionDelayS = 0, now = new Date(), utcOffsetMin = 0, arriveBy }) {
  const hour = new Date(now.getTime() + utcOffsetMin * 60_000).getUTCHours();
  const b = MODEL[hour];
  const drivers = [];

  // Centre: a traffic-aware provider already includes current traffic, so the centre stays at 1.0
  // and the hourly spread is narrowed. Without live traffic, use the time-of-day pattern for the centre.
  let centre = trafficAware ? 1 : b.p50;
  let lowF = b.p10 / b.p50, highF = b.p90 / b.p50;
  if (trafficAware) {
    lowF = 1 - (1 - lowF) * 0.7; highF = 1 + (highF - 1) * 0.7;
    if (staticDurationS && routeDurationS && routeDurationS > staticDurationS * 1.05) {
      drivers.push({ driver: 'Live traffic', impactMin: Math.round((routeDurationS - staticDurationS) / 60), detail: `Traffic currently adds about ${Math.round((routeDurationS - staticDurationS) / 60)} min (provider data)` });
    }
  } else {
    highF *= 1.15; lowF = 1 - (1 - lowF) * 1.15;
    drivers.push({ driver: 'No live traffic data', impactMin: Math.round((remainingDriveS * b.p50 * (highF - lowF)) / 60 / 2), detail: 'Route data has no live traffic, so the range is wider' });
  }

  // Observed pace on this trip (only after a couple of minutes, and capped).
  if (elapsedS >= 120 && plannedElapsedS > 60) {
    const pace = Math.min(1.4, Math.max(0.8, elapsedS / plannedElapsedS));
    if (Math.abs(pace - 1) >= 0.05) {
      const before = centre;
      centre *= 1 + (pace - 1) * 0.5; // blend: half of the observed pace carries forward
      drivers.push({ driver: 'Your progress so far', impactMin: Math.round((remainingDriveS * (centre - before)) / 60), detail: `You are ${Math.round(Math.abs(pace - 1) * 100)}% ${pace > 1 ? 'slower' : 'faster'} than planned` });
    }
  }

  const spreadMin = Math.round((remainingDriveS * centre * (highF - lowF)) / 60);
  drivers.push({ driver: `Time of day (${b.label})`, impactMin: spreadMin, detail: `Trips at this hour typically vary by about ±${Math.max(1, Math.round(spreadMin / 2))} min` });
  if (dwellS > 0) drivers.push({ driver: 'Time at stops', impactMin: Math.round((dwellS * 0.6) / 60), detail: `Stops may take ±30% of the planned ${Math.round(dwellS / 60)} min` });
  if (disruptionDelayS > 0) drivers.push({ driver: 'Disruption', impactMin: Math.round(disruptionDelayS / 60), detail: `Disruptions and weather ahead add about ${Math.round(disruptionDelayS / 60)} min (estimate)` });

  const p50S = remainingDriveS * centre + dwellS + disruptionDelayS;
  const p10S = remainingDriveS * centre * lowF + dwellS * 0.7 + disruptionDelayS * 0.5;
  const p90S = remainingDriveS * centre * highF + dwellS * 1.3 + disruptionDelayS * 1.5;
  const width = (p90S - p10S) / Math.max(60, p50S);
  const at = (s) => new Date(now.getTime() + s * 1000).toISOString();

  let deadlineRisk = null;
  if (arriveBy) {
    const dl = new Date(arriveBy).getTime() - now.getTime();
    deadlineRisk = dl >= p90S * 1000 ? 'on_time' : dl >= p50S * 1000 ? 'at_risk' : 'likely_late';
  }

  return {
    earliest: at(p10S), likely: at(p50S), latest: at(p90S),
    p10S: Math.round(p10S), p50S: Math.round(p50S), p90S: Math.round(p90S),
    confidence: width < 0.15 ? 'high' : width < 0.3 ? 'medium' : 'low',
    drivers: drivers.filter((d) => d.impactMin > 0).sort((a, b2) => b2.impactMin - a.impactMin).slice(0, 4),
    deadlineRisk,
    model: MODEL_LABEL,
  };
}
