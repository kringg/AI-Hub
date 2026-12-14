// Watches claude.ai's sidebar (pinned lists, Claude Code Recents) and the Projects page, and forwards
// complete snapshots to the background worker.
(() => {
  'use strict';
  if (location.origin !== 'https://claude.ai') return;

  const DEBOUNCE_MS = 1500;
  const EMPTY_CONFIRM_MS = 4000;  // "no pinned section" must hold this long before it counts as empty
  const FAIL_REPORT_MS = 20000;   // only report a problem if it persists
  const RESEND_MS = 10 * 60 * 1000;

  let timer = null;
  let lastSig = '';
  let lastSentAt = 0;
  let emptySince = 0;
  let failSince = 0;
  let reportedReason = '';

  function send(msg) {
    try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch { /* extension reloaded; this script is orphaned */ }
  }

  function run(force = false) {
    runExtras(force);
    const r = globalThis.HubExtract.extractPinned(document);
    const t = Date.now();
    if (r.state === 'complete' || (r.state === 'empty-candidate' && emptySince && t - emptySince >= EMPTY_CONFIRM_MS)) {
      const items = r.state === 'complete' ? r.items : [];
      const sig = r.scope + JSON.stringify(items); // the main and Claude Code sidebars are separate lists
      failSince = 0; reportedReason = '';
      if (r.state === 'complete') emptySince = 0;
      if (force || sig !== lastSig || t - lastSentAt > RESEND_MS) {
        lastSig = sig; lastSentAt = t;
        send({ type: 'snapshot', scope: r.scope, items, skipped: r.skipped || 0, empty: items.length === 0 });
      }
      return r;
    }
    if (r.state === 'empty-candidate') {
      if (!emptySince) emptySince = t;
      schedule(EMPTY_CONFIRM_MS + 200);
      return r;
    }
    emptySince = 0;
    if (!failSince) failSince = t;
    if ((force || t - failSince >= FAIL_REPORT_MS) && reportedReason !== r.reason) {
      reportedReason = r.reason;
      send({ type: 'extract-failed', reason: r.reason, scope: r.scope });
    } else if (!force) {
      schedule(FAIL_REPORT_MS + 500);
    }
    return r;
  }

  // Lists that are only ever added to or fully replaced when complete (no empty/failure handling):
  // every project (claude.ai/projects) and the Claude Code sidebar's Recents sessions.
  const extraSigs = {};
  const extraSentAt = {};
  function runExtras(force) {
    for (const fn of [globalThis.HubExtract.extractProjects, globalThis.HubExtract.extractRecentSessions]) {
      const r = fn(document);
      if (r.state !== 'complete') continue;
      const sig = JSON.stringify(r.items);
      const t = Date.now();
      if (force || sig !== extraSigs[r.scope] || t - (extraSentAt[r.scope] || 0) > RESEND_MS) {
        extraSigs[r.scope] = sig; extraSentAt[r.scope] = t;
        send({ type: 'snapshot', scope: r.scope, items: r.items, skipped: r.skipped || 0, empty: false });
      }
    }
  }

  function schedule(ms = DEBOUNCE_MS) {
    clearTimeout(timer);
    timer = setTimeout(() => run(false), ms);
  }

  // Claude is a single-page app: watch for sidebar changes (pin/unpin, rename, expand/collapse).
  // Only mutations inside the sidebar (or ones that mount/unmount it) matter; chat streaming is ignored.
  const SIDEBAR = 'nav, section[data-section]';
  const onProjectsPage = () => location.pathname.replace(/\/$/, '') === '/projects';
  function relevant(m) {
    const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    if (el && (el.closest(SIDEBAR) || (onProjectsPage() && el.closest('main')))) return true;
    for (const list of [m.addedNodes, m.removedNodes]) {
      for (const n of list) {
        if (n.nodeType === 1 && (n.matches(SIDEBAR) || n.querySelector(SIDEBAR))) return true;
      }
    }
    return false;
  }
  const observer = new MutationObserver((mutations) => {
    if (mutations.some(relevant)) schedule();
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-expanded', 'href'] });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg && msg.type === 'extract-now') {
      const r = run(true);
      reply({ state: r.state, reason: r.reason || null, count: r.items ? r.items.length : 0 });
    }
  });

  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath) { lastPath = location.pathname; emptySince = 0; failSince = 0; reportedReason = ''; schedule(2000); }
  }, 1000);

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedule(500); });
  setInterval(() => run(false), 5 * 60 * 1000);
  schedule(2500);
})();
