<?php
// Front controller for /api/*. Application code and the database live outside the web root
// (~/private/claude-hub); in a checkout they sit beside public/.
declare(strict_types=1);
$hubRoot = getenv('HUB_ROOT') ?: (is_dir(__DIR__ . '/../app') ? dirname(__DIR__) : dirname(__DIR__, 2) . '/private/claude-hub');
require $hubRoot . '/app/bootstrap.php';
hub_main();
