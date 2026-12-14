<?php
declare(strict_types=1);

function db(): PDO
{
    static $pdo = null;
    if ($pdo) return $pdo;
    if (!is_dir(HUB_DATA)) mkdir(HUB_DATA, 0700, true);
    $file = HUB_DATA . '/hub.sqlite';
    $new = !is_file($file);
    $pdo = new PDO('sqlite:' . $file, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_STRINGIFY_FETCHES => false,
    ]);
    if ($new) @chmod($file, 0600);
    $pdo->exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    db_migrate($pdo);
    return $pdo;
}

function db_migrate(PDO $pdo): void
{
    $version = (int) $pdo->query('PRAGMA user_version')->fetchColumn();
    if ($version < 1) db_migrate_v1($pdo);
    if ($version < 2) db_migrate_v2($pdo);
}

/**
 * v2: pins are tracked per sidebar ("scope"): claude.ai's main sidebar and the Claude Code sidebar
 * show different pinned lists, and each is reconciled only against its own snapshots.
 */
function db_migrate_v2(PDO $pdo): void
{
    $pdo->exec('BEGIN IMMEDIATE'); // serialize with any concurrent request doing the same migration
    if ((int) $pdo->query('PRAGMA user_version')->fetchColumn() >= 2) { $pdo->exec('COMMIT'); return; }
    $pdo->exec(<<<'SQL'
    CREATE TABLE pins_v2 (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        position INTEGER NOT NULL,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, scope, conversation_id)
    );
    INSERT INTO pins_v2 SELECT account_id, 'main', conversation_id, kind, title, url, position, first_seen_at, updated_at FROM pins;
    DROP TABLE pins;
    ALTER TABLE pins_v2 RENAME TO pins;
    PRAGMA user_version = 2;
    SQL);
    $pdo->exec('COMMIT');
}

function db_migrate_v1(PDO $pdo): void
{
    $pdo->exec(<<<'SQL'
    BEGIN;
    CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        login TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        dashboard_seen_at INTEGER,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
    );
    CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL,
        color TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        last_successful_sync_at INTEGER,
        last_snapshot_count INTEGER,
        last_skipped_count INTEGER,
        last_warning TEXT,
        last_warning_at INTEGER,
        sync_requested_at INTEGER,
        created_at INTEGER NOT NULL
    );
    CREATE TABLE installations (
        id INTEGER PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        ext_version TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
    );
    CREATE TABLE pairing_codes (
        code_hash TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
    );
    CREATE TABLE pins (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        position INTEGER NOT NULL,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, conversation_id)
    );
    CREATE TABLE navigation_requests (
        id TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL,
        url TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        claimed_by INTEGER,
        claimed_at INTEGER,
        acknowledged_at INTEGER,
        detail TEXT
    );
    CREATE INDEX nav_account_status ON navigation_requests(account_id, status);
    CREATE TABLE rate_limits (
        bucket TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        hits INTEGER NOT NULL
    );
    PRAGMA user_version = 1;
    COMMIT;
    SQL);
}

function q(string $sql, array $params = []): PDOStatement
{
    $st = db()->prepare($sql);
    $st->execute($params);
    return $st;
}

function q1(string $sql, array $params = []): ?array
{
    $row = q($sql, $params)->fetch();
    return $row === false ? null : $row;
}

function qall(string $sql, array $params = []): array
{
    return q($sql, $params)->fetchAll();
}

/** Runs $fn inside BEGIN IMMEDIATE so concurrent writers serialize cleanly. */
function tx(callable $fn)
{
    $pdo = db();
    $pdo->exec('BEGIN IMMEDIATE');
    try {
        $r = $fn();
        $pdo->exec('COMMIT');
        return $r;
    } catch (Throwable $e) {
        $pdo->exec('ROLLBACK');
        throw $e;
    }
}
