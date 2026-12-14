<?php
declare(strict_types=1);

final class HttpError extends Exception
{
    public function __construct(public int $status, string $message, public ?string $errorCode = null)
    {
        parent::__construct($message);
    }
}

function cfg(string $key): mixed
{
    return $GLOBALS['hub_config'][$key] ?? null;
}

function now(): int
{
    return time();
}

function fail(int $status, string $message, ?string $code = null): never
{
    throw new HttpError($status, $message, $code);
}

function json_out(mixed $data, int $status = 200): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
}

/** Parses a JSON request body. Requires a JSON content type, which also blocks simple cross-site form posts. */
function body_json(): array
{
    $raw = file_get_contents('php://input', false, null, 0, 262145);
    if ($raw === false) return [];
    if (strlen($raw) > 262144) fail(413, 'Request body too large');
    if ($raw === '') return [];
    $type = strtolower($_SERVER['CONTENT_TYPE'] ?? '');
    if (!str_starts_with($type, 'application/json')) fail(415, 'Content-Type must be application/json');
    try {
        $data = json_decode($raw, true, 32, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        fail(400, 'Invalid JSON');
    }
    if (!is_array($data)) fail(400, 'JSON object expected');
    return $data;
}

function rand_token(int $bytes = 32): string
{
    return rtrim(strtr(base64_encode(random_bytes($bytes)), '+/', '-_'), '=');
}

function token_hash(string $token): string
{
    return hash('sha256', $token);
}

function is_https(): bool
{
    return (!empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off')
        || ($_SERVER['REQUEST_SCHEME'] ?? '') === 'https';
}

function client_ip(): string
{
    return (string) ($_SERVER['REMOTE_ADDR'] ?? 'unknown');
}

function security_headers(): void
{
    header("Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
    header('X-Frame-Options: DENY');
    header('X-Robots-Tag: noindex, nofollow');
    if (is_https()) header('Strict-Transport-Security: max-age=31536000');
}

/** Fixed-window rate limit. Bucket keys never contain raw IPs or tokens. */
function rate_limit(string $bucket, int $max, int $windowSeconds): void
{
    $t = now();
    $key = hash('sha256', $bucket);
    $limited = tx(function () use ($key, $t, $max, $windowSeconds) {
        $row = q1('SELECT window_start, hits FROM rate_limits WHERE bucket = ?', [$key]);
        if (!$row || $row['window_start'] <= $t - $windowSeconds) {
            q('INSERT INTO rate_limits (bucket, window_start, hits) VALUES (?, ?, 1)
               ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start, hits = 1', [$key, $t]);
            return false;
        }
        if ($row['hits'] >= $max) return true;
        q('UPDATE rate_limits SET hits = hits + 1 WHERE bucket = ?', [$key]);
        return false;
    });
    if (random_int(1, 200) === 1) q('DELETE FROM rate_limits WHERE window_start < ?', [$t - 86400]);
    if ($limited) {
        header('Retry-After: ' . $windowSeconds);
        fail(429, 'Too many requests, try again later', 'rate_limited');
    }
}

// ---------------------------------------------------------------- sessions

function session_cookie_name(): string
{
    return cfg('dev') ? 'hub_session' : '__Host-hub_session';
}

function set_session_cookie(string $value, int $expires): void
{
    setcookie(session_cookie_name(), $value, [
        'expires'  => $expires,
        'path'     => '/',
        'secure'   => !cfg('dev'),
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function current_session(): ?array
{
    $token = $_COOKIE[session_cookie_name()] ?? null;
    if (!is_string($token) || $token === '' || strlen($token) > 128) return null;
    $s = q1('SELECT s.*, u.login FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?', [token_hash($token)]);
    if (!$s) return null;
    $t = now();
    if ($s['expires_at'] < $t) {
        q('DELETE FROM sessions WHERE token_hash = ?', [$s['token_hash']]);
        return null;
    }
    if ($t - $s['last_seen_at'] > 3600) { // slide the expiry at most hourly
        $exp = $t + cfg('session_days') * 86400;
        q('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?', [$t, $exp, $s['token_hash']]);
        set_session_cookie($token, $exp);
    }
    return $s;
}

/** Rejects cross-origin browser requests (Origin, when sent, must be this site). */
function check_same_origin(): void
{
    $origin = $_SERVER['HTTP_ORIGIN'] ?? null;
    if ($origin === null || $origin === '') return;
    $expected = (is_https() ? 'https' : 'http') . '://' . ($_SERVER['HTTP_HOST'] ?? '');
    if (!hash_equals($expected, (string) $origin)) fail(403, 'Cross-origin request refused', 'bad_origin');
}

/** Dashboard auth. Mutations also need the same origin and the session's CSRF token. */
function require_user(bool $mutation = false): array
{
    $s = current_session();
    if (!$s) fail(401, 'Not signed in', 'auth_required');
    if ($mutation) {
        check_same_origin();
        $sent = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '';
        if (!is_string($sent) || !hash_equals($s['csrf'], $sent)) fail(403, 'Invalid CSRF token', 'bad_csrf');
    }
    return $s;
}

/** Extension auth via the X-Hub-Token header. Returns the installation joined with its account. */
function require_installation(): array
{
    $token = $_SERVER['HTTP_X_HUB_TOKEN'] ?? '';
    if (!is_string($token) || $token === '' || strlen($token) > 200) fail(401, 'Missing installation token', 'token_missing');
    $i = q1('SELECT i.*, a.user_id, a.display_name, a.color, a.last_successful_sync_at, a.last_warning,
                    a.sync_requested_at, a.last_snapshot_count
             FROM installations i JOIN accounts a ON a.id = i.account_id
             WHERE i.token_hash = ?', [token_hash($token)]);
    if (!$i || $i['revoked_at'] !== null) fail(401, 'This installation was revoked or is unknown; pair it again', 'token_revoked');
    rate_limit('inst:' . $i['id'], 240, 60);
    $t = now();
    if ($i['last_seen_at'] === null || $t - $i['last_seen_at'] >= 10) {
        q('UPDATE installations SET last_seen_at = ? WHERE id = ?', [$t, $i['id']]);
        $i['last_seen_at'] = $t;
    }
    return $i;
}

// ------------------------------------------------------- input validation

const CONV_KINDS = [
    'chat'    => ['/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/', 'https://claude.ai/chat/'],
    'code'    => ['/^chan_[A-Za-z0-9]{10,64}$/', 'https://claude.ai/code/project/'],
    'session' => ['/^session_[A-Za-z0-9]{10,64}$/', 'https://claude.ai/code/'],
    'project' => ['/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/', 'https://claude.ai/project/'],
];

function valid_conv(string $kind, string $id): bool
{
    return isset(CONV_KINDS[$kind]) && preg_match(CONV_KINDS[$kind][0], $id) === 1;
}

/** URLs are always rebuilt server-side from kind + id, so stored links can only point at claude.ai. */
function conv_url(string $kind, string $id): string
{
    if (!valid_conv($kind, $id)) throw new InvalidArgumentException('invalid conversation');
    return CONV_KINDS[$kind][1] . $id;
}

function clean_text(mixed $value, int $maxChars, string $field, bool $required = true): string
{
    if (!is_string($value)) {
        if (!$required && $value === null) return '';
        fail(400, "$field must be a string");
    }
    // Control, zero-width and bidi characters, plus private-use code points: Claude's sidebar draws
    // some icons with an icon font, so those glyphs show up in a row's text.
    $v = preg_replace('/[\x00-\x1F\x7F\x{200B}-\x{200F}\x{2028}-\x{202E}\x{2066}-\x{2069}\x{E000}-\x{F8FF}\x{F0000}-\x{10FFFF}]/u', ' ', $value);
    if ($v === null) fail(400, "$field is not valid UTF-8");
    $v = trim(preg_replace('/\s+/u', ' ', $v));
    if ($required && $v === '') fail(400, "$field is required");
    if (mb_strlen($v) > $maxChars) $v = mb_substr($v, 0, $maxChars);
    return $v;
}

function clean_color(mixed $value): string
{
    if (!is_string($value) || !preg_match('/^#[0-9a-fA-F]{6}$/', $value)) fail(400, 'color must look like #a1b2c3');
    return strtolower($value);
}

function int_param(mixed $value, string $field): int
{
    if (is_int($value)) return $value;
    if (is_string($value) && preg_match('/^\d{1,12}$/', $value)) return (int) $value;
    fail(400, "$field must be an integer");
}
