// Deterministic planning logic (unit-tested). The LLM proposes; this code decides.

/**
 * Check whether a route + stop dwell times can meet an arrival deadline.
 * @returns {{feasible:boolean|null, departAt:string, eta:string, totalS:number, driveS:number, dwellS:number, slackS:number|null, reason:string}}
 */
export function checkFeasibility({ driveS, dwellMinutes = [], departAt, arriveBy, now = new Date() }) {
  const depart = departAt ? new Date(departAt) : now;
  const dwellS = dwellMinutes.reduce((s, m) => s + (m ?? 0) * 60, 0);
  const totalS = driveS + dwellS;
  const eta = new Date(depart.getTime() + totalS * 1000);
  const base = { departAt: depart.toISOString(), eta: eta.toISOString(), totalS, driveS, dwellS };

  if (!arriveBy) return { ...base, feasible: null, slackS: null, reason: 'No deadline set' };

  const deadline = new Date(arriveBy);
  const slackS = Math.round((deadline - eta) / 1000);
  if (slackS >= 0) {
    return { ...base, feasible: true, slackS, reason: `Arrives ${Math.round(slackS / 60)} min before the deadline` };
  }
  return {
    ...base, feasible: false, slackS,
    reason: `Misses the deadline by ${Math.ceil(-slackS / 60)} min (driving ${Math.round(driveS / 60)} min + stops ${Math.round(dwellS / 60)} min)`,
  };
}

/** Plan-level provenance label: if ANY piece is simulated, the whole plan is labelled simulated. */
export const routeSourceLabel = (sources) => (sources.includes('simulated') ? 'simulated' : sources.includes('user') ? 'mixed' : 'provider');
