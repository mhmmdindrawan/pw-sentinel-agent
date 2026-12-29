<?php

namespace Parkways\Sentinel;

/**
 * Shared state of every PHP process of one app: the outbox, coalescing
 * windows, backoff and heartbeat bookkeeping, in one JSON file guarded by
 * flock(). PHP-FPM runs many short processes, so this file is what makes
 * them behave like one long-running client.
 */
final class Store
{
    private string $path;

    public function __construct(string $path)
    {
        $this->path = $path;
    }

    public function path(): string
    {
        return $this->path;
    }

    /**
     * Runs $fn(array &$state) under an exclusive lock and saves the result.
     * Returns whatever $fn returns.
     */
    public function update(callable $fn)
    {
        $fh = @fopen($this->path, 'c+');
        if ($fh === false) {
            throw new \RuntimeException('cannot open Sentinel outbox ' . $this->path);
        }
        @chmod($this->path, 0600);
        try {
            if (!flock($fh, LOCK_EX)) {
                throw new \RuntimeException('cannot lock Sentinel outbox ' . $this->path);
            }
            $raw = stream_get_contents($fh);
            $state = $raw ? json_decode($raw, true) : null;
            if (!is_array($state)) {
                $state = [];
            }
            $state += self::fresh();
            $result = $fn($state);
            $out = json_encode($state, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PARTIAL_OUTPUT_ON_ERROR);
            ftruncate($fh, 0);
            rewind($fh);
            fwrite($fh, $out);
            fflush($fh);
            return $result;
        } finally {
            flock($fh, LOCK_UN);
            fclose($fh);
        }
    }

    /** Reads without changing anything. */
    public function read(): array
    {
        return $this->update(function (array &$s) {
            return $s;
        });
    }

    public static function fresh(): array
    {
        return [
            'rows' => [],              // [{id, created, priority, payload}] oldest first
            'next_id' => 1,
            'dropped' => 0,            // discarded since the file was created
            'failures' => 0,
            'next_attempt' => 0.0,     // unix seconds
            'offline_since' => null,
            'dropped_at_offline' => 0,
            'pending_at_reconnect' => 0,
            'windows' => [],           // coalescing: key => {start, count, first, last, template}
            'last_heartbeat' => 0.0,
            'lease_until' => 0.0,      // a process is sending until then
            'batch_supported' => true,
            'heartbeat_supported' => true,
        ];
    }
}
