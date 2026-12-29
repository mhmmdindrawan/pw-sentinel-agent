<?php
// Conformance driver for sdk/conformance/run.mjs: one scenario against a real
// agent, one JSON line out. Config from SENTINEL_* and CONF_* variables.
require __DIR__ . '/src/autoload.php';

use Parkways\Sentinel\Client;
use Parkways\Sentinel\Sentinel;

$env = function ($k) { $v = getenv($k); return $v === false ? '' : $v; };
$tag = $env('CONF_TAG');
$state = $env('CONF_OUTBOX') . '.php-state.json'; // the SDK's shared outbox/state file
$client = function (array $extra = []) use ($env, $state) {
    return new Client($extra + [
        'base_url' => $env('SENTINEL_AGENT_URL'), 'device_id' => $env('SENTINEL_DEVICE_ID'), 'token' => $env('SENTINEL_TOKEN'),
        'kind' => $env('SENTINEL_KIND'), 'gate' => $env('SENTINEL_GATE'), 'app_version' => '9.9.9',
        'outbox_path' => $state, 'send_on_shutdown' => false, 'auto_beat' => false,
    ]);
};
$out = function (array $o) { echo json_encode($o), "\n"; };

switch ($argv[1] ?? '') {
    case 'basic':
        $r = Sentinel::enroll(['base_url' => $env('SENTINEL_AGENT_URL'), 'site_key' => $env('SENTINEL_SITE_KEY'),
            'device_id' => $env('SENTINEL_DEVICE_ID'), 'gate' => $env('SENTINEL_GATE'), 'kind' => $env('SENTINEL_KIND'),
            'gate_name' => 'Conformance PHP', 'app_version' => '9.9.9']);
        @unlink($state);
        $c = $client(['token' => $r['token']]);
        $c->error('CONF_EVENT', ['message' => $tag, 'severity' => 'MEDIUM', 'context' => ['tag' => $tag]]);
        try { throw new RuntimeException('conformance ' . $tag); } catch (RuntimeException $e) { $c->exception($e); }
        $c->apiError('/conformance', 500, 42);
        $c->beat();
        $out(['ok' => $c->flush(5), 'token' => $r['token']]);
        break;
    case 'coalesce':
        @unlink($state);
        $c = $client(['coalesce_window' => 1.0]);
        for ($i = 0; $i < 5; $i++) $c->error('CONF_REPEAT', ['message' => $tag]);
        $c->sendNow();
        usleep(1600000);
        $out(['ok' => $c->flush(5)]);
        break;
    case 'outage':
        @unlink($state);
        $c = $client(['max_backoff' => 1.0, 'coalesce_window' => 0]);
        for ($i = 1; $i <= 3; $i++) $c->error("CONF_OUTAGE_$i", ['message' => $tag]);
        $out(['ok' => $c->flush(20)]);
        break;
    case 'persist-write':
        @unlink($state);
        $c = $client(['max_backoff' => 0.5]);
        $c->error('CONF_PERSIST', ['message' => $tag]);
        $c->flush(0.5);
        $out(['ok' => true, 'pending' => $c->pending()]);
        break;
    case 'persist-read':
        $c = $client();
        $out(['ok' => $c->flush(5)]);
        break;
    case 'badtoken':
        @unlink($state);
        $c = $client(['token' => 'wrong-token-for-conformance', 'max_backoff' => 0.3]);
        $c->error('CONF_BAD', ['message' => $tag]);
        $delivered = $c->flush(1.5);
        $out(['ok' => !$delivered, 'pending' => $c->pending()]);
        break;
    default:
        $out(['ok' => false, 'error' => 'unknown scenario ' . ($argv[1] ?? '')]);
        exit(2);
}
