// Fuel prices and the trip's fuel cost / budget check (capability B). Deterministic: the AI never does this arithmetic.
//
// Where the price comes from, in order:
//   1. a price the user entered (their own, last 14 days)            -> source "user", unverified
//   2. Statistics Canada monthly average for St. John's (cached in DB) -> source "statcan", verified
//   3. nothing                                                          -> "unknown"; the UI asks the user to enter one
// The provider is called at most once a day (the data is monthly); everything else reads PostgreSQL.
import { query as dbQuery } from '../db/pool.js';
import { createStatCan, STATCAN_FUELS, STATCAN_TABLE, STATCAN_URL, REGION } from '../adapters/fuel/statcan.js';
import { haversine } from '../lib/geo.js';
import { config } from '../config/index.js';

const REFRESH_MS = 24 * 3600_000;
const RETRY_MS = 3600_000;      // after a failed fetch
const USER_PRICE_DAYS = 14;
const ST_JOHNS = { lat: 47.5615, lng: -52.7126 };
export const PRICE_REGION_RADIUS_KM = 150; // the St. John's average is not used for trips far from it

export function createFuelPriceService({ query = dbQuery, provider = createStatCan(), now = () => new Date(), region = REGION, fetchKey = 'statcan' } = {}) {
  let refreshing = null;

  async function refreshIfStale() {
    if (!provider) return { refreshed: false, error: 'Fuel price provider is off' }; // disabled: no call, no DB marker
    const { rows: [f] } = await query('SELECT fetched_at, ok FROM provider_fetches WHERE provider = $1', [fetchKey]);
    // Success: next call after a day (StatCan publishes monthly). Failure: try again after an hour, not a day.
    if (f && now() - new Date(f.fetched_at) < (f.ok ? REFRESH_MS : RETRY_MS)) return { refreshed: false };
    refreshing ??= (async () => {
      try {
        const prices = await provider.latest();
        for (const p of prices) {
          await query(
            `INSERT INTO fuel_prices (region, fuel_type, cents_per_litre, period, source, source_ref, verified, released_at, fetched_at)
             VALUES ($1,$2,$3,$4,'statcan',$5,true,$6,$7)
             ON CONFLICT (region, fuel_type, period) WHERE source = 'statcan'
             DO UPDATE SET cents_per_litre = EXCLUDED.cents_per_litre, released_at = EXCLUDED.released_at, fetched_at = EXCLUDED.fetched_at`,
            [region, p.fuelType, p.centsPerLitre, p.period, p.sourceRef, p.releasedAt, now()],
          );
        }
        await mark(true, `${prices.length} prices`);
        return { refreshed: true };
      } catch (e) {
        await mark(false, String(e.message).slice(0, 300));
        return { refreshed: false, error: e.message }; // stored prices (if any) are still used
      } finally { refreshing = null; }
    })();
    return refreshing;
  }
  const mark = (ok, detail) => query(
    `INSERT INTO provider_fetches (provider, fetched_at, ok, detail) VALUES ($4, $1, $2, $3)
     ON CONFLICT (provider) DO UPDATE SET fetched_at = EXCLUDED.fetched_at, ok = EXCLUDED.ok, detail = EXCLUDED.detail`,
    [now(), ok, detail, fetchKey],
  );

  return {
    /**
     * The price to use for this user and fuel type, with its source and date; or { status: 'unknown', reason }.
     * Never throws because a provider is down.
     */
    async priceFor({ userId, fuelType = 'regular', near = null }) {
      const { rows: [mine] } = await query(
        `SELECT cents_per_litre, period, fetched_at FROM fuel_prices
          WHERE source = 'user' AND user_id = $1 AND fuel_type = $2 AND fetched_at > $3::timestamptz - make_interval(days => $4)
          ORDER BY fetched_at DESC LIMIT 1`, [userId, fuelType, now(), USER_PRICE_DAYS]);
      if (mine) {
        return { status: 'known', fuelType, centsPerLitre: Number(mine.cents_per_litre), source: 'user', verified: false,
          sourceLabel: 'Entered by you (unverified)', period: dateOnly(mine.period), asOf: new Date(mine.fetched_at).toISOString(), region: null, sourceUrl: null };
      }
      if (fuelType === 'electric') return unknown(fuelType, 'Electric vehicle: no verified charging prices, so the charging cost is not estimated.');
      if (!STATCAN_FUELS.includes(fuelType)) return unknown(fuelType, `No published price for ${fuelType}. Enter the price you pay.`);
      if (near && haversine(near, ST_JOHNS) / 1000 > PRICE_REGION_RADIUS_KM) {
        return unknown(fuelType, `The published average is for ${region}; this trip is elsewhere. Enter the local price.`);
      }
      await refreshIfStale().catch(() => {});
      const { rows: [p] } = await query(
        `SELECT cents_per_litre, period, source_ref, released_at, fetched_at FROM fuel_prices
          WHERE source = 'statcan' AND region = $1 AND fuel_type = $2 ORDER BY period DESC LIMIT 1`, [region, fuelType]);
      if (!p) return unknown(fuelType, 'No fuel price is available (provider unreachable and nothing cached). Enter the price you pay.');
      return {
        status: 'known', fuelType, centsPerLitre: Number(p.cents_per_litre), source: 'statcan', verified: true,
        sourceLabel: `Statistics Canada ${STATCAN_TABLE} (monthly average, ${region})`, sourceRef: p.source_ref, sourceUrl: STATCAN_URL,
        period: dateOnly(p.period).slice(0, 7), asOf: p.released_at ? new Date(p.released_at).toISOString() : new Date(p.fetched_at).toISOString(), region,
      };
    },
    async setUserPrice({ userId, fuelType, centsPerLitre }) {
      const { rows: [r] } = await query(
        `INSERT INTO fuel_prices (region, fuel_type, cents_per_litre, period, source, source_ref, verified, user_id, fetched_at)
         VALUES ('user', $2, $3, $4::date, 'user', 'entered by the user', false, $1, $4) RETURNING id`,
        [userId, fuelType, centsPerLitre, now()]);
      return r.id;
    },
    async clearUserPrices(userId) { await query(`DELETE FROM fuel_prices WHERE source = 'user' AND user_id = $1`, [userId]); },
    refreshIfStale,
  };
}

/** The app's shared instance (Statistics Canada, or a disabled provider when FUEL_PRICE_PROVIDER=off). */
let shared = null;
export function fuelPrices() {
  shared ??= createFuelPriceService({ provider: config.FUEL_PRICE_PROVIDER === 'statcan' ? createStatCan() : null });
  return shared;
}

const dateOnly = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const unknown = (fuelType, reason) => ({ status: 'unknown', fuelType, reason });

/**
 * Deterministic trip cost estimate. Fuel only: tolls, parking and wear are not estimated (said so in the result).
 * @param {object} p
 * @param {number} p.distanceM               route distance from the routing provider
 * @param {object} p.price                   result of priceFor()
 * @param {number|null} p.consumptionLPer100 the user's explicit preference, or null (then the cost is unknown)
 * @param {number|null} [p.budgetCad]        the trip budget the user gave
 */
export function estimateTripCost({ distanceM, price, consumptionLPer100, budgetCad = null }) {
  const missing = [];
  if (!price || price.status !== 'known') missing.push('fuel_price');
  if (!(consumptionLPer100 > 0)) missing.push('fuel_consumption');
  const distanceKm = Math.round(distanceM / 100) / 10;
  const base = {
    distanceKm, budgetCad, price: price ?? null,
    consumption: consumptionLPer100 > 0 ? { lPer100km: consumptionLPer100, source: 'your preference' } : null,
    notIncluded: ['tolls', 'parking'],
  };
  if (missing.length) {
    return { ...base, status: 'unknown', missing, litres: null, fuelCostCad: null, withinBudget: null,
      note: missing.includes('fuel_price') ? (price?.reason ?? 'Fuel price unknown.') : 'Fuel consumption unknown: enter your vehicle\'s L/100 km.' };
  }
  const litres = (distanceM / 1000) * (consumptionLPer100 / 100);
  const fuelCostCad = Math.round(litres * price.centsPerLitre) / 100;
  return {
    ...base, status: 'estimated', missing: [], litres: Math.round(litres * 100) / 100, fuelCostCad,
    withinBudget: budgetCad == null ? null : fuelCostCad <= budgetCad,
    formula: `${distanceKm} km × ${consumptionLPer100} L/100 km × ${price.centsPerLitre}¢/L`,
  };
}
