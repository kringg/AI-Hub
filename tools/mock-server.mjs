// UI preview with fake data (no PHP needed): node tools/mock-server.mjs  ->  http://localhost:8790
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const ROOT = new URL('../server/public/', import.meta.url).pathname;
const now = () => Math.floor(Date.now() / 1000);
const accounts = [
  { id: 1, display_name: 'Personal', color: '#d97757', position: 0, last_successful_sync_at: now() - 240, last_snapshot_count: 4, last_skipped_count: 0, last_warning: null, last_warning_at: null, sync_requested_at: null, stale: false, paired: true, online: true, last_seen_at: now() - 20, installations: [{ id: 1, label: 'MacBook · Personal', ext_version: '0.1.0', created_at: now() - 9000, last_seen_at: now() - 20, online: true }] },
  { id: 2, display_name: 'Work', color: '#4f7cff', position: 1, last_successful_sync_at: now() - 3 * 86400, last_snapshot_count: 3, last_skipped_count: 0, last_warning: 'pinned-collapsed', last_warning_at: now() - 600, sync_requested_at: null, stale: true, paired: true, online: false, last_seen_at: now() - 7200, installations: [{ id: 2, label: 'MacBook · Work', ext_version: '0.1.0', created_at: now() - 9000, last_seen_at: now() - 7200, online: false }] },
];
const u = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const pins = [
  { account_id: 1, conversation_id: 'code:chan_01AAAAAAAAAAAAAAAAAAAAAAAA', kind: 'code', title: 'Reflection', url: 'https://claude.ai/code/project/chan_01AAAAAAAAAAAAAAAAAAAAAAAA', position: 0, first_seen_at: now() - 9000, updated_at: now() },
  { account_id: 1, conversation_id: `chat:${u(1)}`, kind: 'chat', title: 'Weekend trip planning <b>not bold</b>', url: `https://claude.ai/chat/${u(1)}`, position: 1, first_seen_at: now() - 5000, updated_at: now() },
  { account_id: 1, conversation_id: `chat:${u(2)}`, kind: 'chat', title: 'A very long pinned conversation title that should truncate nicely on a narrow phone screen', url: `https://claude.ai/chat/${u(2)}`, position: 2, first_seen_at: now() - 100, updated_at: now() },
  { account_id: 2, conversation_id: `chat:${u(3)}`, kind: 'chat', title: 'Q1 roadmap draft', url: `https://claude.ai/chat/${u(3)}`, position: 0, first_seen_at: now() - 8000, updated_at: now() },
  { account_id: 2, conversation_id: `chat:${u(4)}`, kind: 'chat', title: 'Café pricing analysis', url: `https://claude.ai/chat/${u(4)}`, position: 1, first_seen_at: now() - 7000, updated_at: now() },
];
const navs = new Map();
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const json = (d, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
  if (path.startsWith('/api/')) {
    const p = path.slice(4);
    if (p === '/session') return json({ authenticated: true, login: 'preview', csrf: 'x', setup_complete: true });
    if (p === '/pins') return json({ server_time: now(), accounts, pins });
    if (p === '/navigation' && req.method === 'POST') { const id = 'n' + Date.now() + 'aaaaaaaaaaaaaaaa'; navs.set(id, Date.now()); return json({ id, status: 'pending' }, 201); }
    if (p.startsWith('/navigation/')) { const t = navs.get(p.split('/')[2]); return json({ status: t && Date.now() - t > 2500 ? 'opened' : 'claimed' }); }
    if (p.endsWith('/pairing-code')) return json({ code: 'K7QM-3XPD', expires_at: now() + 600 });
    return json({ ok: true });
  }
  const file = normalize(join(ROOT, path === '/' ? 'index.html' : path));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  try { const body = await readFile(file); res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' }); res.end(body); }
  catch { res.writeHead(404); res.end('not found'); }
}).listen(8790, '127.0.0.1', () => console.log('preview on http://localhost:8790'));
