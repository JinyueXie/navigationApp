// Statistics Canada Web Data Service (keyless, free): table 18-10-0001-01
// "Monthly average retail prices for gasoline and fuel oil, by geography" — St. John's, NL.
// Monthly averages in cents per litre, published about 6 weeks after the month. Real, official data.
// Provider-specific parsing stays in this file.

const URL = 'https://www150.statcan.gc.ca/t1/wds/rest/getDataFromCubePidCoordAndLatestNPeriods';
export const STATCAN_TABLE = '18-10-0001-01';
export const STATCAN_URL = 'https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1810000101';
const PRODUCT_ID = 18100001;
const GEO_ST_JOHNS = 2;
// Type-of-fuel members (self-serve where available). Midgrade, E85 and LPG are not published.
const FUEL_MEMBER = { regular: 2, premium: 4, diesel: 6 };
export const STATCAN_FUELS = Object.keys(FUEL_MEMBER);
export const REGION = "St. John's, NL";

export function createStatCan({ fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  return {
    name: 'Statistics Canada',
    /** Latest monthly price per supported fuel type. Throws on network/HTTP/format errors. */
    async latest() {
      const body = STATCAN_FUELS.map((f) => ({ productId: PRODUCT_ID, coordinate: `${GEO_ST_JOHNS}.${FUEL_MEMBER[f]}.0.0.0.0.0.0.0.0`, latestN: 1 }));
      const res = await fetchImpl(URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Statistics Canada HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('Statistics Canada returned an unexpected format');
      const out = [];
      data.forEach((r, i) => {
        const p = r?.object?.vectorDataPoint?.[0];
        const value = Number(p?.value);
        if (r?.status !== 'SUCCESS' || !p || !Number.isFinite(value) || value <= 0 || value > 999) return;
        out.push({
          fuelType: STATCAN_FUELS[i], centsPerLitre: value, period: String(p.refPer).slice(0, 10),
          releasedAt: p.releaseTime ? new Date(`${p.releaseTime}Z`).toISOString() : null,
          sourceRef: `StatCan ${STATCAN_TABLE}, vector v${r.object.vectorId}`,
        });
      });
      if (!out.length) throw new Error('Statistics Canada returned no prices');
      return out;
    },
  };
}
