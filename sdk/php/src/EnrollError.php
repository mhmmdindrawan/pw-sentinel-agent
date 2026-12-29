<?php

namespace Parkways\Sentinel;

/** getCode() is the HTTP status when the agent answered (401, 404, 409), 0 when unreachable. */
final class EnrollError extends \RuntimeException
{
}
