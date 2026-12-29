<?php
// Router for `php -S`: a fake agent that appends every request to
// $FAKE_LOG and answers according to the mode in $FAKE_MODE (a file).
$log = getenv('FAKE_LOG');
$mode = trim((string) @file_get_contents(getenv('FAKE_MODE'))) ?: 'ok';
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$body = json_decode(file_get_contents('php://input'), true);
file_put_contents($log, json_encode(['path' => $path, 'auth' => $_SERVER['HTTP_AUTHORIZATION'] ?? '', 'body' => $body]) . "\n", FILE_APPEND | LOCK_EX);
header('Content-Type: application/json');
$reply = function ($code, $v) { http_response_code($code); echo json_encode($v); exit; };
if ($mode === 'down') $reply(503, ['error' => 'down']);
if ($mode === 'bad') $reply(400, ['error' => 'bad payload']);
if ($mode === 'unauth') $reply(401, ['error' => 'invalid token']);
if ($path === '/v1/enroll') {
    if (($body['site_key'] ?? '') !== 'site-key-0123456789abcdef') $reply(401, ['error' => 'invalid site key']);
    $reply(201, ['device_id' => $body['device_id'], 'location' => 'PCC', 'gate' => $body['gate'], 'kind' => $body['kind'] ?? 'kiosk', 'token' => 'tok-' . $body['device_id']]);
}
if ($path === '/v1/events/batch') {
    $reply(200, ['results' => array_map(function ($i) { return ['index' => $i, 'status' => 'created']; }, array_keys($body['events']))]);
}
$reply($path === '/v1/heartbeat' ? 200 : 201, ['status' => 'ok']);
