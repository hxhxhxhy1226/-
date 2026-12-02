// api.js: fetch wrapper for /api/v1 (docs/API.md §1, §2).
//
// Requests use the default fetch mode ("cors"). For same-origin POST/PUT/DELETE the
// browser then sends the real Origin header even under Referrer-Policy: no-referrer;
// mode "same-origin" would turn it into "Origin: null" and the server would answer
// 403 forbidden_origin. The Bearer token lives only in sessionStorage and in the
// Authorization header, never in a URL.

const KEY = 'edt.session';
let session = null;
let onUnauthorized = () => {};
let locked = false;

export const seg = encodeURIComponent;

export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }
export function lockApi() { locked = true; }

export function loadStoredSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    if (s && typeof s.token === 'string' && typeof s.instanceId === 'string') return s;
  } catch { /* unreadable entry: treat as absent */ }
  return null;
}
export function useSession(s, persist = true) {
  session = s;
  if (persist) sessionStorage.setItem(KEY, JSON.stringify(s));
}
export function dropSession() {
  session = null;
  sessionStorage.removeItem(KEY);
}

export class ApiError extends Error {
  constructor(status, err) {
    super((err && err.message) || (status === 0 ? '无法连接本机服务' : `请求失败（HTTP ${status}）`));
    this.status = status;
    this.code = (err && err.code) || (status === 0 ? 'network' : `http_${status}`);
    this.field = (err && err.field) || null;
    this.detail = err || {};
  }
}

// Message for the user. Server messages are Chinese and never contain credentials.
export function errorText(e) {
  if (!(e instanceof ApiError)) return String((e && e.message) || e);
  return e.field && !String(e.message).includes(e.field) ? `${e.message}（字段 ${e.field}）` : e.message;
}

export async function api(method, path, body, { auth = true } = {}) {
  if (locked) throw new ApiError(401, { code: 'session_expired', message: '会话已过期，请从通知区域重新打开' });
  const headers = { Accept: 'application/json' };
  if (auth) {
    if (!session) throw new ApiError(401, { code: 'unauthorized', message: '没有会话' });
    headers.Authorization = `Bearer ${session.token}`;
  }
  const init = { method, headers, cache: 'no-store', redirect: 'error' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`/api/v1${path}`, init);
  } catch {
    throw new ApiError(0, null);
  }
  let data = null;
  const text = await res.text().catch(() => '');
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!res.ok) {
    const err = new ApiError(res.status, data && data.error);
    if (res.status === 401 && auth) onUnauthorized(err);
    throw err;
  }
  return { status: res.status, data };
}

// POST /session/exchange with the launch code from the URL fragment.
export async function exchange(code) {
  const { data } = await api('POST', '/session/exchange', { code }, { auth: false });
  return data;
}
