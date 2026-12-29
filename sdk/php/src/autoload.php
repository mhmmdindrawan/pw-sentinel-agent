<?php
// Without Composer: require_once 'sdk/php/src/autoload.php';
spl_autoload_register(function ($class) {
    $prefix = 'Parkways\\Sentinel\\';
    if (strncmp($class, $prefix, strlen($prefix)) === 0) {
        $file = __DIR__ . '/' . substr($class, strlen($prefix)) . '.php';
        if (is_file($file)) {
            require $file;
        }
    }
});
