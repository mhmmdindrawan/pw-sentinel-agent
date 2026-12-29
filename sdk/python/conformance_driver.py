"""Conformance driver for sdk/conformance/run.mjs (reference SDK).

Performs one scenario against a real agent and prints one JSON line.
Configuration comes from the runner through SENTINEL_* and CONF_* variables.
"""
import json
import os
import sys
import time

from parkways_sentinel import SentinelClient, enroll

env = os.environ
scenario = sys.argv[1] if len(sys.argv) > 1 else ""
tag = env.get("CONF_TAG", "")


def client(**extra):
    kw = dict(device_id=env["SENTINEL_DEVICE_ID"], base_url=env["SENTINEL_AGENT_URL"],
              token=env.get("SENTINEL_TOKEN"), kind=env.get("SENTINEL_KIND"),
              gate=env.get("SENTINEL_GATE"), app_version="9.9.9")
    kw.update(extra)
    return SentinelClient(**kw)


def out(**o):
    print(json.dumps(o))


if scenario == "basic":
    r = enroll(env["SENTINEL_AGENT_URL"], env["SENTINEL_SITE_KEY"], env["SENTINEL_DEVICE_ID"], env["SENTINEL_GATE"],
               gate_name="Conformance Python", app_version="9.9.9", kind=env.get("SENTINEL_KIND"))
    c = client(token=r["token"], heartbeat_interval=0.3)
    c.error("CONF_EVENT", message=tag, severity="MEDIUM", tag=tag)
    try:
        raise RuntimeError("conformance " + tag)
    except RuntimeError:
        c.exception()
    c.api_error("/conformance", 500, 42)
    c.beat()
    ok = c.flush(5)
    time.sleep(0.8)
    c.close()
    out(ok=ok, token=r["token"])
elif scenario == "coalesce":
    c = client(coalesce_window=1.0)
    for _ in range(5):
        c.error("CONF_REPEAT", message=tag)
    time.sleep(1.6)
    out(ok=c.flush(5))
    c.close()
elif scenario == "outage":
    c = client(max_backoff=1.0, coalesce_window=0)
    for i in range(1, 4):
        c.error("CONF_OUTAGE_%d" % i, message=tag)
    out(ok=c.flush(20))
    c.close()
elif scenario == "persist-write":
    c = client(outbox_path=env["CONF_OUTBOX"], max_backoff=0.5)
    c.error("CONF_PERSIST", message=tag)
    c.close(0.5)
    out(ok=True, pending=c.pending())
elif scenario == "persist-read":
    c = client(outbox_path=env["CONF_OUTBOX"])
    out(ok=c.flush(5))
    c.close()
elif scenario == "badtoken":
    c = client(token="wrong-token-for-conformance", max_backoff=0.3)
    c.error("CONF_BAD", message=tag)
    delivered = c.flush(1.5)
    out(ok=not delivered, pending=c.pending())
    c.close(0.1)
else:
    out(ok=False, error="unknown scenario " + scenario)
    sys.exit(2)
