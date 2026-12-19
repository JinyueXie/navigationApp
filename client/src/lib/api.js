// Thin REST client.
// Access token (15 min) is kept in memory only. The refresh token lives in an HttpOnly cookie that
// page scripts cannot read; when the access token expires we call /auth/refresh once and retry.
let token = null;
let refreshing = null;

export const setToken = (t) => { token = t; };
export const hasToken = () => Boolean(token);

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `Request failed (${status})`);
    this.status = status;
    this.code = body?.error?.code;
    this.details = body?.error?.details;
  }
}

/** Get a new access token from the refresh cookie. Shared by concurrent callers. Returns true on success. */
export function refreshSession() {
  refreshing ??= (async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetch('/api/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (res.ok) { token = (await res.json()).accessToken; return true; }
      if (res.status !== 409) break; // 409 = another tab rotated it a moment ago; the cookie is now newer, retry once
    }
    token = null;
    return false;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

export async function api(path, { method = 'GET', body, headers = {}, retry = true } = {}) {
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
    if (res.status === 401 && data?.error?.code === 'TOKEN_EXPIRED' && retry && await refreshSession()) {
      return api(path, { method, body, headers, retry: false });
    }
    if (res.status === 401 && !path.startsWith('/auth/')) token = null;
    throw new ApiError(res.status, data);
  }
  return data;
}
