// Reads the pinned list from Claude's sidebar. Pure DOM reading: no network, no cookies, no message text.
// Checked against claude.ai on 2026-12-14. Claude has two sidebars with different pinned lists:
//   "main"  (claude.ai/...):      section[data-testid="sidebar-pinned"][data-section="pinned"] with chats and Code projects
//   "code"  (claude.ai/code/...): div[data-testid="sidebar-pinned"] with Code projects and Code sessions
// Both contain a [data-group-toggle][aria-expanded] header and one element with [data-row-key] per pin
// (inside ul[data-pinned-rows] on main, directly in the container on code), each holding an
// a[data-row-main-button][href]. Link formats: /chat/<uuid>, /code/project/chan_<id>, /code/session_<id>.
// After in-app navigation the other sidebar stays in the page, hidden: only the on-screen list is read.
// Any doubt returns state "unavailable" so the server keeps the last good snapshot.
(function (g) {
  'use strict';
  const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const KINDS = [
    { kind: 'chat', re: new RegExp('^/chat/(' + UUID + ')/?$', 'i') },
    { kind: 'code', re: /^\/code\/project\/(chan_[A-Za-z0-9]{10,64})\/?$/ },
    { kind: 'session', re: /^\/code\/(session_[A-Za-z0-9]{10,64})\/?$/ },
    { kind: 'project', re: new RegExp('^/project/(' + UUID + ')/?$', 'i') },
  ];
  const CASE_SENSITIVE = new Set(['code', 'session']);

  function parseHref(href) {
    let u;
    try { u = new URL(href, 'https://claude.ai'); } catch { return null; }
    if (u.origin !== 'https://claude.ai') return null;
    for (const k of KINDS) {
      const m = u.pathname.match(k.re);
      if (m) return { kind: k.kind, id: CASE_SENSITIVE.has(k.kind) ? m[1] : m[1].toLowerCase() };
    }
    return null;
  }

  // Also drops private-use code points: icon-font glyphs that Claude's Code sidebar puts in row text.
  function clean(s) {
    return (s || '').replace(/[\u{0}-\u{1f}\u{7f}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2066}-\u{2069}\u{e000}-\u{f8ff}\u{f0000}-\u{10ffff}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  }

  /** Which sidebar a page shows. Each scope is synced and reconciled separately on the server. */
  function scopeOf(doc) {
    const path = (doc.location && doc.location.pathname) || (g.location && g.location.pathname) || '/';
    return path === '/code' || path.startsWith('/code/') ? 'code' : 'main';
  }

  /** Elements matching `selector` (or, if none exist, `fallback`) that are rendered on screen. */
  function shown(doc, selector, fallback) {
    let all = [...doc.querySelectorAll(selector)];
    if (!all.length && fallback) all = [...doc.querySelectorAll(fallback)];
    return all.filter((el) => el.getClientRects().length > 0);
  }

  const isLabelRow = (el) => el.hasAttribute('data-sidebar-group-label') || (el.getAttribute('data-row-key') || '').startsWith('label:');

  /**
   * One element per pin: the innermost [data-row-key] elements that contain a link. Keyed elements
   * that only group other keyed rows (e.g. the main sidebar's "section:" box around Code projects)
   * are skipped, and nested duplicates of one row (the Code sidebar wraps each row twice) count once.
   * Falls back to the top-level <li>s of the pinned lists if the row keys disappear.
   */
  function pinRows(sec) {
    const keyed = [...sec.querySelectorAll('[data-row-key]')].filter((r) => !isLabelRow(r));
    const rows = keyed.filter((r) => !keyed.some((o) => o !== r && r.contains(o) && o.querySelector('a[href]')));
    // Rows with no link at all are only valid if they are still rendering (handled by the caller).
    if (rows.length) return rows;
    let lists = [...sec.querySelectorAll('ul[data-pinned-rows]')];
    if (!lists.length) lists = [...sec.querySelectorAll('ul')].filter((ul) => !ul.parentElement.closest('ul'));
    return lists.flatMap((ul) => [...ul.children].filter((li) => li.tagName === 'LI'));
  }

  function extractPinned(doc) {
    const scope = scopeOf(doc);
    const unavailable = (reason) => ({ state: 'unavailable', reason, scope });
    // After in-app navigation Claude keeps the other sidebar mounted but hidden (e.g. on claude.ai/code
    // the main sidebar's pinned chats are still in the page), so only lists that are on screen count.
    const pinnedLists = shown(doc, '[data-testid="sidebar-pinned"]', 'section[data-section="pinned"]');
    if (pinnedLists.length > 1) return unavailable('pinned-ambiguous');
    const sec = pinnedLists[0];
    if (!sec) {
      // No pinned list. Claude omits it when nothing is pinned, but it is also absent while the
      // sidebar loads or is hidden. Only call it "empty" when the Recents list is on screen.
      // (The Code sidebar shows Recents without links when it has none, so look for the header too.)
      const recents = shown(doc, '[data-testid="sidebar-recents"]', 'section[data-section="recents"]')[0];
      if (recents && (recents.querySelector('a[href]') || recents.querySelector('[data-group-toggle]'))) return { state: 'empty-candidate', scope };
      return unavailable('sidebar-not-rendered');
    }
    const toggle = sec.querySelector('[data-group-toggle]');
    if (!toggle) return unavailable('pinned-structure-changed');
    if (toggle.getAttribute('aria-expanded') !== 'true') return unavailable('pinned-collapsed');
    if (sec.querySelector('[aria-busy="true"]')) return unavailable('loading');
    // A "show more"/"view all" control outside the rows would mean the list is truncated.
    for (const b of sec.querySelectorAll('button, a')) {
      if (b === toggle || b.hasAttribute('aria-haspopup') || b.closest('li')) continue;
      const row = b.closest('[data-row-key]');
      if (row && !isLabelRow(row)) continue;
      if (/\b(more|all)\b/i.test(b.textContent || '')) return unavailable('pinned-truncated');
    }
    const rows = pinRows(sec);
    if (!rows.length) return unavailable('pinned-list-missing');

    const items = [];
    const seen = new Set();
    let skipped = 0;
    for (const row of rows) {
      const a = row.querySelector('a[data-row-main-button][href]') || row.querySelector('a[href]');
      if (!a) return unavailable('loading'); // a row without a link is still rendering
      const parsed = parseHref(a.getAttribute('href'));
      if (!parsed) { skipped++; continue; }
      const key = parsed.kind + ':' + parsed.id;
      if (seen.has(key)) continue;
      // The Code sidebar puts the title in [data-row-label] and a session's status ("Running",
      // "Awaiting input") and icon beside it in the same link; the main sidebar's links hold only the title.
      const title = clean((a.querySelector('[data-row-label]') || a).textContent);
      if (!title) return unavailable('untitled-row');
      seen.add(key);
      items.push({ kind: parsed.kind, id: parsed.id, title });
    }
    // If nothing is recognizable the link format probably changed: never report that as "no pins".
    if (!items.length) return unavailable('unrecognized-links');
    return { state: 'complete', items, skipped, scope };
  }

  /**
   * Every project, from the Projects page (claude.ai/projects). Each link holds two spans: the project
   * name, then the account's name. Only read while the page shows active (not archived) projects.
   * An empty page is never reported: it can't be told apart from a list that hasn't loaded.
   */
  function extractProjects(doc) {
    const path = ((doc.location && doc.location.pathname) || (g.location && g.location.pathname) || '').replace(/\/$/, '');
    const scope = 'projects';
    const unavailable = (reason) => ({ state: 'unavailable', reason, scope });
    if (path !== '/projects') return unavailable('not-projects-page');
    const main = doc.querySelector('main');
    if (!main) return unavailable('loading');
    for (const b of main.querySelectorAll('button')) {
      if (/archived/i.test(b.textContent || '') && (b.getAttribute('aria-pressed') === 'true' || b.getAttribute('data-state') === 'on' || b.getAttribute('aria-checked') === 'true')) {
        return unavailable('showing-archived');
      }
    }
    if (main.querySelector('[aria-busy="true"]')) return unavailable('loading');
    const items = []; const seen = new Set(); let skipped = 0;
    for (const a of main.querySelectorAll('a[href]')) {
      const parsed = parseHref(a.getAttribute('href'));
      if (!parsed || (parsed.kind !== 'code' && parsed.kind !== 'project')) { if (/\/project\//.test(a.getAttribute('href'))) skipped++; continue; }
      const key = parsed.kind + ':' + parsed.id;
      if (seen.has(key)) continue;
      const nameEl = a.querySelector(':scope > span > span') || a;
      const title = clean(nameEl.textContent);
      if (!title) return unavailable('untitled-row');
      seen.add(key);
      items.push({ kind: parsed.kind, id: parsed.id, title });
    }
    if (!items.length) return unavailable('no-projects-rendered');
    return { state: 'complete', items, skipped, scope };
  }

  /**
   * Claude Code sessions listed under Recents in the Claude Code sidebar (claude.ai/code pages), newest
   * first. The server keeps sessions that later drop off this list, so the hub accumulates all of them.
   */
  function extractRecentSessions(doc) {
    const scope = 'recent';
    const unavailable = (reason) => ({ state: 'unavailable', reason, scope });
    if (scopeOf(doc) !== 'code') return unavailable('not-code-page');
    const lists = shown(doc, '[data-testid="sidebar-recents"]');
    if (lists.length !== 1) return unavailable(lists.length ? 'recents-ambiguous' : 'recents-not-rendered');
    const sec = lists[0];
    const toggle = sec.querySelector('[data-group-toggle]');
    if (toggle && toggle.getAttribute('aria-expanded') !== 'true') return unavailable('recents-collapsed');
    if (sec.querySelector('[aria-busy="true"]')) return unavailable('loading');
    const items = []; const seen = new Set();
    for (const a of sec.querySelectorAll('a[href]')) {
      const parsed = parseHref(a.getAttribute('href'));
      if (!parsed || parsed.kind !== 'session' || seen.has(parsed.id)) continue;
      // Title only: rows also carry a status ("Running", "Awaiting input") and an icon glyph.
      const title = clean((a.querySelector('[data-row-label]') || a.querySelector('[dir]') || a).textContent);
      if (!title) return unavailable('untitled-row');
      seen.add(parsed.id);
      items.push({ kind: 'session', id: parsed.id, title });
    }
    if (!items.length) return unavailable('no-recent-sessions');
    return { state: 'complete', items, skipped: 0, scope };
  }

  g.HubExtract = { extractPinned, extractProjects, extractRecentSessions, parseHref, scopeOf };
})(globalThis);
