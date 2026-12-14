'use strict';
(() => {
  // ---------------------------------------------------------------- setup
  const $ = (id) => document.getElementById(id);
  const LS = {
    get(k, d) { try { const v = JSON.parse(localStorage.getItem('hub:' + k)); return v ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem('hub:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  };
  const state = {
    csrf: null, login: null,
    accounts: [], pins: [],
    serverOffset: 0, loadedAt: 0, loadError: null, loading: true,

    phoneOpen: LS.get('phoneOpen', {}),               // per device, per account id: 'app' (default) or 'safari'
  };
  // Phones and tablets open links directly; only desktop routes through the Chrome extension.
  const MOBILE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
    || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
  const PALETTE = ['#d97757', '#4f7cff', '#2fa37a', '#a259e6', '#e0a526', '#e5484d', '#0ea5b7', '#6b7280'];
  const CLAUDE_URL = /^https:\/\/claude\.ai\/(chat\/[0-9a-f-]{36}|code\/project\/chan_[A-Za-z0-9]{10,64}|code\/session_[A-Za-z0-9]{10,64}|project\/[0-9a-f-]{36})$/;
  const REASONS = {
    'pinned-collapsed': 'the Pinned group is collapsed in Claude’s sidebar (expand it)',
    'sidebar-not-rendered': 'Claude’s sidebar isn’t visible (window too narrow or sidebar closed)',
    'pinned-structure-changed': 'Claude’s page layout changed; the extension needs an update',
    'pinned-list-missing': 'Claude’s page layout changed; the extension needs an update',
    'unrecognized-links': 'pinned links have an unrecognized format; the extension needs an update',
    'pinned-truncated': 'the pinned list is truncated in the sidebar',
    'pinned-ambiguous': 'Claude showed two pinned lists at once; the extension needs an update',
    'loading': 'Claude was still loading',
    'untitled-row': 'some pinned rows had no title yet',
    'no-claude-tab': 'no claude.ai tab is open in that Chrome profile',
    'not-signed-in': 'that Chrome profile isn’t signed in to Claude',
  };

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, sv);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const serverNow = () => Date.now() / 1000 + state.serverOffset;
  function ago(ts) {
    if (!ts) return 'never';
    const s = Math.max(0, Math.round(serverNow() - ts));
    if (s < 45) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const reasonText = (r) => REASONS[r] || r;
  const acctById = (id) => state.accounts.find((a) => a.id === id);
  const safeUrl = (u) => (typeof u === 'string' && CLAUDE_URL.test(u) ? u : null);

  // ------------------------------------------------------------------ API
  class ApiError extends Error {}
  async function api(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-CSRF-Token'] = state.csrf || '';
    let res;
    try {
      res = await fetch('/api' + path, {
        method, headers, credentials: 'same-origin', cache: 'no-store',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      const e = new ApiError(navigator.onLine ? 'Couldn’t reach the server' : 'You’re offline');
      e.network = true;
      throw e;
    }
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) {
      const e = new ApiError((data && data.error) || 'Request failed (' + res.status + ')');
      e.status = res.status; e.code = data && data.code;
      if (res.status === 401 && path !== '/login') { state.csrf = null; showLogin('Your session ended. Sign in again.'); e.handled = true; }
      throw e;
    }
    return data;
  }

  // --------------------------------------------------------------- toasts
  function toast(message, opts = {}) {
    const box = h('div', { class: 'toast', role: 'status' });
    $('toasts').append(box);
    let timer = null;
    const t = {
      update(msg, o = {}) {
        box.replaceChildren(
          o.spinner ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : null,
          h('div', { class: 'toast-body' }, h('p', null, msg),
            (o.actions || []).length ? h('div', { class: 'toast-actions' }, o.actions.map((a) => a.href
              ? h('a', { class: 'btn small', href: a.href, target: '_blank', rel: 'noopener noreferrer', onclick: () => t.close() }, a.label)
              : h('button', { class: 'btn small', type: 'button', onclick: () => { a.onClick(); if (!a.keep) t.close(); } }, a.label))) : null),
          h('button', { class: 'toast-x', type: 'button', 'aria-label': 'Dismiss', onclick: () => t.close() }, '×'));
        clearTimeout(timer);
        const ms = o.timeout ?? 5000;
        if (ms > 0) timer = setTimeout(() => t.close(), ms);
        return t;
      },
      close() { clearTimeout(timer); box.remove(); },
    };
    return t.update(message, opts);
  }

  async function copyLink(url) {
    try { await navigator.clipboard.writeText(url); toast('Link copied.', { timeout: 2000 }); }
    catch { toast('Couldn’t copy automatically. Long-press the row to copy its link.', { timeout: 4000 }); }
  }

  // --------------------------------------------------------- opening pins
  // Links open in this browser. With AI Hub Sync installed in this Chrome profile, its hub.js takes
  // plain clicks and reuses the window's claude.ai tab; otherwise each opens in a new tab.
  function onRowClick(e, pin) {
    if (!safeUrl(pin.url)) e.preventDefault();
  }

  // ------------------------------------------------------------- loading
  async function refresh() {
    try {
      const d = await api('/pins');
      state.accounts = d.accounts;
      state.pins = d.pins;
      state.serverOffset = d.server_time - Date.now() / 1000;
      state.loadedAt = Date.now();
      state.loadError = null;
    } catch (e) {
      if (e.handled) return;
      state.loadError = e;
    } finally {
      state.loading = false;
    }
    render();
    if ($('settings').open && !$('settings').contains(document.activeElement?.closest('input'))) renderSettings();
  }

  async function syncAll() {
    const btn = $('sync-btn');
    btn.disabled = true;
    try {
      const targets = state.accounts.filter((a) => a.paired);
      if (!targets.length) { toast('No Chrome profiles are paired yet. Open Settings to pair one.'); return; }
      await Promise.all(targets.map((a) => api(`/accounts/${a.id}/sync-request`, { method: 'POST', body: {} }).catch(() => null)));
      const offline = targets.filter((a) => !a.online).map((a) => a.display_name);
      toast(offline.length
        ? `Sync requested. ${offline.join(' and ')} ${offline.length > 1 ? 'are' : 'is'} offline and will sync when that Chrome profile is next open.`
        : 'Sync requested. Pins update once each extension checks in (up to 30 s).', { timeout: 6000 });
      await refresh();
      for (const wait of [5000, 12000, 20000]) { await sleep(wait); await refresh(); }
    } catch (e) {
      if (!e.handled) toast('Sync request failed: ' + e.message);
    } finally {
      btn.disabled = false;
    }
  }

  // -------------------------------------------------------------- render
  function accountStatus(a) {
    if (!a.paired && !a.last_successful_sync_at) return { cls: 'idle', text: 'Not paired' };
    if (!a.last_successful_sync_at) return { cls: 'warn', text: 'Never synced' };
    const synced = 'synced ' + ago(a.last_successful_sync_at);
    if (a.stale) return { cls: 'warn', text: 'Stale · ' + synced };
    if (a.last_warning) return { cls: 'warn', text: 'Sync problem · ' + synced };
    return { cls: 'ok', text: synced[0].toUpperCase() + synced.slice(1) };
  }

  /** An account's section header: name, pin count, then its sync status and extension connection. */
  function groupHead(a, count) {
    const st = accountStatus(a);
    const conn = a.paired ? (a.online ? 'Extension online' : 'Extension offline, last seen ' + ago(a.last_seen_at)) : 'No paired Chrome profile';
    return h('h3', { class: 'group-head', style: { '--c': a.color } },
      h('span', { class: 'dot' }), a.display_name, h('span', { class: 'muted' }, ' · ' + count),
      h('span', { class: 'group-status ' + st.cls, title: conn }, st.text,
        a.paired ? h('span', { class: 'conn ' + (a.online ? 'on' : 'off'), 'aria-label': conn }) : null));
  }

  // Refresh the "x min ago" text in the headers.
  function renderStatus() { if (!state.loading && state.accounts.length) renderList(); }

  function renderBanners() {
    const items = [];
    if (state.loadError) {
      items.push(h('div', { class: 'banner error' },
        state.loadError.message + '. ',
        state.loadedAt ? `Showing items loaded at ${clock(state.loadedAt)}; they may be out of date.` : 'Nothing could be loaded yet.',
        ' ', h('button', { class: 'link', type: 'button', onclick: refresh }, 'Retry')));
    }
    for (const a of state.accounts) {
      const hasPins = state.pins.some((p) => p.account_id === a.id);
      if (a.last_warning && a.last_successful_sync_at) {
        items.push(h('div', { class: 'banner warn' }, h('strong', null, a.display_name + ': '),
          `the last sync attempt (${ago(a.last_warning_at)}) failed because ${reasonText(a.last_warning)}. `,
          `Showing items from the last successful sync, ${ago(a.last_successful_sync_at)}.`));
      } else if (a.last_warning) {
        items.push(h('div', { class: 'banner warn' }, h('strong', null, a.display_name + ': '),
          `couldn’t sync because ${reasonText(a.last_warning)}.`));
      } else if (a.stale && hasPins) {
        items.push(h('div', { class: 'banner warn' }, h('strong', null, a.display_name + ': '),
          `items were last synced ${ago(a.last_successful_sync_at)} and may be out of date. Open claude.ai in that Chrome profile to sync.`));
      }
      if (a.last_skipped_count > 0) {
        items.push(h('div', { class: 'banner info' }, h('strong', null, a.display_name + ': '),
          `${a.last_skipped_count} item${a.last_skipped_count > 1 ? 's are' : ' is'} of a type AI Hub doesn’t support yet and ${a.last_skipped_count > 1 ? 'were' : 'was'} skipped.`));
      }
    }
    $('banners').replaceChildren(...items);
  }

  const SECTIONS = [
    { label: 'Projects', kinds: ['code', 'project'] },
    { label: 'Claude Code', kinds: ['session'] },
    { label: 'Pinned Chats', kinds: ['chat'] },
  ];

  /** Pins in display order: by account, then each account's pin order. */
  function orderedPins() {
    const order = new Map(state.accounts.map((a, i) => [a.id, i]));
    return [...state.pins].sort((a, b) => (order.get(a.account_id) - order.get(b.account_id)) || (a.position - b.position));
  }

  function pinRow(pin) {
    const a = acctById(pin.account_id);
    const url = safeUrl(pin.url);
    // On a phone, an account can be set to open in Safari instead of the Claude app, so that account
    // stays signed in in Safari while the app stays on the other one: no account switching.
    const inSafari = MOBILE && url && state.phoneOpen[pin.account_id] === 'safari';
    return h('li', { class: 'row' + (a && a.stale ? ' is-stale' : ''), style: { '--c': a ? a.color : '#888' } },
      h('a', {
        class: 'row-main', href: inSafari ? 'x-safari-' + url : (url || '#'),
        target: inSafari ? null : '_blank', rel: 'noopener noreferrer',
        title: inSafari ? `Open in Safari (${a ? a.display_name : ''} account)` : `Open (${a ? a.display_name : ''} account)`,
        onclick: (e) => onRowClick(e, pin),
      },
      h('span', { class: 'bar', 'aria-hidden': 'true' }),
      kindIcon(pin.kind),  // the icon carries the type; the account is the section
      h('span', { class: 'row-text' }, h('span', { class: 'row-title' }, pin.title))),
      h('button', { class: 'icon-btn', type: 'button', title: 'Copy link', 'aria-label': 'Copy link to ' + pin.title, onclick: () => url && copyLink(url) }, copyIcon()));
  }

  /** A 24×24 line icon drawn from path data, in the current text color. */
  function lineIcon(paths, size, cls) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size)); svg.setAttribute('aria-hidden', 'true');
    if (cls) svg.setAttribute('class', cls);
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.8');
      p.setAttribute('stroke-linejoin', 'round'); p.setAttribute('stroke-linecap', 'round');
      svg.append(p);
    }
    return svg;
  }

  function copyIcon() { return lineIcon(['M9 9h10v10H9z', 'M5 15V5h10'], 18); }

  // Leading icon per pin type: chat = speech bubble, project = folder, Claude Code project = folder with </>,
  // Claude Code session = </>.
  const KIND_ICONS = {
    chat: ['M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5z'],
    project: ['M3.5 7A1.5 1.5 0 0 1 5 5.5h4.5l2 2.5H19A1.5 1.5 0 0 1 20.5 9.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z'],
    code: ['M3.5 7A1.5 1.5 0 0 1 5 5.5h4.5l2 2.5H19A1.5 1.5 0 0 1 20.5 9.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z', 'M10 11.5 8 13.5l2 2', 'M14 11.5l2 2-2 2'],
    session: ['M8.5 7.5 4 12l4.5 4.5', 'M15.5 7.5 20 12l-4.5 4.5', 'M13.5 5.5l-3 13'],
  };
  function kindIcon(kind) {
    const svg = lineIcon(KIND_ICONS[kind] || KIND_ICONS.chat, 18, 'kind-icon');
    const label = { chat: 'Chat', project: 'Project', code: 'Claude Code project', session: 'Claude Code session' }[kind] || 'Chat';
    svg.removeAttribute('aria-hidden'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label);
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'title'); t.textContent = label; svg.prepend(t);
    return svg;
  }

  function emptyState(title, text, action) {
    return h('div', { class: 'empty' }, h('h2', null, title), text ? h('p', { class: 'muted' }, text) : null, action || null);
  }

  function renderList() {
    const list = $('list');
    if (state.loading) { list.replaceChildren(h('div', { class: 'empty muted' }, 'Loading…')); return; }
    if (!state.accounts.length) {
      list.replaceChildren(state.loadError ? emptyState('Nothing to show', 'Pins appear once the server can be reached.')
        : emptyState('Add your Claude accounts', 'Create one entry per Claude account, then pair the Chrome extension in each account’s Chrome profile.',
          h('button', { class: 'primary', type: 'button', onclick: openSettings }, 'Open settings')));
      return;
    }
    const pins = orderedPins();
    const out = [];
    for (const a of state.accounts) {
      const group = pins.filter((p) => p.account_id === a.id);
      out.push(groupHead(a, group.length));
      if (!group.length) {
        out.push(h('p', { class: 'group-empty muted' }, a.last_successful_sync_at ? 'Nothing synced from this account yet.'
          : 'Not synced yet: pair the extension in this account’s Chrome profile and open claude.ai there.'));
        continue;
      }
      // Sections in SECTIONS order; within each, the server's order (sessions newest first).
      for (const sec of SECTIONS) {
        const items = group.filter((p) => sec.kinds.includes(p.kind));
        if (!items.length) continue;
        out.push(h('h4', { class: 'sub-head muted' }, sec.label));
        out.push(h('ul', { class: 'rows' }, items.map(pinRow)));
      }
    }
    list.replaceChildren(...out);
  }

  function render() {
    renderStatus();
    renderBanners();
    renderList();
    $('foot').textContent = state.loadedAt ? `Updated ${clock(state.loadedAt)}${state.login ? ' · signed in as ' + state.login : ''}` : '';
  }

  // ------------------------------------------------------------ settings
  function openSettings() {
    renderSettings();
    if (!$('settings').open) $('settings').showModal();
  }

  async function mutate(fn, okMsg) {
    try { await fn(); if (okMsg) toast(okMsg, { timeout: 2500 }); await refresh(); renderSettings(); }
    catch (e) { if (!e.handled) toast(e.message); }
  }

  function renderSettings() {
    const body = $('settings-body');
    const cards = state.accounts.map((a) => {
      const name = h('input', { value: a.display_name, maxlength: 40, 'aria-label': 'Account name' });
      const saveName = () => {
        const v = name.value.trim();
        if (v && v !== a.display_name) mutate(() => api('/accounts/' + a.id, { method: 'PATCH', body: { display_name: v } }), 'Renamed.');
      };
      name.addEventListener('change', saveName);
      const custom = h('input', { type: 'color', value: a.color, 'aria-label': 'Custom color', title: 'Custom color' });
      custom.addEventListener('change', () => mutate(() => api('/accounts/' + a.id, { method: 'PATCH', body: { color: custom.value } })));
      const pairBox = h('div', { class: 'pair-box', hidden: true });
      let deleteArmed = false;
      const delBtn = h('button', { class: 'danger small', type: 'button' }, 'Delete account');
      delBtn.addEventListener('click', () => {
        if (!deleteArmed) {
          deleteArmed = true;
          delBtn.textContent = 'Click again to delete ' + a.display_name + ' and its synced items';
          setTimeout(() => { deleteArmed = false; delBtn.textContent = 'Delete account'; }, 5000);
          return;
        }
        mutate(() => api('/accounts/' + a.id, { method: 'DELETE' }), 'Account deleted.');
      });
      return h('section', { class: 'card', style: { '--c': a.color } },
        h('div', { class: 'card-row' }, h('span', { class: 'dot big' }), name),
        h('div', { class: 'swatches', role: 'group', 'aria-label': 'Color' },
          PALETTE.map((c) => h('button', {
            type: 'button', class: 'swatch', style: { '--c': c }, 'aria-label': 'Color ' + c, 'aria-pressed': String(c === a.color),
            onclick: () => mutate(() => api('/accounts/' + a.id, { method: 'PATCH', body: { color: c } })),
          })), custom),
        h('p', { class: 'muted small' },
          a.last_successful_sync_at ? `Last successful sync ${ago(a.last_successful_sync_at)} (${a.last_snapshot_count} items).` : 'Never synced.',
          a.last_warning ? ` Last problem: ${reasonText(a.last_warning)}.` : ''),
        MOBILE ? h('h4', null, 'On this phone, open items in') : null,
        MOBILE ? h('div', { class: 'seg', role: 'group', 'aria-label': 'Open items in' }, [['app', 'Claude app'], ['safari', 'Safari']].map(([v, label]) =>
          h('button', {
            type: 'button', class: 'seg-btn', 'aria-pressed': String((state.phoneOpen[a.id] || 'app') === v),
            onclick: () => {
              state.phoneOpen = { ...state.phoneOpen, [a.id]: v };
              LS.set('phoneOpen', state.phoneOpen);
              renderList(); renderSettings();
            },
          }, label))) : null,
        MOBILE && state.phoneOpen[a.id] === 'safari'
          ? h('p', { class: 'muted small' }, `Sign in to claude.ai in Safari as ${a.display_name} once; it stays signed in there.`) : null,
        h('h4', null, 'Paired Chrome profiles'),
        a.installations.length
          ? h('ul', { class: 'insts' }, a.installations.map((i) => h('li', null,
            h('span', { class: 'conn ' + (i.online ? 'on' : 'off') }),
            h('span', null, i.label, h('span', { class: 'muted small' }, ` · ${i.online ? 'online' : 'last seen ' + ago(i.last_seen_at)}${i.ext_version ? ' · v' + i.ext_version : ''}`)),
            h('button', { class: 'link danger', type: 'button', onclick: () => mutate(() => api('/installations/' + i.id, { method: 'DELETE' }), 'Revoked.') }, 'Revoke'))))
          : h('p', { class: 'muted small' }, 'None yet.'),
        pairBox,
        h('div', { class: 'card-actions' },
          h('button', {
            class: 'small', type: 'button', onclick: async () => {
              try {
                const r = await api(`/accounts/${a.id}/pairing-code`, { method: 'POST', body: {} });
                pairBox.hidden = false;
                pairBox.replaceChildren(
                  h('p', null, `In the Chrome profile signed in to ${a.display_name}’s Claude account, click the AI Hub extension icon and enter:`),
                  h('p', { class: 'code' }, r.code),
                  h('p', { class: 'muted small' }, `Single use. Expires at ${clock(r.expires_at * 1000)}.`));
              } catch (e) { if (!e.handled) toast(e.message); }
            },
          }, 'Pair a Chrome profile'),
          delBtn));
    });

    const addName = h('input', { placeholder: 'e.g. Work', maxlength: 40, 'aria-label': 'New account name' });
    const addForm = h('form', { class: 'card add' }, h('h4', null, 'Add an account'), h('div', { class: 'card-row' }, addName,
      h('button', { class: 'primary small', type: 'submit' }, 'Add')));
    addForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = addName.value.trim();
      if (!v) return;
      const used = new Set(state.accounts.map((a) => a.color));
      const color = PALETTE.find((c) => !used.has(c)) || PALETTE[0];
      mutate(() => api('/accounts', { method: 'POST', body: { display_name: v, color } }), 'Account added.');
    });

    const deviceCard = MOBILE ? null : h('section', { class: 'card' },
      h('h4', null, 'Chrome extension'),
      h('p', { class: 'small' },
        h('a', { href: '/api/extension.zip', download: '' }, 'Download AI Hub Sync (.zip)'),
        h('span', { class: 'muted' }, ' · Unzip it into a folder you’ll keep, then in chrome://extensions turn on Developer mode and choose Load unpacked.')));

    body.replaceChildren(...[deviceCard, ...cards, state.accounts.length < 10 ? addForm : null].filter(Boolean),
      h('div', { class: 'card-actions end' },
        h('span', { class: 'muted small' }, 'Signed in as ' + (state.login || '')),
        h('button', {
          class: 'small', type: 'button', onclick: async () => {
            try { await api('/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
            $('settings').close();
            state.csrf = null; state.accounts = []; state.pins = [];
            showLogin('Signed out.');
          },
        }, 'Sign out')));
  }

  // ---------------------------------------------------------------- views
  function showLogin(note) {
    $('boot').hidden = true;
    $('app').hidden = true;
    $('login').hidden = false;
    if (note) $('login-note').textContent = note;
    $('login-error').textContent = '';
    setTimeout(() => $('login-name').focus(), 0);
  }

  function showApp() {
    $('boot').hidden = true;
    $('login').hidden = true;
    $('app').hidden = false;
  }

  function wire() {
    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.submitter || $('login-form').querySelector('button');
      btn.disabled = true;
      $('login-error').textContent = '';
      try {
        const r = await api('/login', { method: 'POST', body: { login: $('login-name').value, password: $('login-password').value } });
        $('login-password').value = '';
        state.csrf = r.csrf; state.login = r.login; state.loading = true;
        showApp(); render(); await refresh();
      } catch (err) {
        $('login-error').textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });
    $('sync-btn').addEventListener('click', syncAll);
    $('settings-btn').addEventListener('click', openSettings);
    $('settings-close').addEventListener('click', () => $('settings').close());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.csrf && Date.now() - state.loadedAt > 15000) refresh();
    });
    window.addEventListener('online', () => state.csrf && refresh());
    window.addEventListener('offline', () => { state.loadError = new ApiError('You’re offline'); render(); });
    setInterval(() => { if (document.visibilityState === 'visible' && state.csrf) refresh(); }, 60000);
    setInterval(() => { if (state.csrf) renderStatus(); }, 30000); // keep "x min ago" fresh
  }

  async function boot() {
    wire();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    try {
      const s = await api('/session');
      if (!s.authenticated) {
        showLogin(s.setup_complete ? null : 'No login has been set up yet. Run the set-password command on the server first.');
        return;
      }
      state.csrf = s.csrf; state.login = s.login;
      showApp(); render(); await refresh();
    } catch (e) {
      if (e.handled) return;
      showApp();
      state.loading = false; state.loadError = e;
      render();
    }
  }

  boot();
})();
