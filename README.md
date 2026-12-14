# AI Hub

Pinned Claude conversations from two (or more) Claude accounts in one private dashboard at
**https://ai.kringg.com**, with one-click opening in the right Chrome profile on desktop and a PWA for iPhone.
Spec: `Claude-Hub.md` (original project specification).

```
Chrome profile A → claude.ai (account A) → AI Hub Sync extension ─┐
                                                                     ├→ ai.kringg.com (PHP + SQLite) → dashboard / PWA
Chrome profile B → claude.ai (account B) → AI Hub Sync extension ─┘
```

The server stores only pinned titles and links. It never sees Claude passwords, cookies, tokens, or message text.

## Layout

| Path | What |
|---|---|
| `server/public/` | Web root (`~/www/ai`): static dashboard shell, `api.php` front controller, PWA files |
| `server/app/` | PHP application (`~/private/claude-hub/app`, outside the web root) |
| `~/private/claude-hub/data/hub.sqlite` | Database (created on first request; never in the web root) |
| `extension/` | Chrome MV3 extension, loaded unpacked in each Chrome profile |
| `tools/deploy.sh` | Deploys `server/` to the host over SSH |
| `tools/api_test.sh` | 60-check end-to-end API test (dev instance only) |
| `tools/mock-server.mjs` | Dashboard preview with fake data (`node tools/mock-server.mjs`) |
| `tools/make_icons.py` | Regenerates all icons |

## Setup

1. **Set the dashboard login** (run it yourself; the password is read without echo):
   `ssh -t kringg php84.cli ~/private/claude-hub/app/cli.php set-password <login>`
2. Open https://ai.kringg.com, sign in, then **Settings → Add an account** once per Claude account. Pick a name and a color for each.
3. In **each** Chrome profile: open `chrome://extensions`, turn on Developer mode, click **Load unpacked**, and choose `extension/`.
4. In the dashboard, open **Settings → (account) → Pair a Chrome profile**. Then, in the Chrome profile signed in to *that* Claude
   account, click the AI Hub icon and enter the code. The extension syncs as soon as a claude.ai tab is open.
5. iPhone: open https://ai.kringg.com in Safari, then Share → **Add to Home Screen**.

Other CLI commands: `status`, `pairing-code <account id>` (pair without opening the dashboard), `sign-out-everywhere`.

## How it behaves

- **What the hub lists:** per account, in sections Projects, Claude Code (all sessions), then Pinned Chats. Each comes from a
  separate list ("scope") the extension reads while the page is open in that Chrome profile:
  - `projects`: every project on **claude.ai/projects** (name only; replaced on each read, so deleted projects drop off).
    Updates only when that page is opened.
  - `recent`: Code sessions in the **Claude Code sidebar's Recents** (any claude.ai/code page). That list only shows recent
    sessions, so the server *accumulates* them (newest first, kept after they leave Recents, capped at 500). Sessions deleted
    in Claude stay in the hub. The library page (claude.ai/code/sessions) can't be read: its rows carry no links.
  - `main` / `code`: the pinned lists of the two sidebars (below). Pinned chats come only from these.
- **Sync:** the content script watches Claude's pinned list (`[data-testid="sidebar-pinned"]`, one `[data-row-key]` row per pin).
  claude.ai has two sidebars with different pinned lists: the main one (chats, Code projects) and the Claude Code one at
  claude.ai/code (Code projects and Code sessions). Each is synced and reconciled separately and merged on the dashboard, so
  Code session pins appear after the profile has had a claude.ai/code page open.
  It sends a snapshot only when the list is complete. A collapsed Pinned group, a hidden sidebar, rows still loading,
  or unrecognized links all count as *unavailable*: the server keeps the last good snapshot and the dashboard shows a warning.
  "Nothing pinned" is accepted only when the Recents list has rendered and the pinned section stays absent for 4 s,
  and the server additionally requires `empty_confirmed`.
- **Desktop open:** a pin opens in the browser showing the dashboard. If that Chrome profile has AI Hub Sync installed,
  its `hub.js` content script takes plain clicks and reuses the window's claude.ai tab (the tab already showing that
  conversation, else the most recently used claude.ai tab, else a new tab next to the dashboard). Without the extension
  every click opens a new tab: claude.ai's `Cross-Origin-Opener-Policy: same-origin` clears tab names, so a page can't
  target an existing tab. The server's navigation queue (`/api/navigation`) still exists but the dashboard no longer uses it.
- **Mobile:** rows are plain links to `https://claude.ai/...`. iOS decides whether the Claude app or Safari opens them;
  the account label shows which account the pin belongs to.
- **Stale data:** accounts not synced in 24 h are flagged; failed refreshes say when the shown data was loaded.
  The service worker caches only the app shell, never API responses.

## Security notes

Session cookie `__Host-hub_session` (Secure, HttpOnly, SameSite=Lax), with a CSRF header plus an Origin check on every mutation.
Mutations require a JSON content type. Login is rate-limited (10 attempts per 15 min per IP). Extension tokens are 256-bit,
stored as SHA-256 hashes, scoped to one account, and revocable from Settings. Conversation URLs are rebuilt server-side
from a validated kind + id, so stored links can only point at `https://claude.ai/`. Titles are rendered with `textContent`.
CSP: `script-src 'self'`.

## Known limits

- Selectors were checked against claude.ai on 2026-12-14; Claude UI changes can break extraction. It fails safe
  (warning, data kept), and fixes go in `extension/extract.js`.
- Pins changed on the phone appear only after a desktop profile with the extension has claude.ai open.
- On iPhone, pins set to open in Safari use `x-safari-https://`, and iOS opens a new Safari tab each time; nothing in the page can change that.
- Review Claude's terms before relying on automated extraction.
