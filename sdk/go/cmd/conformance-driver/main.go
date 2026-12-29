// Command conformance-driver performs one scenario of
// sdk/conformance/run.mjs against a real agent and prints one JSON line.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	sentinel "github.com/mhmmdindrawan/pw-sentinel-agent/sdk/go"
)

func main() {
	env := os.Getenv
	tag := env("CONF_TAG")
	out := func(v map[string]any) { b, _ := json.Marshal(v); fmt.Println(string(b)) }
	opts := func() sentinel.Options {
		return sentinel.Options{BaseURL: env("SENTINEL_AGENT_URL"), DeviceID: env("SENTINEL_DEVICE_ID"), Token: env("SENTINEL_TOKEN"),
			Kind: env("SENTINEL_KIND"), Gate: env("SENTINEL_GATE"), AppVersion: "9.9.9"}
	}
	scenario := ""
	if len(os.Args) > 1 {
		scenario = os.Args[1]
	}
	switch scenario {
	case "basic":
		r, err := sentinel.Enroll(context.Background(), sentinel.EnrollOptions{BaseURL: env("SENTINEL_AGENT_URL"), SiteKey: env("SENTINEL_SITE_KEY"),
			DeviceID: env("SENTINEL_DEVICE_ID"), Gate: env("SENTINEL_GATE"), Kind: env("SENTINEL_KIND"), GateName: "Conformance Go", AppVersion: "9.9.9"})
		if err != nil {
			out(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		o := opts()
		o.Token, o.HeartbeatInterval = r.Token, 300*time.Millisecond
		c := sentinel.New(o)
		c.Error("CONF_EVENT", sentinel.Fields{Message: tag, Severity: sentinel.Medium, Context: map[string]any{"tag": tag}})
		c.Exception(errors.New("conformance "+tag), sentinel.Fields{})
		c.APIError("/conformance", 500, 42*time.Millisecond, sentinel.Fields{})
		c.Beat()
		ok := c.Flush(5 * time.Second)
		time.Sleep(800 * time.Millisecond)
		c.Close(2 * time.Second)
		out(map[string]any{"ok": ok, "token": r.Token})
	case "coalesce":
		o := opts()
		o.CoalesceWindow = time.Second
		c := sentinel.New(o)
		for i := 0; i < 5; i++ {
			c.Error("CONF_REPEAT", sentinel.Fields{Message: tag})
		}
		time.Sleep(1600 * time.Millisecond)
		out(map[string]any{"ok": c.Flush(5 * time.Second)})
		c.Close(2 * time.Second)
	case "outage":
		o := opts()
		o.MaxBackoff, o.CoalesceWindow = time.Second, -1
		c := sentinel.New(o)
		for i := 1; i <= 3; i++ {
			c.Error(fmt.Sprintf("CONF_OUTAGE_%d", i), sentinel.Fields{Message: tag})
		}
		out(map[string]any{"ok": c.Flush(20 * time.Second)})
		c.Close(2 * time.Second)
	case "persist-write":
		o := opts()
		o.OutboxPath, o.MaxBackoff = env("CONF_OUTBOX"), 500*time.Millisecond
		c := sentinel.New(o)
		c.Error("CONF_PERSIST", sentinel.Fields{Message: tag})
		c.Close(500 * time.Millisecond)
		out(map[string]any{"ok": true, "pending": c.Pending()})
	case "persist-read":
		o := opts()
		o.OutboxPath = env("CONF_OUTBOX")
		c := sentinel.New(o)
		out(map[string]any{"ok": c.Flush(5 * time.Second)})
		c.Close(2 * time.Second)
	case "badtoken":
		o := opts()
		o.Token, o.MaxBackoff = "wrong-token-for-conformance", 300*time.Millisecond
		c := sentinel.New(o)
		c.Error("CONF_BAD", sentinel.Fields{Message: tag})
		delivered := c.Flush(1500 * time.Millisecond)
		out(map[string]any{"ok": !delivered, "pending": c.Pending()})
		c.Close(100 * time.Millisecond)
	default:
		out(map[string]any{"ok": false, "error": "unknown scenario " + scenario})
		os.Exit(2)
	}
}
