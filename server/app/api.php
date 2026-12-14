<?php
declare(strict_types=1);

function hub_main(): void
{
    security_headers();
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
    try {
        if (!is_https() && !cfg('dev')) fail(403, 'HTTPS required', 'https_required');
        if (!str_starts_with($path, '/api/')) fail(404, 'Not found');
        hub_route($method, substr($path, 4));
    } catch (HttpError $e) {
        json_out(['error' => $e->getMessage(), 'code' => $e->errorCode], $e->status);
    } catch (Throwable $e) {
        // Exception messages never include request bodies or tokens.
        error_log('claude-hub: ' . get_class($e) . ': ' . $e->getMessage() . ' at ' . basename($e->getFile()) . ':' . $e->getLine());
        json_out(['error' => 'Server error', 'code' => 'server_error'], 500);
    }
}

function hub_route(string $method, string $path): void
{
    $id = '([A-Za-z0-9_-]{16,64})';
    $routes = [
        ['GET',    '#^/session$#',                       'api_session'],
        ['GET',    '#^/extension\.zip$#',               'api_extension_zip'],
        ['POST',   '#^/login$#',                         'api_login'],
        ['POST',   '#^/logout$#',                        'api_logout'],
        ['GET',    '#^/pins$#',                          'api_pins'],
        ['GET',    '#^/accounts$#',                      'api_accounts'],
        ['POST',   '#^/accounts$#',                      'api_account_create'],
        ['PATCH',  '#^/accounts/(\d+)$#',                'api_account_update'],
        ['DELETE', '#^/accounts/(\d+)$#',                'api_account_delete'],
        ['POST',   '#^/accounts/(\d+)/pairing-code$#',   'api_pairing_code'],
        ['POST',   '#^/accounts/(\d+)/sync-request$#',   'api_sync_request'],
        ['POST',   '#^/installations/pair$#',            'api_pair'],
        ['DELETE', '#^/installations/self$#',            'api_installation_self_revoke'],
        ['DELETE', '#^/installations/(\d+)$#',           'api_installation_revoke'],
        ['POST',   '#^/sync$#',                          'api_sync'],
        ['POST',   '#^/navigation$#',                    'api_nav_create'],
        ['GET',    '#^/navigation/pending$#',            'api_nav_pending'],
        ['GET',    "#^/navigation/$id$#",                'api_nav_status'],
        ['POST',   "#^/navigation/$id/ack$#",            'api_nav_ack'],
    ];
    $pathMatched = false;
    foreach ($routes as [$m, $re, $fn]) {
        if (!preg_match($re, $path, $mm)) continue;
        $pathMatched = true;
        if ($m !== $method) continue;
        $fn(...array_slice($mm, 1));
        return;
    }
    if ($pathMatched) fail(405, 'Method not allowed');
    fail(404, 'Not found');
}

// ------------------------------------------------------------------ auth

function api_session(): void
{
    $s = current_session();
    json_out([
        'authenticated' => (bool) $s,
        'login'         => $s['login'] ?? null,
        'csrf'          => $s['csrf'] ?? null,
        'setup_complete'=> (bool) q1('SELECT 1 AS x FROM users LIMIT 1'),
        'version'       => HUB_VERSION,
    ]);
}

function api_login(): void
{
    check_same_origin();
    rate_limit('login-ip:' . client_ip(), 10, 900);
    rate_limit('login-all', 50, 900);
    $in = body_json();
    $login = clean_text($in['login'] ?? null, 100, 'login');
    $password = $in['password'] ?? null;
    if (!is_string($password) || $password === '' || strlen($password) > 1024) fail(400, 'password is required');

    $user = q1('SELECT * FROM users WHERE login = ?', [$login]);
    // Verify against a throwaway hash when the login is unknown, so timing doesn't reveal valid logins.
    $hash = $user['password_hash'] ?? password_hash(rand_token(16), PASSWORD_DEFAULT);
    if (!password_verify($password, $hash) || !$user) fail(401, 'Incorrect login or password', 'bad_credentials');
    if (password_needs_rehash($user['password_hash'], PASSWORD_DEFAULT)) {
        q('UPDATE users SET password_hash = ? WHERE id = ?', [password_hash($password, PASSWORD_DEFAULT), $user['id']]);
    }

    $t = now();
    $token = rand_token(32);
    $csrf = rand_token(24);
    $exp = $t + cfg('session_days') * 86400;
    q('DELETE FROM sessions WHERE expires_at < ?', [$t]);
    q('INSERT INTO sessions (token_hash, user_id, csrf, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
        [token_hash($token), $user['id'], $csrf, $t, $exp, $t]);
    set_session_cookie($token, $exp);
    json_out(['authenticated' => true, 'login' => $user['login'], 'csrf' => $csrf]);
}

function api_logout(): void
{
    $s = require_user(true);
    q('DELETE FROM sessions WHERE token_hash = ?', [$s['token_hash']]);
    set_session_cookie('', 1);
    json_out(['ok' => true]);
}

/** The Chrome extension as a zip (built by tools/deploy.sh), for signed-in users only. */
function api_extension_zip(): void
{
    require_user();
    $file = dirname(HUB_APP) . '/ai-hub-extension.zip';
    if (!is_file($file)) fail(404, 'The extension package has not been deployed yet');
    $ver = json_decode((string) @file_get_contents('zip://' . $file . '#manifest.json'), true)['version'] ?? 'latest';
    header('Content-Type: application/zip');
    header('Content-Disposition: attachment; filename="ai-hub-extension-' . preg_replace('/[^0-9.]/', '', (string) $ver) . '.zip"');
    header('Content-Length: ' . filesize($file));
    header('Cache-Control: no-store');
    readfile($file);
}

// -------------------------------------------------------------- accounts

function owned_account(array $s, string|int $accountId): array
{
    $a = q1('SELECT * FROM accounts WHERE id = ? AND user_id = ?', [(int) $accountId, $s['user_id']]);
    if (!$a) fail(404, 'Account not found');
    return $a;
}

function account_view(array $a): array
{
    $t = now();
    $insts = qall('SELECT id, label, ext_version, created_at, last_seen_at FROM installations
                   WHERE account_id = ? AND revoked_at IS NULL ORDER BY id', [$a['id']]);
    $lastSeen = null;
    foreach ($insts as &$i) {
        $i['online'] = $i['last_seen_at'] !== null && $t - $i['last_seen_at'] <= cfg('online_seconds');
        if ($i['last_seen_at'] !== null) $lastSeen = max($lastSeen ?? 0, $i['last_seen_at']);
    }
    unset($i);
    $synced = $a['last_successful_sync_at'];
    return [
        'id'                      => $a['id'],
        'display_name'            => $a['display_name'],
        'color'                   => $a['color'],
        'position'                => $a['position'],
        'last_successful_sync_at' => $synced,
        'last_snapshot_count'     => $a['last_snapshot_count'],
        'last_skipped_count'      => $a['last_skipped_count'],
        'last_warning'            => $a['last_warning'],
        'last_warning_at'         => $a['last_warning_at'],
        'sync_requested_at'       => $a['sync_requested_at'],
        'stale'                   => $synced === null || $t - $synced > cfg('stale_hours') * 3600,
        'paired'                  => count($insts) > 0,
        'online'                  => $lastSeen !== null && $t - $lastSeen <= cfg('online_seconds'),
        'last_seen_at'            => $lastSeen,
        'installations'           => $insts,
    ];
}

function user_accounts(int $userId): array
{
    return array_map('account_view', qall('SELECT * FROM accounts WHERE user_id = ? ORDER BY position, id', [$userId]));
}

function api_accounts(): void
{
    $s = require_user();
    json_out(['server_time' => now(), 'accounts' => user_accounts($s['user_id'])]);
}

function api_account_create(): void
{
    $s = require_user(true);
    $in = body_json();
    $name = clean_text($in['display_name'] ?? null, 40, 'display_name');
    $color = clean_color($in['color'] ?? null);
    $count = (int) q('SELECT COUNT(*) FROM accounts WHERE user_id = ?', [$s['user_id']])->fetchColumn();
    if ($count >= cfg('max_accounts')) fail(409, 'Account limit reached');
    q('INSERT INTO accounts (user_id, display_name, color, position, created_at) VALUES (?, ?, ?, ?, ?)',
        [$s['user_id'], $name, $color, $count, now()]);
    $a = owned_account($s, (int) db()->lastInsertId());
    json_out(['account' => account_view($a)], 201);
}

function api_account_update(string $id): void
{
    $s = require_user(true);
    $a = owned_account($s, $id);
    $in = body_json();
    if (array_key_exists('display_name', $in)) $a['display_name'] = clean_text($in['display_name'], 40, 'display_name');
    if (array_key_exists('color', $in)) $a['color'] = clean_color($in['color']);
    if (array_key_exists('position', $in)) $a['position'] = int_param($in['position'], 'position');
    q('UPDATE accounts SET display_name = ?, color = ?, position = ? WHERE id = ?',
        [$a['display_name'], $a['color'], $a['position'], $a['id']]);
    json_out(['account' => account_view($a)]);
}

function api_account_delete(string $id): void
{
    $s = require_user(true);
    $a = owned_account($s, $id);
    q('DELETE FROM accounts WHERE id = ?', [$a['id']]); // cascades to pins, installations, codes, requests
    json_out(['ok' => true]);
}

function api_sync_request(string $id): void
{
    $s = require_user(true);
    $a = owned_account($s, $id);
    q('UPDATE accounts SET sync_requested_at = ? WHERE id = ?', [now(), $a['id']]);
    json_out(['ok' => true]);
}

// ---------------------------------------------------------- installations

const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function normalize_pair_code(string $code): string
{
    return preg_replace('/[^A-Z0-9]/', '', strtoupper($code));
}

function api_pairing_code(string $id): void
{
    $s = require_user(true);
    $a = owned_account($s, $id);
    $raw = '';
    for ($i = 0; $i < 8; $i++) $raw .= PAIR_ALPHABET[random_int(0, strlen(PAIR_ALPHABET) - 1)];
    $exp = now() + cfg('pair_ttl_seconds');
    tx(function () use ($a, $raw, $exp) {
        q('DELETE FROM pairing_codes WHERE account_id = ? OR expires_at < ?', [$a['id'], now()]);
        q('INSERT INTO pairing_codes (code_hash, account_id, expires_at) VALUES (?, ?, ?)', [token_hash($raw), $a['id'], $exp]);
    });
    json_out(['code' => substr($raw, 0, 4) . '-' . substr($raw, 4), 'expires_at' => $exp]);
}

function api_pair(): void
{
    rate_limit('pair-ip:' . client_ip(), 20, 900);
    $in = body_json();
    $code = normalize_pair_code(is_string($in['code'] ?? null) ? $in['code'] : '');
    if (strlen($code) !== 8) fail(400, 'Enter the 8-character pairing code', 'bad_code');
    $label = clean_text($in['label'] ?? 'Chrome', 60, 'label');
    $ver = clean_text($in['ext_version'] ?? '', 20, 'ext_version', false);
    $token = 'hub_' . rand_token(32);
    $result = tx(function () use ($code, $label, $ver, $token) {
        $row = q1('SELECT * FROM pairing_codes WHERE code_hash = ? AND expires_at >= ?', [token_hash($code), now()]);
        if (!$row) return null;
        q('DELETE FROM pairing_codes WHERE code_hash = ?', [$row['code_hash']]); // single use
        q('INSERT INTO installations (account_id, label, token_hash, ext_version, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
            [$row['account_id'], $label, token_hash($token), $ver ?: null, now(), now()]);
        return ['installation_id' => (int) db()->lastInsertId(), 'account_id' => $row['account_id']];
    });
    if (!$result) fail(400, 'That pairing code is wrong or has expired', 'bad_code');
    $a = q1('SELECT id, display_name, color FROM accounts WHERE id = ?', [$result['account_id']]);
    json_out(['token' => $token, 'installation_id' => $result['installation_id'], 'account' => $a], 201);
}

function api_installation_revoke(string $id): void
{
    $s = require_user(true);
    $i = q1('SELECT i.id FROM installations i JOIN accounts a ON a.id = i.account_id
             WHERE i.id = ? AND a.user_id = ? AND i.revoked_at IS NULL', [(int) $id, $s['user_id']]);
    if (!$i) fail(404, 'Installation not found');
    q('UPDATE installations SET revoked_at = ? WHERE id = ?', [now(), $i['id']]);
    json_out(['ok' => true]);
}

function api_installation_self_revoke(): void
{
    $i = require_installation();
    q('UPDATE installations SET revoked_at = ? WHERE id = ?', [now(), $i['id']]);
    json_out(['ok' => true]);
}

// ------------------------------------------------------------------ pins

function api_pins(): void
{
    $s = require_user();
    q('UPDATE users SET dashboard_seen_at = ? WHERE id = ?', [now(), $s['user_id']]);
    json_out(['server_time' => now(), 'accounts' => user_accounts($s['user_id']), 'pins' => merged_pins($s['user_id'])]);
}

/**
 * The dashboard list: one row per item per account, grouped Claude Code sessions, then projects (Code and
 * claude.ai), then pinned chats. Items reach the server through several lists ("scopes"):
 *   main     pinned list of the main claude.ai sidebar
 *   code     pinned list of the Claude Code sidebar
 *   projects every project on claude.ai/projects (replaced on each read)
 *   recent   Code sessions seen in the Claude Code sidebar's Recents (accumulated, newest first)
 * An item in several lists appears once, in the position of the first list in that order:
 * recent and projects first (they hold everything), then main, then code.
 */
function merged_pins(int $userId): array
{
    $rows = qall("SELECT p.account_id, p.scope, p.conversation_id, p.kind, p.title, p.url, p.position, p.first_seen_at, p.updated_at
                  FROM pins p JOIN accounts a ON a.id = p.account_id
                  WHERE a.user_id = ?
                  ORDER BY a.position, a.id,
                           CASE p.kind WHEN 'session' THEN 0 WHEN 'code' THEN 1 WHEN 'project' THEN 1 ELSE 2 END,
                           CASE p.scope WHEN 'recent' THEN 0 WHEN 'projects' THEN 0 WHEN 'main' THEN 1 ELSE 2 END,
                           p.position", [$userId]);
    $out = [];
    $seen = [];
    $pos = [];
    foreach ($rows as $r) {
        $key = $r['account_id'] . '|' . $r['conversation_id'];
        if (isset($seen[$key])) continue;
        $seen[$key] = true;
        $r['position'] = $pos[$r['account_id']] = ($pos[$r['account_id']] ?? -1) + 1;
        unset($r['scope']);
        $out[] = $r;
    }
    return $out;
}

const SYNC_SCOPES = ['main', 'code', 'projects', 'recent'];

/**
 * Accepts either a complete snapshot ({complete: true, items: [...]}) or a failure report
 * ({ok: false, reason}). Failure reports never touch stored pins.
 */
function api_sync(): void
{
    $inst = require_installation();
    $in = body_json();
    $t = now();

    if (($in['ok'] ?? true) === false) {
        $reason = clean_text($in['reason'] ?? 'unknown', 200, 'reason');
        q('UPDATE accounts SET last_warning = ?, last_warning_at = ? WHERE id = ?', [$reason, $t, $inst['account_id']]);
        json_out(['ok' => true, 'retained' => true]);
        return;
    }

    if (($in['complete'] ?? null) !== true) fail(400, 'Only complete snapshots are accepted', 'incomplete');
    $scope = $in['scope'] ?? 'main';
    if (!in_array($scope, SYNC_SCOPES, true)) fail(400, 'scope must be one of ' . implode(', ', SYNC_SCOPES));
    $additive = $scope === 'recent';
    $items = $in['items'] ?? null;
    if (!is_array($items) || !array_is_list($items)) fail(400, 'items must be an array');
    if (count($items) > cfg('max_pins')) fail(400, 'Too many items');
    // Recents never empties the list: sessions are kept until they fall past the cap.
    if ($additive && count($items) === 0) { json_out(['ok' => true, 'scope' => $scope, 'count' => 0, 'added' => 0, 'removed' => 0, 'changed' => 0]); return; }
    if (count($items) === 0 && ($in['empty_confirmed'] ?? null) !== true) {
        fail(400, 'An empty snapshot must be explicitly confirmed', 'empty_unconfirmed');
    }
    $skipped = isset($in['skipped']) ? min(max(int_param($in['skipped'], 'skipped'), 0), 1000) : 0;

    $clean = [];
    foreach ($items as $n => $item) {
        if (!is_array($item)) fail(400, "items[$n] must be an object");
        $kind = $item['kind'] ?? null;
        $cid = $item['id'] ?? null;
        if (!is_string($kind) || !is_string($cid) || !valid_conv($kind, $cid)) fail(400, "items[$n] has an invalid kind or id");
        $key = "$kind:$cid";
        if (isset($clean[$key])) fail(400, "items[$n] is a duplicate");
        $clean[$key] = [
            'kind'  => $kind,
            'title' => clean_text($item['title'] ?? null, 300, "items[$n].title"),
            'url'   => conv_url($kind, $cid),
            'pos'   => $n,
        ];
    }

    $result = tx(function () use ($inst, $clean, $t, $skipped, $scope, $additive) {
        $acct = $inst['account_id'];
        $existing = [];
        foreach (qall('SELECT conversation_id, title, position FROM pins WHERE account_id = ? AND scope = ? ORDER BY position', [$acct, $scope]) as $r) {
            $existing[$r['conversation_id']] = $r;
        }
        $removed = 0;
        if ($additive) {
            // Recents shows only the latest sessions. Ones that scroll off stay, after the ones just seen
            // (keeping their order), and the oldest are dropped beyond the cap.
            $n = count($clean);
            foreach (array_diff_key($existing, $clean) as $cid => $old) {
                if ($n >= cfg('max_pins')) {
                    q('DELETE FROM pins WHERE account_id = ? AND scope = ? AND conversation_id = ?', [$acct, $scope, $cid]);
                    $removed++;
                } elseif ((int) $old['position'] !== $n) {
                    q('UPDATE pins SET position = ? WHERE account_id = ? AND scope = ? AND conversation_id = ?', [$n, $acct, $scope, $cid]);
                }
                $n++;
            }
        } else {
            foreach (array_diff_key($existing, $clean) as $cid => $_) {
                q('DELETE FROM pins WHERE account_id = ? AND scope = ? AND conversation_id = ?', [$acct, $scope, $cid]);
                $removed++;
            }
        }
        $added = 0;
        $changed = 0;
        foreach ($clean as $cid => $p) {
            $old = $existing[$cid] ?? null;
            if (!$old) {
                q('INSERT INTO pins (account_id, scope, conversation_id, kind, title, url, position, first_seen_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [$acct, $scope, $cid, $p['kind'], $p['title'], $p['url'], $p['pos'], $t, $t]);
                $added++;
            } elseif ($old['title'] !== $p['title'] || (int) $old['position'] !== $p['pos']) {
                q('UPDATE pins SET title = ?, position = ?, updated_at = ? WHERE account_id = ? AND scope = ? AND conversation_id = ?',
                    [$p['title'], $p['pos'], $t, $acct, $scope, $cid]);
                $changed++;
            }
        }
        q('UPDATE accounts SET last_successful_sync_at = ?, last_snapshot_count = ?, last_skipped_count = ?,
                  last_warning = NULL, last_warning_at = NULL, sync_requested_at = NULL WHERE id = ?',
            [$t, (int) q('SELECT COUNT(DISTINCT conversation_id) FROM pins WHERE account_id = ?', [$acct])->fetchColumn(), $skipped, $acct]);
        return ['added' => $added, 'removed' => $removed, 'changed' => $changed];
    });
    json_out(['ok' => true, 'scope' => $scope, 'count' => count($clean)] + $result);
}

// ------------------------------------------------------------ navigation

function expire_navigation(): void
{
    $t = now();
    q("UPDATE navigation_requests SET status = 'expired'
       WHERE (status = 'pending' AND expires_at < ?) OR (status = 'claimed' AND expires_at < ?)", [$t, $t - 30]);
    if (random_int(1, 50) === 1) q('DELETE FROM navigation_requests WHERE created_at < ?', [$t - 86400]);
}

function api_nav_create(): void
{
    $s = require_user(true);
    $in = body_json();
    $accountId = int_param($in['account_id'] ?? null, 'account_id');
    $cid = clean_text($in['conversation_id'] ?? null, 100, 'conversation_id');
    $a = owned_account($s, $accountId);
    $pin = q1('SELECT * FROM pins WHERE account_id = ? AND conversation_id = ? LIMIT 1', [$a['id'], $cid]);
    if (!$pin) fail(404, 'That pin no longer exists; refresh the dashboard', 'pin_missing');
    $view = account_view($a);
    if (!$view['paired']) fail(409, 'No Chrome profile is paired with this account', 'not_paired');

    q('UPDATE users SET dashboard_seen_at = ? WHERE id = ?', [now(), $s['user_id']]);
    expire_navigation();
    $t = now();
    // Collapse double clicks into one request.
    $dup = q1("SELECT id, status, expires_at FROM navigation_requests
               WHERE account_id = ? AND conversation_id = ? AND status = 'pending' AND created_at >= ?",
        [$a['id'], $cid, $t - 5]);
    if ($dup) {
        json_out($dup + ['extension_online' => $view['online']]);
        return;
    }
    $id = rand_token(18);
    $exp = $t + cfg('nav_ttl_seconds');
    q("INSERT INTO navigation_requests (id, account_id, conversation_id, url, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)", [$id, $a['id'], $cid, $pin['url'], $t, $exp]);
    json_out(['id' => $id, 'status' => 'pending', 'expires_at' => $exp, 'extension_online' => $view['online']], 201);
}

function api_nav_status(string $id): void
{
    $s = require_user();
    expire_navigation();
    $r = q1('SELECT n.id, n.status, n.expires_at, n.acknowledged_at, n.detail FROM navigation_requests n
             JOIN accounts a ON a.id = n.account_id WHERE n.id = ? AND a.user_id = ?', [$id, $s['user_id']]);
    if (!$r) fail(404, 'Request not found');
    json_out($r);
}

/** Polled by the extension: claims pending navigation requests and reports whether to poll fast or sync. */
function api_nav_pending(): void
{
    $inst = require_installation();
    expire_navigation();
    $t = now();
    $claimed = [];
    $rows = qall("SELECT id, conversation_id, url FROM navigation_requests
                  WHERE account_id = ? AND status = 'pending' AND expires_at >= ? ORDER BY created_at LIMIT 5",
        [$inst['account_id'], $t]);
    foreach ($rows as $r) {
        // Atomic claim: if two installations share an account, only one gets each request.
        $n = q("UPDATE navigation_requests SET status = 'claimed', claimed_by = ?, claimed_at = ?
                WHERE id = ? AND status = 'pending'", [$inst['id'], $t, $r['id']])->rowCount();
        if ($n === 1) $claimed[] = $r;
    }
    $seen = q1('SELECT dashboard_seen_at FROM users WHERE id = ?', [$inst['user_id']])['dashboard_seen_at'] ?? null;
    $hot = $seen !== null && $t - $seen <= cfg('hot_seconds');
    $req = $inst['sync_requested_at'];
    $syncRequested = $req !== null && $t - $req <= 600
        && ($inst['last_successful_sync_at'] === null || $req > $inst['last_successful_sync_at']);
    json_out([
        'server_time'    => $t,
        'requests'       => $claimed,
        'hot'            => $hot,
        'sync_requested' => $syncRequested,
        'account'        => [
            'id'                      => $inst['account_id'],
            'display_name'            => $inst['display_name'],
            'color'                   => $inst['color'],
            'last_successful_sync_at' => $inst['last_successful_sync_at'],
            'last_snapshot_count'     => $inst['last_snapshot_count'],
            'last_warning'            => $inst['last_warning'],
        ],
    ]);
}

function api_nav_ack(string $id): void
{
    $inst = require_installation();
    $in = body_json();
    $status = $in['status'] ?? null;
    if (!in_array($status, ['opened', 'failed'], true)) fail(400, 'status must be opened or failed');
    $detail = clean_text($in['detail'] ?? null, 200, 'detail', false);
    $r = q1('SELECT * FROM navigation_requests WHERE id = ? AND account_id = ? AND claimed_by = ?',
        [$id, $inst['account_id'], $inst['id']]);
    if (!$r) fail(404, 'Request not found');
    if ($r['status'] === $status) { // idempotent retry
        json_out(['ok' => true]);
        return;
    }
    if (!in_array($r['status'], ['claimed', 'expired'], true)) fail(409, 'Request already acknowledged');
    q('UPDATE navigation_requests SET status = ?, acknowledged_at = ?, detail = ? WHERE id = ?',
        [$status, now(), $detail ?: null, $r['id']]);
    json_out(['ok' => true]);
}
