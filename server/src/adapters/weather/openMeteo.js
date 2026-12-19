// Open-Meteo current conditions (https://open-meteo.com) — free, keyless, real data.
// Provider-specific parsing stays in this file; the service works with the normalized shape.

const URL_BASE = 'https://api.open-meteo.com/v1/forecast';
const FIELDS = 'temperature_2m,precipitation,rain,snowfall,weather_code,wind_speed_10m,wind_gusts_10m,visibility';

// WMO weather codes used by Open-Meteo (subset; anything else is described generically).
export const WMO = {
  0: 'clear', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'heavy freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'heavy freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'rain showers', 81: 'rain showers', 82: 'violent rain showers',
  85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
};

const num = (v) => (Number.isFinite(v) ? v : null);

export function createOpenMeteo({ fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  return {
    name: 'Open-Meteo',
    url: 'https://open-meteo.com',
    /** Current conditions at a (coarse) point. Throws on network/HTTP/format errors. */
    async current({ lat, lng }) {
      const url = `${URL_BASE}?latitude=${lat}&longitude=${lng}&current=${FIELDS}&timezone=UTC`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const c = (await res.json())?.current;
      if (!c || !Number.isFinite(c.weather_code)) throw new Error('Open-Meteo returned no current conditions');
      return {
        observedAt: c.time ? new Date(`${c.time}Z`).toISOString() : null,
        temperatureC: num(c.temperature_2m),
        weatherCode: c.weather_code,
        description: WMO[c.weather_code] ?? `weather code ${c.weather_code}`,
        precipitationMm: num(c.precipitation),
        snowfallCm: num(c.snowfall),
        windKmh: num(c.wind_speed_10m),
        gustKmh: num(c.wind_gusts_10m),
        visibilityM: num(c.visibility),
      };
    },
  };
}
