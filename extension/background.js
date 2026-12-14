// AI Hub Sync: background service worker.
// - Uploads pinned-list snapshots from content scripts to the server.
// - Polls the server for navigation requests and opens them in this Chrome profile.
// - Opens pins clicked on the dashboard in this window's claude.ai tab (see hub.js).
// Never reads cookies, Claude credentials or message contents.
import { SERVER_ORIGIN, isAllowedDestination } from './config.js';

const ALARM = 'hub-tick';
const FAST_POLL_MS = 3000;     // while the dashboard is in use
const FAST_WINDOW_MS = 27000;  // a burst lasts until just before the next 30 s alarm
const VERSION = chrome.runtime.getManifest().version;

// ------------------------------------------------------------- storage
const local = {
  async get() { return chrome.storage.local.get(['token', 'installationId', 'account', 'lastSync', 'lastProblem', 'revoked']); },
  set: (v) => chrome.storage.local.set(v),
};

async function rememberHandled(id) {
  const { handled = [] } = await chrome.storage.session.get('handled');
  if (handled.includes(id)) return false;
  handled.push(id);
  await chrome.storage.session.set({ handled: handled.slice(-50) });
  return true;
}

// ----------------------------------------------------------------- API
async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-Hub-Token'] = token;
  const res = await fetch(SERVER_ORIGIN + '/api' + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'omit', cache: 'no-store', redirect: 'error',
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || 'HTTP ' + res.status);
    err.status = res.status; err.code = data && data.code;
    if (res.status === 401 && token) await local.set({ revoked: true, token: null });
    throw err;
  }
  return data;
}

async function authed(path, opts = {}) {
  const { token } = await local.get();
  if (!token) { const e = new Error('Not paired'); e.code = 'not_paired'; throw e; }
  return api(path, { ...opts, token });
}

// ------------------------------------------------------------ syncing
let lastFailureReport = { reason: '', at: 0 };

async function uploadSnapshot(msg) {
  const items = Array.isArray(msg.items) ? msg.items : [];
  try {
    const r = await authed('/sync', {
      method: 'POST',
      body: {
        complete: true, scope: ['code', 'projects', 'recent'].includes(msg.scope) ? msg.scope : 'main', items, skipped: msg.skipped || 0,
        empty_confirmed: items.length === 0 ? true : undefined,
      },
    });
    lastFailureReport = { reason: '', at: 0 };
    await local.set({ lastSync: { at: Date.now(), count: r.count, added: r.added, removed: r.removed }, lastProblem: null });
  } catch (e) {
    if (e.code !== 'not_paired') await local.set({ lastProblem: { at: Date.now(), reason: 'upload failed: ' + e.message } });
  }
}

async function reportFailure(reason) {
  await local.set({ lastProblem: { at: Date.now(), reason } });
  // Don't repeat the same report more than every 10 minutes.
  if (lastFailureReport.reason === reason && Date.now() - lastFailureReport.at < 600000) return;
  lastFailureReport = { reason, at: Date.now() };
  try { await authed('/sync', { method: 'POST', body: { ok: false, reason } }); } catch { /* offline */ }
}

async function claudeTabs() {
  return chrome.tabs.query({ url: 'https://claude.ai/*' });
}

/** Asks open claude.ai tabs to extract now. Returns a short status string. */
async function syncNow() {
  const tabs = await claudeTabs();
  if (!tabs.length) { await reportFailure('no-claude-tab'); return 'no-claude-tab'; }
  let best = null;
  for (const tab of tabs) {
    try {
      const r = await chrome.tabs.sendMessage(tab.id, { type: 'extract-now' });
      if (r && r.state === 'complete') return 'ok';
      best = best || r;
    } catch { /* tab has no content script yet (opened before install) */ }
  }
  if (best && best.state === 'unavailable') { await reportFailure(best.reason); return best.reason; }
  if (best && best.state === 'empty-candidate') return 'checking';
  await reportFailure('no-claude-tab');
  return 'reload-claude-tab';
}

// --------------------------------------------------------- navigation
async function openDestination(url) {
  const [existing] = await chrome.tabs.query({ url: url + '*' });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }
  let win = null;
  try { win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }); } catch { /* none */ }
  if (win && win.id !== undefined) {
    await chrome.tabs.create({ windowId: win.id, url, active: true });
    await chrome.windows.update(win.id, { focused: true });
  } else {
    await chrome.windows.create({ url, focused: true });
  }
}

/**
 * Open a pin clicked on the dashboard in the dashboard's own window, reusing a tab: the tab already
 * showing that conversation if there is one, otherwise the window's most recently used claude.ai tab,
 * otherwise a new tab next to the dashboard.
 */
async function openHere(url, hubTab) {
  const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*', windowId: hubTab.windowId });
  const same = tabs.find((t) => t.url === url || (t.url || '').startsWith(url + '?') || (t.url || '').startsWith(url + '#'));
  const reuse = same || tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  if (reuse) {
    await chrome.tabs.update(reuse.id, same ? { active: true } : { url, active: true });
  } else {
    await chrome.tabs.create({ windowId: hubTab.windowId, index: hubTab.index + 1, url, active: true });
  }
}

async function handleRequest(req) {
  if (!(await rememberHandled(req.id))) return;
  let status = 'opened';
  let detail = null;
  if (!isAllowedDestination(req.url)) {
    status = 'failed'; detail = 'destination rejected';
  } else {
    try { await openDestination(req.url); } catch (e) { status = 'failed'; detail = String(e.message || e).slice(0, 150); }
  }
  try {
    await authed('/navigation/' + encodeURIComponent(req.id) + '/ack', { method: 'POST', body: { status, detail } });
  } catch { /* request will expire; dashboard shows the fallback */ }
}

async function pollOnce() {
  const r = await authed('/navigation/pending');
  await local.set({ account: r.account, revoked: false });
  for (const req of r.requests || []) await handleRequest(req);
  if (r.sync_requested) await syncNow();
  return r;
}

let polling = false;
async function tick() {
  if (polling) return;
  polling = true;
  try {
    const started = Date.now();
    let r = await pollOnce();
    // While the dashboard is in use, keep polling quickly so clicks open promptly.
    // Each fetch and storage call keeps the service worker alive during the burst.
    while (r && r.hot && Date.now() - started < FAST_WINDOW_MS) {
      await new Promise((res) => setTimeout(res, FAST_POLL_MS));
      r = await pollOnce();
    }
  } catch (e) {
    if (e.code !== 'not_paired' && e.status !== 401) await local.set({ lastPoll: { at: Date.now(), error: e.message } });
  } finally {
    polling = false;
  }
}

// ------------------------------------------------------------- events
function ensureAlarm() {
  chrome.alarms.get(ALARM, (a) => { if (!a) chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }); });
}
chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); tick(); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); tick(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) tick(); });
ensureAlarm();

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const fromClaude = sender.tab && sender.url && sender.url.startsWith('https://claude.ai/');
  const fromPopup = !sender.tab && sender.id === chrome.runtime.id;
  if (msg.type === 'snapshot' && fromClaude) { uploadSnapshot(msg); return false; }
  if (msg.type === 'extract-failed' && fromClaude) { reportFailure(String(msg.reason).slice(0, 60)); return false; }
  const fromHub = sender.tab && sender.url && sender.url.startsWith(SERVER_ORIGIN + '/');
  if (msg.type === 'open-here' && fromHub) {
    const url = String(msg.url || '');
    if (!isAllowedDestination(url)) { reply({ ok: false }); return false; }
    openHere(url, sender.tab).then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  if (!fromPopup) return false;

  const respond = (p) => { p.then((v) => reply({ ok: true, ...v }), (e) => reply({ ok: false, error: e.message })); return true; };
  switch (msg.type) {
    case 'status':
      return respond(local.get().then((s) => ({
        server: SERVER_ORIGIN, paired: !!s.token, revoked: !!s.revoked, account: s.account || null,
        lastSync: s.lastSync || null, lastProblem: s.lastProblem || null,
      })));
    case 'pair':
      return respond((async () => {
        const r = await api('/installations/pair', {
          method: 'POST', body: { code: String(msg.code || ''), label: String(msg.label || 'Chrome').slice(0, 60), ext_version: VERSION },
        });
        await local.set({ token: r.token, installationId: r.installation_id, account: r.account, revoked: false, lastSync: null, lastProblem: null });
        tick();
        const result = await syncNow();
        return { account: r.account, sync: result };
      })());
    case 'sync-now':
      return respond(syncNow().then((sync) => ({ sync })));
    case 'unpair':
      return respond((async () => {
        try { await authed('/installations/self', { method: 'DELETE' }); } catch { /* already revoked or offline */ }
        await chrome.storage.local.clear();
        return {};
      })());
    default:
      return false;
  }
});
