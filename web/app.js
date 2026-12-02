// app.js: page entry (docs/API.md §2, §3, §10; ARCHITECTURE.md #ui). The one-time launch
// code is read from the URL fragment and removed from the address bar before anything
// else, then exchanged for a Bearer kept only in sessionStorage. After that: snapshot,
// event stream, views. Any 401 stops the stream and disables everything.
import { $ } from './util.js';
import { api, exchange, loadStoredSession, useSession, dropSession, lockApi, setUnauthorizedHandler, errorText } from './api.js';
import { S, on, setSync, applySnapshot, isLocked } from './state.js';
import { startEvents, stopEvents } from './events.js';
import { abandonAll } from './ops.js';
import { initDialogs } from './dialogs.js';
import { initTerminal } from './terminal.js';
import { initSendbar } from './sendbar.js';
import { initChannels } from './channels.js';
import { initChannelDialog } from './channel-dialog.js';
import { initModbus } from './modbus.js';
import { initModbusFrames } from './modbus-frames.js';
import { initAnalysis } from './analysis.js';
import { initPresets } from './presets.js';
import { initSettings } from './settings.js';

const launchCode = location.hash.length > 1 ? location.hash.slice(1) : '';
if (location.hash) history.replaceState(null, '', location.pathname + location.search);

const VIEWS = ['terminal', 'modbus', 'analysis', 'settings'];
const RETRY_MS = [1000, 2000, 5000, 10000];
const THEME_KEY = 'edt.theme';
const narrow = matchMedia('(max-width: 760px)');
const darkMedia = matchMedia('(prefers-color-scheme: dark)');
let themePref = 'system'; // 'system' | 'light' | 'dark'
let expiryTimer = 0;

function readStoredTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function effectiveDark() {
  return themePref === 'dark' || (themePref === 'system' && darkMedia.matches);
}

function applyTheme(pref, persist = false) {
  themePref = pref === 'light' || pref === 'dark' ? pref : 'system';
  const root = document.documentElement;
  if (themePref === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', themePref);
  if (persist) {
    try {
      if (themePref === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, themePref);
    } catch { /* ignore storage quota/privacy errors */ }
  }
  const isDark = effectiveDark();
  const moon = $('theme-ico-moon');
  const sun = $('theme-ico-sun');
  if (moon) moon.hidden = isDark;
  if (sun) sun.hidden = !isDark;
  const btn = $('btn-theme');
  if (btn) {
    const label = isDark ? '切换为浅色主题' : '切换为深色主题';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
  const sel = $('set-theme');
  if (sel && sel.value !== themePref) sel.value = themePref;
}

function banner(text, tone = 'bad') {
  const b = $('banner');
  b.className = `banner ${tone}`;
  b.textContent = text || '';
  b.hidden = !text;
}

// Controls that need the session are disabled; view-only ones (inside [data-keep]) stay.
function disableAll() {
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  for (const n of document.querySelectorAll('button, input, select, textarea')) if (!n.closest('[data-keep]')) n.disabled = true;
}

function expire() {
  if (S.sync === 'expired') return;
  stopEvents();
  lockApi();
  dropSession();
  clearTimeout(expiryTimer);
  setSync('expired');
  abandonAll(); // pending results become 结果未知; nothing is resent
  disableAll();
  banner('会话已过期，请从通知区域重新打开');
}

function shutdown() {
  stopEvents();
  clearTimeout(expiryTimer);
  setSync('shutdown');
  abandonAll();
  disableAll();
  banner('服务已退出：重新启动程序后，从通知区域图标打开调试页面');
}

function noSession(text) {
  setSync('nosession');
  disableAll();
  banner(text);
}

// Local fallback for the server's session_expired event (times are server-relative).
function armExpiry() {
  clearTimeout(expiryTimer);
  const exp = String(S.sessionExpiresAtUs);
  const now = String(S.serverTimeUs);
  if (!/^\d+$/.test(exp) || !/^\d+$/.test(now)) return;
  const ms = Number((BigInt(exp) - BigInt(now)) / 1000n);
  if (ms > 0 && ms < 2 ** 31 - 2000) expiryTimer = setTimeout(expire, ms + 1000);
}

function onSnapshot(data, instanceChanged) {
  armExpiry();
  if (instanceChanged) banner('后端已重启：之前未完成的操作结果未知，未自动重发', 'info');
}

// ---- views and the narrow-window drawer ----
function setDrawer(open, restoreFocus = true) {
  const was = document.body.classList.contains('drawer-open');
  document.body.classList.toggle('drawer-open', open);
  $('btn-menu').setAttribute('aria-expanded', String(open));
  if (open) {
    $('drawer').setAttribute('role', 'dialog');
    $('drawer').setAttribute('aria-modal', 'true');
  } else {
    $('drawer').removeAttribute('role');
    $('drawer').removeAttribute('aria-modal');
  }
  $('main').inert = open;
  if (open && !was) (document.querySelector('#drawer [aria-current="page"]') || $('btn-drawer-close')).focus();
  if (!open && was && restoreFocus) $('btn-menu').focus();
}

function show(view, moveFocus) {
  if (!VIEWS.includes(view)) return;
  for (const v of VIEWS) {
    $(`view-${v}`).hidden = v !== view;
    if (v === view) $(`nav-${v}`).setAttribute('aria-current', 'page'); else $(`nav-${v}`).removeAttribute('aria-current');
  }
  if (document.body.classList.contains('drawer-open')) setDrawer(false, false);
  if (moveFocus) $(`view-${view}`).querySelector('h2').focus();
}

function renderSync() {
  const t = { starting: '正在连接本机服务…', syncing: '⟳ 正在同步事件…' }[S.sync] || '';
  $('sync-note').textContent = t;
  $('sync-note').hidden = !t;
}

function initShell() {
  applyTheme(readStoredTheme(), false);
  darkMedia.addEventListener('change', () => applyTheme(themePref, false));
  const themeBtn = $('btn-theme');
  if (themeBtn) themeBtn.addEventListener('click', () => applyTheme(effectiveDark() ? 'light' : 'dark', true));
  const themeSel = $('set-theme');
  if (themeSel) themeSel.addEventListener('change', (e) => applyTheme(e.target.value, true));

  for (const v of VIEWS) $(`nav-${v}`).addEventListener('click', () => show(v, narrow.matches));
  on('view', (v) => show(v, true));
  $('btn-menu').addEventListener('click', () => setDrawer(!document.body.classList.contains('drawer-open')));
  $('btn-drawer-close').addEventListener('click', () => setDrawer(false));
  $('drawer-backdrop').addEventListener('click', () => setDrawer(false));
  $('channel-list').addEventListener('click', (e) => { if (narrow.matches && e.target.closest('.chan')) setDrawer(false); });
  document.addEventListener('keydown', (e) => {
    if (!document.body.classList.contains('drawer-open') || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') { e.preventDefault(); setDrawer(false); return; }
    if (e.key !== 'Tab') return;
    const controls = [...$('drawer').querySelectorAll('button, input, select, textarea, a[href], [tabindex]')]
      .filter((n) => !n.disabled && n.tabIndex >= 0 && n.getClientRects().length > 0);
    if (!controls.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    const active = document.activeElement;
    if (!$('drawer').contains(active) || (e.shiftKey ? active === first : active === last)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  });
  narrow.addEventListener('change', () => { if (!narrow.matches) setDrawer(false, false); });
  on('sync', renderSync);
  renderSync();
}

async function boot() {
  if (launchCode) {
    try {
      useSession(await exchange(launchCode));
    } catch (e) {
      if (e.code === 'shutting_down') { shutdown(); return; }
      const stored = loadStoredSession();
      if (!stored) {
        // API.md §2 item 5: any 401 (here invalid_code) gets the documented prompt.
        noSession(e.status === 0 ? '无法连接本机服务：确认程序仍在运行，再从通知区域图标打开'
          : e.status === 401 ? '会话已过期，请从通知区域重新打开'
            : `无法建立会话：${errorText(e)}`);
        return;
      }
      useSession(stored, false);
    }
  } else {
    const stored = loadStoredSession();
    if (!stored) { noSession('请从通知区域图标打开调试页面'); return; }
    useSession(stored, false);
  }
  for (let i = 0; ; i++) {
    try {
      applySnapshot((await api('GET', '/snapshot')).data);
      break;
    } catch (e) {
      if (e.status === 401 || isLocked()) return; // expire() has run
      if (e.code === 'shutting_down') { shutdown(); return; }
      banner(`无法读取本机服务状态：${errorText(e)}。正在重试…`, 'info');
      await new Promise((r) => setTimeout(r, RETRY_MS[Math.min(i, RETRY_MS.length - 1)]));
    }
  }
  banner('');
  armExpiry();
  startEvents({ onExpired: expire, onShutdown: shutdown, onSnapshot });
}

setUnauthorizedHandler(() => expire());
initDialogs();
initTerminal();
initSendbar();
initChannels();
initChannelDialog();
initModbus();
initModbusFrames();
initAnalysis();
initPresets();
initSettings();
initShell();
boot();
