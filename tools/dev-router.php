<?php
// Router for PHP's built-in server (testing only): php -S 127.0.0.1:8765 -t server/public tools/dev-router.php
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (str_starts_with($path, '/api/')) { require __DIR__ . '/../server/public/api.php'; return true; }
return false;
