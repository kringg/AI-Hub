import { SERVER_ORIGIN } from './config.js';

const $ = (id) => document.getElementById(id);
const REASONS = {
  'pinned-collapsed': 'The Pinned group is collapsed in Claude’s sidebar. Expand it to sync.',
  'sidebar-not-rendered': 'Claude’s sidebar isn’t visible. Widen the window or open the sidebar.',
  'no-claude-tab': 'Open claude.ai in this profile to sync.',
  'reload-claude-tab': 'Reload your claude.ai tab (it was open before the extension was installed).',
  'checking': 'No pinned section found; confirming nothing is pinned…',
  'unrecognized-links': 'Claude’s link format changed; the extension needs an update.',
  'pinned-structure-changed': 'Claude’s page layout changed; the extension needs an update.',
  'pinned-list-missing': 'Claude’s page layout changed; the extension needs an update.',
  'pinned-truncated': 'The pinned list is truncated in the sidebar.',
  'pinned-ambiguous': 'Claude showed two pinned lists at once; the extension needs an update.',
  'loading': 'Claude was still loading. Try again in a moment.',
  'untitled-row': 'Some pinned rows hadn’t loaded titles yet. Try again.',
};
const explain = (r) => REASONS[r] || r;

function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' d ago';
}

function say(text, err = false) { $('msg').textContent = text || ''; $('msg').className = err ? 'err' : ''; }
const send = (msg) => chrome.runtime.sendMessage(msg);

async function render() {
  const s = await send({ type: 'status' });
  $('dashboard').href = SERVER_ORIGIN + '/';
  $('unpaired').hidden = s.paired;
  $('paired').hidden = !s.paired;
  if (!s.paired) {
    if (s.revoked) $('unpaired-note').textContent = 'This browser’s pairing was revoked. Pair again with a new code from the dashboard.';
    return;
  }
  $('acct-name').textContent = s.account ? s.account.display_name : 'unknown account';
  $('dot').style.background = s.account && /^#[0-9a-f]{6}$/i.test(s.account.color) ? s.account.color : '#888';
  $('last-sync').textContent = s.lastSync ? `${ago(s.lastSync.at)} · ${s.lastSync.count} pinned` : 'Not yet';
  $('problem').textContent = s.lastProblem && (!s.lastSync || s.lastProblem.at > s.lastSync.at) ? explain(s.lastProblem.reason) : 'OK';
}

$('pair-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter; btn.disabled = true; say('Pairing…');
  const r = await send({ type: 'pair', code: $('code').value, label: $('label').value.trim() || 'Chrome' });
  btn.disabled = false;
  if (!r.ok) return say(r.error, true);
  say(r.sync === 'ok' ? `Paired with ${r.account.display_name} and synced.` : `Paired with ${r.account.display_name}. ${explain(r.sync)}`);
  render();
});

$('sync').addEventListener('click', async () => {
  $('sync').disabled = true; say('Syncing…');
  const r = await send({ type: 'sync-now' });
  $('sync').disabled = false;
  if (!r.ok) return say(r.error, true);
  say(r.sync === 'ok' ? 'Synced.' : explain(r.sync), r.sync !== 'ok' && r.sync !== 'checking');
  setTimeout(render, 800);
});

let armed = false;
$('unpair').addEventListener('click', async () => {
  if (!armed) { armed = true; $('unpair').textContent = 'Click again to unpair'; setTimeout(() => { armed = false; $('unpair').textContent = 'Unpair this browser'; }, 4000); return; }
  await send({ type: 'unpair' });
  say('Unpaired.');
  render();
});

render();
