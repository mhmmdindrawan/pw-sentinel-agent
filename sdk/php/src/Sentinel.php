<?php

namespace Parkways\Sentinel;

/** Enrollment and the usual way to start. */
final class Sentinel
{
    /**
     * Registers this app with the site's agent and returns the agent's answer
     * (token, location, gate, kind…). Enrolling the same device_id again issues
     * a new token; the old one stops working. Throws EnrollError on failure.
     *
     * $o: base_url, site_key, device_id, gate, kind, pos, gate_name, platform,
     * app_version, timeout (s, default 5).
     */
    public static function enroll(array $o): array
    {
        $body = [
            'site_key' => (string) ($o['site_key'] ?? ''),
            'device_id' => (string) ($o['device_id'] ?? ''),
            'gate' => (string) ($o['gate'] ?? ''),
            'platform' => (string) ($o['platform'] ?? 'php'),
        ];
        foreach (['kind', 'pos', 'gate_name', 'app_version'] as $k) {
            if (!empty($o[$k])) {
                $body[$k] = (string) $o[$k];
            }
        }
        $url = rtrim((string) ($o['base_url'] ?? 'http://127.0.0.1:8787'), '/') . '/v1/enroll';
        [$status, $resp] = Http::postJson($url, $body, null, (float) ($o['timeout'] ?? 5.0));
        if ($status === 0) {
            throw new EnrollError('enroll failed: agent unreachable', 0);
        }
        if ($status < 200 || $status >= 300) {
            $detail = is_array($resp) ? ($resp['error'] ?? '') : '';
            throw new EnrollError(trim("enroll failed: HTTP $status $detail"), $status);
        }
        if (!is_array($resp) || empty($resp['token'])) {
            throw new EnrollError('enroll failed: malformed response', $status);
        }
        return $resp;
    }

    /**
     * Options from the environment (see Client::fromEnv). Without a token it
     * reads $tokenFile, or enrolls once with SENTINEL_SITE_KEY and saves the
     * token there (mode 600). Throws EnrollError when it cannot get a token.
     */
    public static function connect(array $options = [], string $tokenFile = '.sentinel-token'): Client
    {
        $o = Client::envOptions($options) + [
            'base_url' => 'http://127.0.0.1:8787', 'device_id' => '', 'token' => null, 'kind' => null, 'gate' => null,
            'pos' => null, 'gate_name' => null, 'platform' => 'php', 'app_version' => null,
        ];
        if (!$o['device_id']) {
            throw new EnrollError('SENTINEL_DEVICE_ID is not set', 0);
        }
        if (!$o['token'] && is_readable($tokenFile)) {
            $o['token'] = trim((string) file_get_contents($tokenFile)) ?: null;
        }
        if (!$o['token']) {
            $key = $options['site_key'] ?? getenv('SENTINEL_SITE_KEY');
            if (!$key) {
                throw new EnrollError('no SENTINEL_TOKEN and no SENTINEL_SITE_KEY to enroll with', 0);
            }
            if (!$o['gate']) {
                throw new EnrollError('SENTINEL_GATE is not set (gate code or application label)', 0);
            }
            $r = self::enroll([
                'base_url' => $o['base_url'], 'site_key' => $key, 'device_id' => $o['device_id'], 'gate' => $o['gate'],
                'kind' => $o['kind'], 'pos' => $o['pos'], 'gate_name' => $o['gate_name'], 'platform' => $o['platform'],
                'app_version' => $o['app_version'],
            ]);
            $o['token'] = $r['token'];
            $old = umask(0077);
            file_put_contents($tokenFile, $r['token'] . "\n");
            umask($old);
        }
        unset($o['site_key']);
        return new Client($o);
    }
}
