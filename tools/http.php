<?php
// curl stand-in for hosts that block the curl binary and loopback sockets (testing only).
// Runs server/public/api.php through php-cgi with a CGI environment, like Apache does.
// Usage: http.php METHOD URL BODY_OUT COOKIE_JAR DATA [-H 'Name: value']...
[$_, $method, $url, $out, $jar, $data] = array_pad($argv, 6, '');
$u = parse_url($url);
$env = [
    'GATEWAY_INTERFACE' => 'CGI/1.1', 'REDIRECT_STATUS' => '200', 'SERVER_PROTOCOL' => 'HTTP/1.1',
    'REQUEST_METHOD' => $method, 'REQUEST_URI' => $u['path'] . (isset($u['query']) ? '?' . $u['query'] : ''),
    'SCRIPT_FILENAME' => realpath(__DIR__ . '/../server/public/api.php'), 'SCRIPT_NAME' => '/api.php',
    'HTTP_HOST' => $u['host'] . (isset($u['port']) ? ':' . $u['port'] : ''), 'REMOTE_ADDR' => '127.0.0.1',
    'CONTENT_LENGTH' => (string) strlen($data), 'PATH' => getenv('PATH'),
];
for ($i = 6; $i < count($argv); $i++) {
    if ($argv[$i] !== '-H') continue;
    [$k, $v] = array_map('trim', explode(':', $argv[++$i], 2));
    $key = strtoupper(str_replace('-', '_', $k));
    $env[$key === 'CONTENT_TYPE' ? 'CONTENT_TYPE' : 'HTTP_' . $key] = $v;
}
$cookies = is_file($jar) ? json_decode(file_get_contents($jar), true) : [];
if ($cookies) $env['HTTP_COOKIE'] = implode('; ', array_map(fn($k, $v) => "$k=$v", array_keys($cookies), $cookies));
$p = proc_open([getenv('PHP_CGI') ?: 'php84.cgi', '-d', 'expose_php=0'], [['pipe', 'r'], ['pipe', 'w'], ['pipe', 'w']], $pipes, null, $env);
fwrite($pipes[0], $data); fclose($pipes[0]);
$raw = stream_get_contents($pipes[1]); $err = stream_get_contents($pipes[2]); proc_close($p);
if ($err !== '') fwrite(STDERR, $err);
[$head, $body] = array_pad(preg_split("/\r?\n\r?\n/", $raw, 2), 2, '');
$code = 200;
foreach (preg_split("/\r?\n/", $head) as $line) {
    if (preg_match('/^Status: (\d{3})/i', $line, $m)) $code = (int) $m[1];
    if (preg_match('/^Set-Cookie: ([^=]+)=([^;]*)(.*)$/i', $line, $m)) {
        if ($m[2] === '' || stripos($m[3], 'expires=Thu, 01 Jan 1970') !== false || preg_match('/Max-Age=0/i', $m[3])) unset($cookies[$m[1]]);
        else $cookies[$m[1]] = $m[2];
    }
}
file_put_contents($jar, json_encode($cookies));
file_put_contents($out, $body);
echo $code;
