<?php

namespace Parkways\Sentinel;

/**
 * Minimal JSON-over-HTTP POST: curl when available, PHP streams otherwise.
 * Returns [status, decodedBody]; status 0 means no answer (network error).
 */
final class Http
{
    /** @return array{0:int,1:mixed} */
    public static function postJson(string $url, $body, ?string $token, float $timeout): array
    {
        $json = json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PARTIAL_OUTPUT_ON_ERROR);
        $headers = ['Content-Type: application/json'];
        if ($token !== null && $token !== '') {
            $headers[] = 'Authorization: Bearer ' . $token;
        }
        if (function_exists('curl_init')) {
            $ch = curl_init($url);
            curl_setopt_array($ch, [
                CURLOPT_POST => true,
                CURLOPT_POSTFIELDS => $json,
                CURLOPT_HTTPHEADER => $headers,
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_CONNECTTIMEOUT_MS => (int) ($timeout * 1000),
                CURLOPT_TIMEOUT_MS => (int) ($timeout * 1000),
                CURLOPT_NOSIGNAL => true,
            ]);
            $raw = curl_exec($ch);
            $status = $raw === false ? 0 : (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            curl_close($ch);
            return [$status, $raw === false ? null : json_decode((string) $raw, true)];
        }
        $ctx = stream_context_create(['http' => [
            'method' => 'POST',
            'header' => implode("\r\n", $headers),
            'content' => $json,
            'timeout' => $timeout,
            'ignore_errors' => true,
        ]]);
        $raw = @file_get_contents($url, false, $ctx);
        $status = 0;
        // $http_response_header is set by the http wrapper in this scope.
        if (isset($http_response_header[0]) && preg_match('#^HTTP/\S+\s+(\d{3})#', $http_response_header[0], $m)) {
            $status = (int) $m[1];
        }
        return [$status, $raw === false ? null : json_decode((string) $raw, true)];
    }
}
