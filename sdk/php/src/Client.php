<?php

namespace Parkways\Sentinel;

/**
 * PHP client for a Parkways Sentinel agent. Same behaviour as the other SDKs
 * (docs/protocol-v1.md, "SDK requirements"), adapted to PHP's
 * process-per-request model:
 *
 * - error()/exception()/apiError() only buffer in memory: no I/O, no
 *   exceptions, nothing that slows the request.
 * - When the request ends (shutdown function) the buffer goes into a shared
 *   outbox file, and one process at a time delivers it in batches with a
 *   short timeout. Failures back off 1 s … 60 s across all processes.
 * - Repeats of the same problem within 60 s are counted, then sent once as a
 *   summary; after an outage a SENTINEL_GAP event reports the gap.
 * - Heartbeats go out at most once a minute from requests (autoBeat) and
 *   from `bin/sentinel-cron`, which also drains the outbox when the site is
 *   quiet. Run it every minute from cron or the Laravel scheduler.
 */
final class Client
{
    public const VERSION = '0.5.0';

    private const MAX_BATCH = 100;
    private const MAX_REQUESTS = 5;
    private const HIGH_PRIORITY = [
        'APP_CRASHED', 'APP_EXCEPTION', 'PAYMENT_TIMEOUT', 'READER_DISCONNECTED', 'READER_NOT_READY',
        'MQTT_CONNECT_FAILED', 'GATEWAY_SILENT', 'NETWORK_DISCONNECTED', 'HTTP_SERVER_ERROR', 'HTTP_TIMEOUT',
        'DATABASE_ERROR', 'GATE_OPEN_FAILED', 'PCLESS_DISCONNECTED',
    ];

    private array $o;
    private Store $store;
    private array $buffer = [];
    private bool $beaten = false;
    private bool $shutdownRegistered = false;
    private bool $crashCaptured = false;
    private bool $crashed = false;
    /** @var callable|null */
    private $previousExceptionHandler = null;

    /**
     * Options (all but device_id optional):
     *   base_url, device_id, token, app_version, timeout (s, default 2),
     *   outbox_path (default: system temp dir), outbox_max_rows (10000),
     *   outbox_max_age_days (7), coalesce_window (s, 60; 0 = off),
     *   heartbeat_interval (s, 60), max_backoff (s, 60), batch_size (50),
     *   platform, gate, gate_name, pos, transport, kind,
     *   auto_beat (default true: every request counts as a beat),
     *   on_send_error (callable(\Throwable|string $err, ?array $event)),
     *   send_on_shutdown (default true).
     */
    public function __construct(array $options)
    {
        $this->o = $options + [
            'base_url' => 'http://127.0.0.1:8787',
            'device_id' => '',
            'token' => null,
            'app_version' => null,
            'timeout' => 2.0,
            'outbox_path' => null,
            'outbox_max_rows' => 10000,
            'outbox_max_age_days' => 7,
            'coalesce_window' => 60.0,
            'heartbeat_interval' => 60.0,
            'max_backoff' => 60.0,
            'batch_size' => 50,
            'platform' => strtolower(PHP_OS_FAMILY) === 'windows' ? 'windows' : 'php',
            'gate' => null,
            'gate_name' => null,
            'pos' => null,
            'transport' => null,
            'kind' => null,
            'auto_beat' => true,
            'on_send_error' => null,
            'send_on_shutdown' => true,
        ];
        $this->o['base_url'] = rtrim((string) $this->o['base_url'], '/');
        $this->o['batch_size'] = max(1, min((int) $this->o['batch_size'], self::MAX_BATCH));
        $path = $this->o['outbox_path'] ?: sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'sentinel-' .
            preg_replace('/[^A-Za-z0-9._-]/', '_', (string) $this->o['device_id']) . '.json';
        $this->store = new Store($path);
    }

    /**
     * Options from SENTINEL_AGENT_URL, SENTINEL_DEVICE_ID, SENTINEL_TOKEN,
     * SENTINEL_KIND, SENTINEL_GATE, SENTINEL_GATE_NAME; $options win.
     */
    public static function fromEnv(array $options = []): self
    {
        return new self(self::envOptions($options));
    }

    /** $options completed from the SENTINEL_* environment variables ($options win). */
    public static function envOptions(array $options = []): array
    {
        $map = [
            'base_url' => 'SENTINEL_AGENT_URL', 'device_id' => 'SENTINEL_DEVICE_ID', 'token' => 'SENTINEL_TOKEN',
            'kind' => 'SENTINEL_KIND', 'gate' => 'SENTINEL_GATE', 'gate_name' => 'SENTINEL_GATE_NAME',
            // Web requests and bin/sentinel-cron must share one file: set it
            // explicitly when PHP-FPM has a private /tmp (systemd PrivateTmp).
            'outbox_path' => 'SENTINEL_OUTBOX',
        ];
        foreach ($map as $opt => $var) {
            $v = getenv($var);
            if (!isset($options[$opt]) && $v !== false && $v !== '') {
                $options[$opt] = $v;
            }
        }
        return $options;
    }

    // ------------------------------------------------------------------
    // Public API: buffers only, never throws.

    /**
     * Reports one event. $f: message, category, severity, device,
     * transaction_ref, retry_count, endpoint, http_status, duration_ms,
     * app_version, stack, context (array). Never put secrets in it.
     */
    public function error(string $event, array $f = []): void
    {
        try {
            $p = [
                'event' => $event,
                'device_id' => (string) $this->o['device_id'],
                'event_id' => self::uuid(),
                'occurred_at' => self::nowIso(),
            ];
            foreach (['message', 'category', 'severity', 'device', 'transaction_ref', 'endpoint', 'stack'] as $k) {
                if (isset($f[$k]) && $f[$k] !== '') {
                    $p[$k] = (string) $f[$k];
                }
            }
            foreach (['retry_count', 'http_status', 'duration_ms'] as $k) {
                if (isset($f[$k])) {
                    $p[$k] = (int) round((float) $f[$k]);
                }
            }
            $v = $f['app_version'] ?? $this->o['app_version'];
            if ($v) {
                $p['app_version'] = (string) $v;
            }
            if (!empty($f['context']) && is_array($f['context'])) {
                $p['context'] = $f['context'];
            }
            $this->buffer[] = $p;
            $this->registerShutdown();
        } catch (\Throwable $e) {
            $this->report($e, null);
        }
    }

    /** A failed HTTP call: HTTP_TIMEOUT without status, HTTP_SERVER_ERROR for 5xx, else HTTP_CLIENT_ERROR. */
    public function apiError(string $endpoint, ?int $status = null, ?float $durationMs = null, array $f = []): void
    {
        $event = $f['event'] ?? ($status === null ? 'HTTP_TIMEOUT' : ($status >= 500 ? 'HTTP_SERVER_ERROR' : 'HTTP_CLIENT_ERROR'));
        unset($f['event']);
        $this->error($event, ['category' => 'API'] + $f + ['endpoint' => $endpoint, 'http_status' => $status, 'duration_ms' => $durationMs]);
    }

    /** An exception with its stack (APP_EXCEPTION, HIGH, unless $f['event'] says). */
    public function exception(\Throwable $e, array $f = []): void
    {
        $event = $f['event'] ?? 'APP_EXCEPTION';
        unset($f['event']);
        $msg = get_class($e) . ': ' . $e->getMessage();
        if (strlen($msg) > 500) {
            $msg = substr($msg, 0, 500) . '…';
        }
        $stack = $e->getFile() . ':' . $e->getLine() . "\n" . self::limitLines($e->getTraceAsString(), 30);
        $this->error($event, $f + ['message' => $msg, 'stack' => $stack]);
    }

    /** Marks the app alive. With auto_beat (default) every request already does. */
    public function beat(): void
    {
        $this->beaten = true;
        $this->registerShutdown();
    }

    /**
     * Records uncaught exceptions and fatal errors as APP_CRASHED. The
     * previous exception handler still runs.
     */
    public function captureUncaught(): self
    {
        if ($this->crashCaptured) {
            return $this;
        }
        $this->crashCaptured = true;
        $this->previousExceptionHandler = set_exception_handler(function (\Throwable $e) {
            $this->crashed = true; // the fatal "Uncaught" error that follows is the same crash
            $this->exception($e, ['event' => 'APP_CRASHED', 'severity' => 'CRITICAL']);
            if ($this->previousExceptionHandler) {
                ($this->previousExceptionHandler)($e);
            } else {
                $this->sendNow();
                throw $e;
            }
        });
        register_shutdown_function(function () {
            $err = error_get_last();
            if (!$this->crashed && $err && in_array($err['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR], true)) {
                $this->error('APP_CRASHED', [
                    'severity' => 'CRITICAL', 'message' => 'PHP fatal error: ' . $err['message'],
                    'stack' => $err['file'] . ':' . $err['line'],
                ]);
            }
        });
        $this->registerShutdown();
        return $this;
    }

    /** Events not yet acknowledged (buffered here plus in the shared outbox). */
    public function pending(): int
    {
        try {
            return count($this->buffer) + count($this->store->read()['rows']);
        } catch (\Throwable $e) {
            return count($this->buffer);
        }
    }

    /** Events discarded so far (shared across processes). */
    public function dropped(): int
    {
        try {
            return (int) $this->store->read()['dropped'];
        } catch (\Throwable $e) {
            return 0;
        }
    }

    /**
     * Delivers until nothing is pending or $timeout seconds passed; true if
     * nothing is pending. For CLI jobs, cron and tests; web requests rely on
     * the shutdown hook.
     */
    public function flush(float $timeout = 5.0): bool
    {
        $deadline = microtime(true) + $timeout;
        do {
            $this->sendNow(false);
            if ($this->pending() === 0) {
                return true;
            }
            usleep(50000);
        } while (microtime(true) < $deadline);
        return $this->pending() === 0;
    }

    /** One delivery round: buffered events into the outbox, then send what is due. */
    public function sendNow(bool $closeWindows = false): void
    {
        try {
            $this->round($closeWindows);
        } catch (\Throwable $e) {
            $this->report($e, null);
        }
    }

    // ------------------------------------------------------------------

    private function registerShutdown(): void
    {
        if ($this->shutdownRegistered || !$this->o['send_on_shutdown']) {
            return;
        }
        $this->shutdownRegistered = true;
        register_shutdown_function(function () {
            // Registered last, so it runs after the crash handler above.
            register_shutdown_function(function () {
                if ($this->o['auto_beat']) {
                    $this->beaten = true;
                }
                $this->sendNow();
            });
        });
    }

    private function round(bool $closeWindows): void
    {
        $now = microtime(true);
        $o = $this->o;
        $leaseFor = (float) $o['timeout'] * (self::MAX_REQUESTS + 1) + 1;
        if ($o['auto_beat']) {
            $this->beaten = true;
        }
        $beaten = $this->beaten;

        // Phase 1 (locked): merge, expire, and take the sending lease.
        $buffer = $this->buffer;
        $this->buffer = [];
        $plan = $this->store->update(function (array &$s) use ($buffer, $now, $closeWindows, $leaseFor, $beaten, $o) {
            foreach ($buffer as $p) {
                if ($this->coalesce($s, $p, $now)) {
                    $this->add($s, [$p], $now);
                }
            }
            $this->add($s, $this->closeWindows($s, $now, $closeWindows), $now);
            $cutoff = $now - $o['outbox_max_age_days'] * 86400;
            $before = count($s['rows']);
            $s['rows'] = array_values(array_filter($s['rows'], function ($r) use ($cutoff) {
                return $r['created'] >= $cutoff;
            }));
            $s['dropped'] += $before - count($s['rows']);
            if ($now < $s['next_attempt'] || $now < $s['lease_until']) {
                return null;
            }
            $hb = $beaten && $s['heartbeat_supported'] && $o['heartbeat_interval'] > 0 &&
                $now - $s['last_heartbeat'] >= $o['heartbeat_interval'];
            if (!$s['rows'] && !$hb) {
                return null;
            }
            $s['lease_until'] = $now + $leaseFor;
            return ['heartbeat' => $hb, 'batch' => $s['batch_supported'], 'offline' => $s['offline_since'] !== null];
        });
        if ($plan === null) {
            return;
        }

        // Phase 2 (unlocked): send. Phase 3 (locked): apply the outcome.
        try {
            for ($i = 0; $i < self::MAX_REQUESTS; $i++) {
                $s = $this->store->read();
                $n = $s['batch_supported'] ? $o['batch_size'] : 1;
                $rows = array_slice($s['rows'], 0, $n);
                if (!$rows) {
                    break;
                }
                $pendingBefore = count($s['rows']);
                [$done, $retry, $err] = count($rows) > 1 ? $this->sendBatch($rows) : $this->sendOne($rows[0]);
                $ok = $err === null && !$retry;
                $this->store->update(function (array &$s) use ($done, $ok, $err, $rows, $pendingBefore, $retry) {
                    $drop = array_flip($done);
                    $s['rows'] = array_values(array_filter($s['rows'], function ($r) use ($drop) {
                        return !isset($drop[$r['id']]);
                    }));
                    if ($ok) {
                        $this->onSuccess($s, $pendingBefore);
                    } else {
                        $this->onFailure($s, $err ?? ('agent asked to retry ' . count($retry) . ' event(s)'), $rows[0]['payload']);
                    }
                });
                if (!$ok) {
                    return;
                }
            }
            if ($plan['heartbeat']) {
                $this->heartbeat();
            }
        } finally {
            $this->store->update(function (array &$s) {
                $s['lease_until'] = 0.0;
            });
        }
    }

    private function heartbeat(): void
    {
        $s = $this->store->read();
        $now = microtime(true);
        $body = [
            'device_id' => (string) $this->o['device_id'],
            'sdk_version' => self::VERSION,
            'uptime_s' => 0,
            'outbox_pending' => count($s['rows']),
            'outbox_dropped' => (int) $s['dropped'],
            'sent_at' => self::nowIso(),
            'platform' => (string) $this->o['platform'],
        ];
        foreach (['gate', 'gate_name', 'pos', 'transport', 'kind', 'app_version'] as $k) {
            if ($this->o[$k]) {
                $body[$k] = (string) $this->o[$k];
            }
        }
        [$status] = Http::postJson($this->o['base_url'] . '/v1/heartbeat', $body, $this->o['token'], (float) $this->o['timeout']);
        $this->store->update(function (array &$s) use ($status, $now, $body) {
            if ($status === 404) {
                $s['heartbeat_supported'] = false; // agent predates heartbeats: not an outage
            } elseif ($status >= 200 && $status < 300) {
                $s['last_heartbeat'] = $now;
                $this->onSuccess($s, $body['outbox_pending']);
            } else {
                $this->onFailure($s, 'heartbeat: HTTP ' . $status, null);
            }
        });
    }

    /** @return array{0:int[],1:int[],2:?string} done ids, retry ids, error (null = request ok) */
    private function sendOne(array $row): array
    {
        [$status, $resp] = Http::postJson($this->o['base_url'] . '/v1/events', $row['payload'], $this->o['token'], (float) $this->o['timeout']);
        if ($status >= 200 && $status < 300) {
            return [[$row['id']], [], null];
        }
        if (self::permanent($status)) {
            $this->countDropped(1);
            $this->report('HTTP ' . $status . ' from agent: ' . (is_array($resp) ? ($resp['error'] ?? '') : ''), $row['payload']);
            return [[$row['id']], [], null];
        }
        return [[], [], $status ? 'HTTP ' . $status . ' from agent' : 'agent unreachable'];
    }

    private function sendBatch(array $rows): array
    {
        $events = array_map(function ($r) {
            return $r['payload'];
        }, $rows);
        [$status, $resp] = Http::postJson($this->o['base_url'] . '/v1/events/batch', ['events' => $events], $this->o['token'], (float) $this->o['timeout']);
        if ($status === 404 || self::permanent($status)) {
            // Refused as a whole, or an agent without the batch endpoint: one by one.
            $this->store->update(function (array &$s) {
                $s['batch_supported'] = false;
            });
            return [[], [], null];
        }
        if ($status < 200 || $status >= 300) {
            return [[], [], $status ? 'HTTP ' . $status . ' from agent' : 'agent unreachable'];
        }
        $results = is_array($resp) && isset($resp['results']) && is_array($resp['results']) ? $resp['results'] : null;
        if ($results === null || count($results) !== count($rows)) {
            return [[], [], 'malformed batch response'];
        }
        $done = $retry = [];
        $dropped = 0;
        foreach ($rows as $i => $r) {
            $res = $results[$i];
            if (($res['status'] ?? '') === 'error') {
                if (!empty($res['retryable'])) {
                    $retry[] = $r['id'];
                    continue;
                }
                $dropped++;
                $this->report((string) ($res['error'] ?? 'rejected'), $r['payload']);
            }
            $done[] = $r['id'];
        }
        $this->countDropped($dropped);
        return [$done, $retry, null];
    }

    private static function permanent(int $status): bool
    {
        // 401: token not (yet) known; 404: endpoint missing; 408/429/5xx:
        // agent trouble — all worth retrying. Other 4xx: payload unacceptable.
        return $status >= 400 && $status < 500 && !in_array($status, [401, 404, 408, 429], true);
    }

    private function countDropped(int $n): void
    {
        if ($n) {
            $this->store->update(function (array &$s) use ($n) {
                $s['dropped'] += $n;
            });
        }
    }

    private function onFailure(array &$s, string $err, ?array $payload): void
    {
        $s['failures']++;
        $s['next_attempt'] = microtime(true) + min((float) $this->o['max_backoff'], 2 ** ($s['failures'] - 1));
        if ($s['offline_since'] === null) {
            $s['offline_since'] = microtime(true);
            $s['dropped_at_offline'] = $s['dropped'];
        }
        $this->report($err, $payload);
    }

    private function onSuccess(array &$s, int $pendingBefore): void
    {
        $s['failures'] = 0;
        $s['next_attempt'] = 0.0;
        if ($s['offline_since'] === null) {
            return;
        }
        $offline = (int) (microtime(true) - $s['offline_since']);
        $lost = (int) ($s['dropped'] - $s['dropped_at_offline']);
        $s['offline_since'] = null;
        $gap = [
            'event' => 'SENTINEL_GAP',
            'device_id' => (string) $this->o['device_id'],
            'event_id' => self::uuid(),
            'occurred_at' => self::nowIso(),
            'message' => sprintf('agent unreachable for %ds; %d event(s) held and now delivered, %d lost', $offline, $pendingBefore, $lost),
            'context' => ['offline_seconds' => $offline, 'pending_at_reconnect' => $pendingBefore, 'dropped' => $lost],
        ];
        if ($lost) {
            $gap['severity'] = 'MEDIUM';
        }
        if ($this->o['app_version']) {
            $gap['app_version'] = (string) $this->o['app_version'];
        }
        $this->add($s, [$gap], microtime(true));
    }

    /** True if $p should be sent now; repeats inside the window are only counted. */
    private function coalesce(array &$s, array $p, float $now): bool
    {
        $win = (float) $this->o['coalesce_window'];
        if ($win <= 0) {
            return true;
        }
        $key = implode("\x1f", [$p['event'], $p['device'] ?? '', $p['category'] ?? '', $p['endpoint'] ?? '', $p['http_status'] ?? '']);
        $w = $s['windows'][$key] ?? null;
        if ($w === null || $now - $w['start'] >= $win) {
            if ($w !== null && ($summary = self::closeWindow($w)) !== null) {
                $this->add($s, [$summary], $now);
            }
            $s['windows'][$key] = ['start' => $now, 'count' => 0, 'first' => null, 'last' => null, 'template' => $p];
            return true;
        }
        $s['windows'][$key]['count']++;
        $s['windows'][$key]['last'] = $p['occurred_at'];
        if ($s['windows'][$key]['first'] === null) {
            $s['windows'][$key]['first'] = $p['occurred_at'];
        }
        return false;
    }

    private function closeWindows(array &$s, float $now, bool $force): array
    {
        $out = [];
        foreach ($s['windows'] as $key => $w) {
            if ($force || $now - $w['start'] >= (float) $this->o['coalesce_window']) {
                if (($summary = self::closeWindow($w)) !== null) {
                    $out[] = $summary;
                }
                unset($s['windows'][$key]);
            }
        }
        return $out;
    }

    private static function closeWindow(array $w): ?array
    {
        if (!$w['count']) {
            return null;
        }
        $s = $w['template'];
        $s['event_id'] = self::uuid();
        $s['occurred_at'] = $w['last'];
        $s['message'] = sprintf('repeated %d more time(s) after the first report', $w['count']);
        $s['context'] = (isset($s['context']) && is_array($s['context']) ? $s['context'] : []) +
            ['coalesced_count' => $w['count'], 'first_seen' => $w['first'], 'last_seen' => $w['last']];
        return $s;
    }

    /** Adds payloads; drops oldest normal-priority, then oldest high-priority rows beyond max. */
    private function add(array &$s, array $payloads, float $now): void
    {
        foreach ($payloads as $p) {
            $sev = strtoupper($p['severity'] ?? '');
            $prio = in_array($p['event'], self::HIGH_PRIORITY, true) || $sev === 'HIGH' || $sev === 'CRITICAL' ? 1 : 0;
            $s['rows'][] = ['id' => $s['next_id']++, 'created' => $now, 'priority' => $prio, 'payload' => $p];
        }
        $excess = count($s['rows']) - (int) $this->o['outbox_max_rows'];
        if ($excess <= 0) {
            return;
        }
        $order = $s['rows'];
        usort($order, function ($a, $b) {
            return [$a['priority'], $a['id']] <=> [$b['priority'], $b['id']];
        });
        $drop = array_flip(array_map(function ($r) {
            return $r['id'];
        }, array_slice($order, 0, $excess)));
        $s['rows'] = array_values(array_filter($s['rows'], function ($r) use ($drop) {
            return !isset($drop[$r['id']]);
        }));
        $s['dropped'] += $excess;
    }

    private function report($err, ?array $payload): void
    {
        $cb = $this->o['on_send_error'];
        if (!$cb) {
            return;
        }
        try {
            $cb($err, $payload);
        } catch (\Throwable $e) {
            // ignored
        }
    }

    private static function limitLines(string $s, int $n): string
    {
        return implode("\n", array_slice(explode("\n", $s), 0, $n));
    }

    private static function nowIso(): string
    {
        $t = microtime(true);
        return gmdate('Y-m-d\TH:i:s', (int) $t) . sprintf('.%03dZ', (int) (($t - floor($t)) * 1000));
    }

    private static function uuid(): string
    {
        $b = random_bytes(16);
        $b[6] = chr(ord($b[6]) & 0x0f | 0x40);
        $b[8] = chr(ord($b[8]) & 0x3f | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
