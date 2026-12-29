<?php
// Unit tests against a fake agent (php -S). Run: php tests/run.php
require __DIR__ . '/../src/autoload.php';

use Parkways\Sentinel\Client;
use Parkways\Sentinel\Sentinel;
use Parkways\Sentinel\EnrollError;

$dir = sys_get_temp_dir() . '/sentinel-php-test-' . getmypid();
@mkdir($dir);
$log = "$dir/requests.log";
$modeFile = "$dir/mode";
$port = 18000 + getmypid() % 1000;
$url = "http://127.0.0.1:$port";
$srv = proc_open([PHP_BINARY, '-S', "127.0.0.1:$port", __DIR__ . '/fake_agent.php'],
    [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes, null,
    ['FAKE_LOG' => $log, 'FAKE_MODE' => $modeFile]);
for ($i = 0; $i < 50 && !@fsockopen('127.0.0.1', $port); $i++) usleep(100000);

$failed = 0;
function mode($m) { global $modeFile; file_put_contents($modeFile, $m); }
function reqs() { global $log; return array_map(function ($l) { return json_decode($l, true); }, array_filter(explode("\n", (string) @file_get_contents($log)))); }
function events() {
    $out = [];
    foreach (reqs() as $r) {
        if ($r['path'] === '/v1/events') $out[] = $r['body'];
        if ($r['path'] === '/v1/events/batch') foreach ($r['body']['events'] as $e) $out[] = $e;
    }
    return $out;
}
function check($cond, $what) { if (!$cond) throw new Exception($what); }
function t($name, $fn) {
    global $log, $failed, $dir;
    @unlink($log); mode('ok');
    foreach (glob("$dir/*.json") as $f) unlink($f);
    try { $fn(); echo "ok    $name\n"; } catch (Throwable $e) { $failed++; echo "FAIL  $name: " . $e->getMessage() . "\n"; }
}
function client($extra = []) {
    global $url, $dir;
    return new Client($extra + ['base_url' => $url, 'device_id' => 'PCC-WEB-01', 'outbox_path' => "$dir/outbox.json", 'send_on_shutdown' => false, 'auto_beat' => false]);
}

t('event reaches the agent with token and ids', function () {
    $c = client(['token' => 't1', 'app_version' => '1.2.0']);
    $c->error('CHECKOUT_FAILED', ['message' => 'kartu ditolak', 'severity' => 'HIGH', 'context' => ['order' => 12]]);
    check($c->flush(), 'not delivered');
    $e = events()[0];
    check($e['event'] === 'CHECKOUT_FAILED' && $e['app_version'] === '1.2.0' && strlen($e['event_id']) === 36, json_encode($e));
    check($e['context'] === ['order' => 12], 'context');
    check(reqs()[0]['auth'] === 'Bearer t1', 'auth');
});

t('exception and apiError carry stack and HTTP details', function () {
    $c = client(['coalesce_window' => 0]);
    $c->exception(new RuntimeException('x is null'));
    $c->apiError('/api/pay', 502, 812.4);
    $c->apiError('/api/pay', null, 30000);
    check($c->flush(), 'not delivered');
    [$ex, $e5, $eto] = events();
    check($ex['event'] === 'APP_EXCEPTION' && $ex['message'] === 'RuntimeException: x is null' && strpos($ex['stack'], 'run.php') !== false, json_encode($ex));
    check($e5['event'] === 'HTTP_SERVER_ERROR' && $e5['http_status'] === 502 && $e5['duration_ms'] === 812 && $e5['category'] === 'API', json_encode($e5));
    check($eto['event'] === 'HTTP_TIMEOUT', 'timeout');
});

t('outage keeps events, then batch + SENTINEL_GAP', function () {
    mode('down');
    $c = client(['coalesce_window' => 0, 'max_backoff' => 0.2]);
    for ($i = 0; $i < 5; $i++) $c->error("E$i");
    $c->sendNow();
    check($c->pending() === 5, 'pending ' . $c->pending());
    mode('ok');
    check($c->flush(5), 'not drained');
    $names = array_column(events(), 'event');
    foreach (['E0', 'E1', 'E2', 'E3', 'E4', 'SENTINEL_GAP'] as $n) check(in_array($n, $names, true), "$n missing");
    check(in_array('/v1/events/batch', array_column(reqs(), 'path'), true), 'no batch');
});

t('401 keeps events; other 4xx drops them', function () {
    mode('unauth');
    $c = client(['max_backoff' => 0.1]);
    $c->error('KEEP_ME');
    check(!$c->flush(0.6) && $c->pending() === 1, '401 must keep');
    global $dir;
    mode('bad');
    $errs = [];
    $c2 = client(['outbox_path' => "$dir/outbox2.json", 'on_send_error' => function ($e) use (&$errs) { $errs[] = $e; }]);
    $c2->error('BROKEN');
    check($c2->flush() && $c2->dropped() === 1, 'dropped ' . $c2->dropped());
    check(strpos((string) $errs[0], '400') !== false, 'error callback');
});

t('repeats across requests are coalesced into one summary', function () {
    // Two "requests" (separate Client objects) share the outbox file.
    $a = client(['coalesce_window' => 0.3]);
    for ($i = 0; $i < 3; $i++) $a->error('READER_NOT_READY', ['message' => 'poll']);
    $a->sendNow();
    $b = client(['coalesce_window' => 0.3]);
    for ($i = 0; $i < 3; $i++) $b->error('READER_NOT_READY', ['message' => 'poll']);
    $b->sendNow();
    usleep(400000);
    check($b->flush(), 'not delivered');
    $ev = events();
    check(count($ev) === 2 && $ev[1]['context']['coalesced_count'] === 5, json_encode($ev));
});

t('heartbeat on beat(), with kind and identity, at most once per interval', function () {
    $c = client(['kind' => 'web', 'gate' => 'WEBADM', 'gate_name' => 'Admin', 'heartbeat_interval' => 60]);
    $c->sendNow();
    check(!in_array('/v1/heartbeat', array_column(reqs(), 'path'), true), 'heartbeat without beat');
    $c->beat();
    $c->sendNow();
    $c->beat();
    $c->sendNow();
    $hbs = array_values(array_filter(reqs(), function ($r) { return $r['path'] === '/v1/heartbeat'; }));
    check(count($hbs) === 1, 'heartbeats: ' . count($hbs));
    $hb = $hbs[0]['body'];
    check($hb['kind'] === 'web' && $hb['gate'] === 'WEBADM' && $hb['sdk_version'] === Client::VERSION, json_encode($hb));
});

t('public calls never throw without an agent', function () {
    $c = client(['base_url' => 'http://127.0.0.1:1', 'timeout' => 0.2]);
    $c->error('X'); $c->apiError('/x'); $c->exception(new Exception('e')); $c->beat();
    check(!$c->flush(0.3), 'nothing to deliver to');
});

t('enroll sends kind; connect saves and reuses the token', function () {
    global $url, $dir;
    $r = Sentinel::enroll(['base_url' => $url, 'site_key' => 'site-key-0123456789abcdef', 'device_id' => 'PCC-API-01', 'gate' => 'PAYAPI', 'kind' => 'server']);
    check($r['token'] === 'tok-PCC-API-01' && reqs()[0]['body']['kind'] === 'server', json_encode($r));
    try { Sentinel::enroll(['base_url' => $url, 'site_key' => 'wrong', 'device_id' => 'x', 'gate' => 'G01']); check(false, 'no error'); }
    catch (EnrollError $e) { check($e->getCode() === 401, 'status ' . $e->getCode()); }
    $tf = "$dir/token";
    @unlink($tf);
    Sentinel::connect(['base_url' => $url, 'device_id' => 'PCC-API-02', 'gate' => 'PAYAPI', 'site_key' => 'site-key-0123456789abcdef', 'send_on_shutdown' => false, 'outbox_path' => "$dir/o3.json"], $tf);
    check(trim(file_get_contents($tf)) === 'tok-PCC-API-02', 'token file');
    $n = count(reqs());
    Sentinel::connect(['base_url' => $url, 'device_id' => 'PCC-API-02', 'gate' => 'PAYAPI', 'send_on_shutdown' => false, 'outbox_path' => "$dir/o3.json"], $tf);
    check(count(reqs()) === $n, 'enrolled twice');
});

t('a request that just ends still delivers (shutdown hook) and beats', function () {
    global $url, $dir;
    $code = 'require ' . var_export(__DIR__ . '/../src/autoload.php', true) . ';' .
        '$c = new Parkways\Sentinel\Client(["base_url" => ' . var_export($url, true) . ', "device_id" => "PCC-WEB-09",' .
        '"outbox_path" => ' . var_export("$dir/req.json", true) . ', "kind" => "web", "gate" => "WEBADM"]);' .
        '$c->error("FROM_REQUEST", ["message" => "bye"]); echo "page done";';
    exec(escapeshellarg(PHP_BINARY) . ' -r ' . escapeshellarg($code), $out, $rc);
    check($rc === 0 && $out === ['page done'], 'script: ' . implode("\n", $out));
    check(in_array('FROM_REQUEST', array_column(events(), 'event'), true), 'not delivered on shutdown');
    check(in_array('/v1/heartbeat', array_column(reqs(), 'path'), true), 'no heartbeat from the request');
});

proc_terminate($srv);
array_map('unlink', glob("$dir/*") ?: []);
@rmdir($dir);
echo $failed ? "\n$failed test(s) failed\n" : "\nall tests passed\n";
exit($failed ? 1 : 0);
