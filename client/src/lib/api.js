// Thin REST client. Token is kept in memory + sessionStorage (cleared when the tab closes).
let token = null;
try { token = sessionStorage.getItem('token'); } catch { /* storage unavailable */ }

export const setToken = (t) => {
  token = t;
  try { t ? sessionStorage.setItem('token', t) : sessionStorage.removeItem('token'); } catch { /* ignore */ }
};
export const hasToken = () => Boolean(token);

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `Request failed (${status})`);
    this.status = status;
    this.code = body?.error?.code;
  }
}

export async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401) setToken(null);
    throw new ApiError(res.status, data);
  }
  return data;
}
