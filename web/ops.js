// ops.js: wait for operation events and recover results after a gap (docs/API.md §1, §9). A result
// is reported only once the operation reached a terminal state; 202 means queued.
// Nothing is ever resent automatically.
import { api, seg, errorText, ApiError } from './api.js';
import { S, on, emit, isTerminal, isLocked, sendLock, confirmSettings } from './state.js';
import { jsonBytes } from './util.js';

const waiters = new Map(); // operationId -> callback(op | null); null = result unknown
const querying = new Set();
let recoveryTimer = 0;

on('operation', (op) => {
  const fn = waiters.get(op.id);
  if (fn && isTerminal(op)) {
    waiters.delete(op.id);
    fn(op);
  }
});

// Call `fn` once with the terminal operation. The POST answer may arrive after the
// `operation` events for the same id, so the newest known state wins.
export function track(op, fn) {
  // A POST can finish after expiry closed the stream and abandoned the waiters.
  // Registering a new waiter then would leave an operation at “已排队” forever.
  if (isLocked() || !op || !op.id) { fn(null); return; }
  const known = S.operations.get(op.id);
  if (isTerminal(known)) { fn(known); return; }
  if (isTerminal(op)) { fn(op); return; }
  waiters.set(op.id, fn);
}

export const isWaiting = (id) => waiters.has(id);

// After an event gap: the snapshot lists every unfinished operation; anything else we
// still wait for ended during the gap and is fetched once. Missing (404) or a new
// backend instance means the result is unknown.
export async function reconcile(instanceChanged) {
  clearTimeout(recoveryTimer);
  recoveryTimer = 0;
  let retry = false;
  const startInstance = S.instanceId;
  for (const [id, fn] of [...waiters]) {
    if (instanceChanged) { waiters.delete(id); fn(null); continue; }
    if (S.instanceId !== startInstance) break;
    const pending = S.operations.get(id);
    if (pending && !isTerminal(pending)) continue;
    if (querying.has(id)) continue;
    querying.add(id);
    try {
      const { data } = await api('GET', `/operations/${seg(id)}`);
      if (S.instanceId === startInstance && isTerminal(data?.operation) && waiters.get(id) === fn) {
        waiters.delete(id); fn(data.operation);
      }
    } catch (e) {
      if (S.instanceId !== startInstance) continue;
      if (e.status === 404 && waiters.get(id) === fn) { waiters.delete(id); fn(null); }
      else if (waiters.get(id) === fn && !isLocked()) retry = true;
    } finally {
      querying.delete(id);
    }
  }
  // A transient failure querying a result after a gap must not strand the UI at
  // “已排队”. Only the read-only GET is retried; no command is ever resubmitted.
  if (retry && !isLocked() && S.instanceId === startInstance && waiters.size > 0) {
    recoveryTimer = setTimeout(() => reconcile(false), 2000);
  }
}

export function abandonAll() {
  clearTimeout(recoveryTimer);
  recoveryTimer = 0;
  for (const [id, fn] of [...waiters]) { waiters.delete(id); fn(null); }
}

// Every same-page settings change and project POST shares this queue. Capture the
// draft now, but use the latest confirmed revision only when its turn starts. A
// project load/replacement invalidates queued drafts; neither writes nor conflicts
// are retried automatically.
let settingsQueue = Promise.resolve();
function projectRequest(method, path, patch, { guard = () => true } = {}) {
  const epoch = S.projectEpoch, instanceId = S.instanceId;
  const frozen = JSON.parse(JSON.stringify(patch));
  const live = () => S.projectEpoch === epoch && S.instanceId === instanceId && guard();
  const run = async () => {
    if (!live()) throw new ApiError(409, { code: 'project_changed', message: '当前工程已改变，旧更改未提交' });
    if (sendLock()) throw new ApiError(409, { code: 'not_ready', message: sendLock() });
    const body = { ...frozen, expectedRevision: S.projectRevision };
    if (jsonBytes(body) > (S.limits.maxJsonBodyBytes || 1048576))
      throw new ApiError(413, { code: 'payload_too_large', message: '设置请求超过 1 MiB，请减少条目数据' });
    let response;
    try { response = await api(method, path, body); }
    catch (e) {
      if (live() && (e.code === 'revision_conflict' || e.status === 0 || e.status >= 500))
        emit('settingsConflict', e.detail || {}); // read-only resync, never a PUT retry
      throw e;
    }
    if (method === 'PUT' && !live()) throw new ApiError(409, { code: 'project_changed', message: '工程已改变，忽略旧更改的返回结果' });
    if (method === 'PUT') confirmSettings(frozen, response.data?.projectRevision);
    return response;
  };
  const result = settingsQueue.then(run);
  settingsQueue = result.catch(() => {});
  return result;
}
export async function putSettings(patch, options) {
  const { data } = await projectRequest('PUT', '/projects/settings', patch, options);
  return data.projectRevision;
}
export const postProject = (path, body) => projectRequest('POST', path, body);
export const drainSettings = () => settingsQueue;

// One settings change at a time: each needs the newest revision, and the page redraws
// from the project.updated event. Progress and outcome go to `note`; true on success.
let committing = false;
export async function commitSettings(patch, note, okText) {
  if (committing) { note.textContent = '上一项更改仍在提交，请稍候'; return false; }
  committing = true;
  note.textContent = '正在更新工程…';
  try {
    await putSettings(patch);
    note.textContent = `✓ ${okText}（保存工程后才写入文件）`;
    return true;
  } catch (e) {
    note.textContent = `✕ 未更新：${errorText(e)}`;
    return false;
  } finally { committing = false; }
}

// Text for bytesWritten of send/modbus operations (null = not known).
export const writtenText = (op) => (op && op.bytesWritten != null ? `本地已写 ${op.bytesWritten} 字节` : '写出字节数未知');
