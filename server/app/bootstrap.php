<?php
// AI Hub server bootstrap. Requires PHP 8.1+ with pdo_sqlite.
declare(strict_types=1);

const HUB_VERSION = '0.3.0';

define('HUB_APP', __DIR__);
// data/ sits next to app/ (outside the web root in production: ~/private/claude-hub/data).
define('HUB_DATA', getenv('HUB_DATA') ?: dirname(__DIR__) . '/data');

$hubConfigFile = dirname(__DIR__) . '/config.php';
$GLOBALS['hub_config'] = array_merge([
    'dev'             => false, // allows plain HTTP and a non-__Host cookie; never enable in production
    'session_days'    => 30,    // sliding dashboard session lifetime
    'stale_hours'     => 24,    // pins older than this are flagged as possibly outdated
    'online_seconds'  => 150,   // an installation seen within this window counts as online
    'hot_seconds'     => 180,   // extensions poll fast while the dashboard was used this recently
    'nav_ttl_seconds' => 60,    // navigation requests expire after this
    'pair_ttl_seconds'=> 600,   // pairing codes expire after this
    'max_accounts'    => 10,
    'max_pins'        => 500,
], is_file($hubConfigFile) ? (array) require $hubConfigFile : []);

require HUB_APP . '/lib.php';
require HUB_APP . '/db.php';
require HUB_APP . '/api.php';
