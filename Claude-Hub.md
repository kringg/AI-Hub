# Claude Hub — Project Specification

## Objective

Build a private, self-hosted web application that combines pinned Claude conversations from two completely separate Claude accounts into one searchable dashboard, accessible from desktop and iPhone. Minimize account switching without sharing authentication cookies or passwords.

## Architecture

```text
Chrome profile A → Claude account A → Sync extension A ─┐
                                                        ├→ Private HTTPS API → Database
Chrome profile B → Claude account B → Sync extension B ─┘                         │
                                                                                  ↓
                                                                  Responsive web dashboard / PWA
```

Each Chrome profile remains independently authenticated with Claude. Install the same extension in both profiles and pair each installation with a distinct account record on the server. The server stores conversation metadata, not Claude credentials or message contents.

## MVP requirements

- Display all pinned conversations from both accounts in one list.
- Assign each account a customizable name and color.
- Search conversation titles and filter by account.
- Preserve pin ordering within each account; offer a predictable combined sort.
- Open conversations with one click on desktop, using the correct Chrome profile when its extension is online.
- Show last successful sync time and connection status for each account.
- Provide manual refresh and automatic synchronization when supported by the Claude interface.
- Support mobile and desktop layouts and installation as a PWA on iOS.
- Protect the dashboard and API with authentication and HTTPS.

## Dashboard UI

Use a minimal, responsive interface with a header, search field, account filter (All / Account A / Account B), sync status, and conversation rows. Each row contains a title, account label/color, and open action. Settings allow account renaming, pairing/revoking extensions, and manual sync. Include empty, offline, stale-data, and error states. Do not present stale data as current.

## Chrome extension

Use Manifest V3. Request only necessary permissions for Claude and the configured server. The content script reads pinned conversation titles and links from the authenticated Claude interface. A background service worker sends snapshots to the server and handles navigation requests. Store the installation's account identifier and revocable API token locally, separately in each profile.

### Synchronization

1. Inspect the live Claude web interface to determine how pinned conversations are rendered. No supported consumer pin-list API is assumed.
2. Extract only pinned conversation metadata, validating that links belong to Claude.
3. Send a complete snapshot when the pinned list is reliably available, on explicit refresh, and after detected changes (debounced).
4. Reconcile snapshots atomically per account. Remove missing pins only when a complete, valid snapshot has been confirmed. Never treat a loading state, collapsed sidebar, partial list, or selector failure as an empty snapshot.
5. Retain the last successful snapshot when extraction fails and surface a warning.

DOM selectors and completeness detection must be tested against the current Claude UI. Changes made on mobile may not synchronize until an authenticated desktop session refreshes. Avoid undocumented private APIs for the initial version.

### Desktop account routing

When a user clicks a conversation, the dashboard creates a short-lived navigation request addressed to the paired extension for that account. The extension retrieves pending requests via authenticated polling or another supported mechanism, validates the destination, opens or focuses the conversation in its own Chrome profile, and acknowledges the request. Use unique request IDs, expiry, and deduplication. Chrome MV3 service workers can suspend; test wake-up behavior and latency rather than assuming a persistent connection. If the target profile is closed or unavailable, offer the direct link and explain that the user may need to open the correct profile manually. Do not claim navigation succeeded until acknowledged.

## iPhone support

Serve a responsive PWA with a web app manifest, icons, and an appropriate service worker. Allow installation through Safari's Add to Home Screen feature. The dashboard can display synchronized pins without a desktop session being online, but the data may be stale. On mobile, open the Claude conversation URL directly rather than sending a desktop navigation request. Test whether iOS opens the Claude app or browser and whether the correct account is selected. Automatic mobile account switching is not guaranteed; provide an account label and a copy-link fallback. Avoid caching private conversation metadata in the service worker by default.

## Proposed data model

| Entity | Fields |
|---|---|
| Users | id, login identifier, created_at |
| Accounts | id, user_id, display_name, color, last_successful_sync_at |
| Installations | id, account_id, token_hash, last_seen_at, revoked_at |
| Pins | account_id, conversation_id, title, url, position, updated_at |
| Navigation requests | id, account_id, conversation_id, status, created_at, expires_at, acknowledged_at |

Use a unique key on (account_id, conversation_id). All account and pin access must be scoped to the authenticated owner. Installation tokens should be scoped to their paired account.

## Proposed API

These routes are illustrative and can be adapted to the hosting stack.

| Method | Route | Purpose |
|---|---|---|
| GET | /api/accounts | List owned accounts and sync status |
| GET | /api/pins | Retrieve combined pinned list |
| POST | /api/installations/pair | Exchange a short-lived pairing code for a scoped token |
| POST | /api/sync | Submit a validated account snapshot |
| POST | /api/navigation | Request desktop conversation navigation |
| GET | /api/navigation/pending | Retrieve requests for the paired installation |
| POST | /api/navigation/{id}/ack | Acknowledge navigation outcome |
| DELETE | /api/installations/{id} | Revoke a paired installation |

## Security and privacy

- Require HTTPS, authenticated dashboard sessions, and revocable, narrowly scoped installation tokens.
- Use secure, HttpOnly session cookies for the dashboard, CSRF protection for session-authenticated mutations, and rate limiting.
- Never collect Claude passwords, session cookies, authentication tokens, or chat message contents.
- Treat titles and URLs as private data; escape titles when rendering and validate destinations against an explicit Claude HTTPS origin and supported conversation paths.
- Prevent cross-account access, open redirects, replayed navigation requests, and unauthorized snapshot updates.
- Do not embed secrets in frontend code. Hash installation tokens at rest and avoid logging tokens or sensitive metadata.
- Provide account deletion and token revocation. Review Claude's applicable terms before deploying automated extraction.

## Implementation phases

1. **Discovery:** Confirm server stack, inspect Claude's current pinned-list UI, and test conversation deep links across desktop profiles and iOS.
2. **Dashboard:** Build authenticated responsive UI, database, and API; test with mock data.
3. **Extension:** Implement pairing and snapshot extraction; validate synchronization with both actual accounts.
4. **Routing:** Implement desktop navigation queue, acknowledgments, expiry, and offline fallbacks.
5. **Mobile:** Add PWA support and test link handling on iPhone.
6. **Hardening:** Test authorization, malformed snapshots, stale data, pin/unpin changes, extension revocation, and deployment over HTTPS.

## Acceptance criteria

- Both accounts' pins appear in one dashboard without logging either desktop profile out.
- Searching and filtering work across the combined list.
- Pin/unpin changes reconcile correctly after successful sync; failed extraction does not erase existing data.
- Clicking a pin on desktop opens it in the correct available profile or clearly reports a fallback.
- The dashboard is usable on iPhone, identifies the required account, and provides direct links.
- Unauthenticated visitors cannot retrieve private metadata; one installation cannot modify the other account's pins.
- No Claude credentials or message contents are transmitted to the server.

## Open decisions and limitations

- Hosting stack is not yet specified (PHP/MySQL, Node.js, Python, or another stack). Choose the implementation after confirming the server environment.
- The account names, colors, dashboard domain, authentication method, and sync frequency remain configurable decisions.
- Automatic pin extraction and desktop routing require live testing; neither is verified yet.
- iOS account switching cannot be guaranteed by a standalone webpage.
- This is a design specification, not an implemented or tested application.

## Future enhancements

Optional custom favorites, folders, drag-and-drop ordering, keyboard shortcuts, and additional accounts. Keep the first release focused on unified pins and reliable navigation.
