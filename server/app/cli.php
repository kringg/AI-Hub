<?php
// Admin CLI. Usage (on the server):
//   php84.cli ~/private/claude-hub/app/cli.php set-password [login]
//   php84.cli ~/private/claude-hub/app/cli.php status
//   php84.cli ~/private/claude-hub/app/cli.php pairing-code <account id>
//   php84.cli ~/private/claude-hub/app/cli.php sign-out-everywhere
declare(strict_types=1);
if (PHP_SAPI !== 'cli') exit(1);
require __DIR__ . '/bootstrap.php';

function prompt_hidden(string $label): string
{
    fwrite(STDERR, $label);
    $tty = stream_isatty(STDIN);
    if ($tty) shell_exec('stty -echo');
    $line = fgets(STDIN);
    if ($tty) { shell_exec('stty echo'); fwrite(STDERR, "\n"); }
    return rtrim((string) $line, "\r\n");
}

$cmd = $argv[1] ?? 'help';
switch ($cmd) {
    case 'set-password':
        $login = $argv[2] ?? 'owner';
        $pw = prompt_hidden("New password for '$login': ");
        if (strlen($pw) < 12) { fwrite(STDERR, "Use at least 12 characters.\n"); exit(1); }
        if (stream_isatty(STDIN) && prompt_hidden('Repeat it: ') !== $pw) { fwrite(STDERR, "Passwords differ.\n"); exit(1); }
        $hash = password_hash($pw, PASSWORD_DEFAULT);
        $u = q1('SELECT id FROM users WHERE login = ?', [$login]);
        if ($u) {
            q('UPDATE users SET password_hash = ? WHERE id = ?', [$hash, $u['id']]);
            q('DELETE FROM sessions WHERE user_id = ?', [$u['id']]);
            echo "Password updated for '$login'; existing sessions signed out.\n";
        } else {
            q('INSERT INTO users (login, password_hash, created_at) VALUES (?, ?, ?)', [$login, $hash, now()]);
            echo "Created user '$login'.\n";
        }
        break;

    case 'status':
        foreach (qall('SELECT id, login FROM users') as $u) {
            echo "User {$u['id']}: {$u['login']}\n";
            foreach (user_accounts($u['id']) as $a) {
                $sync = $a['last_successful_sync_at'] ? date('c', $a['last_successful_sync_at']) : 'never';
                $pins = q('SELECT COUNT(DISTINCT conversation_id) FROM pins WHERE account_id = ?', [$a['id']])->fetchColumn();
                echo "  Account {$a['id']} '{$a['display_name']}' pins=$pins last_sync=$sync online=" . ($a['online'] ? 'yes' : 'no')
                    . ($a['last_warning'] ? " warning='{$a['last_warning']}'" : '') . "\n";
                foreach ($a['installations'] as $i) echo "    Installation {$i['id']} '{$i['label']}' v{$i['ext_version']}\n";
            }
        }
        break;

    case 'pairing-code':
        // Same as Settings → "Pair a Chrome profile", for when you're at a terminal instead.
        $a = q1('SELECT id, display_name FROM accounts WHERE id = ?', [(int) ($argv[2] ?? 0)]);
        if (!$a) { fwrite(STDERR, "Usage: pairing-code <account id> (see 'status' for ids)\n"); exit(1); }
        $raw = '';
        for ($i = 0; $i < 8; $i++) $raw .= PAIR_ALPHABET[random_int(0, strlen(PAIR_ALPHABET) - 1)];
        q('DELETE FROM pairing_codes WHERE account_id = ? OR expires_at < ?', [$a['id'], now()]);
        q('INSERT INTO pairing_codes (code_hash, account_id, expires_at) VALUES (?, ?, ?)',
            [token_hash($raw), $a['id'], now() + cfg('pair_ttl_seconds')]);
        echo substr($raw, 0, 4) . '-' . substr($raw, 4) . "  (account '{$a['display_name']}', single use, expires in "
            . intdiv(cfg('pair_ttl_seconds'), 60) . " min)\n";
        break;

    case 'sign-out-everywhere':
        q('DELETE FROM sessions');
        echo "All dashboard sessions removed.\n";
        break;

    default:
        echo "Commands: set-password [login] | status | pairing-code <account id> | sign-out-everywhere\n";
}
