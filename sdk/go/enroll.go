package sentinel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

// EnrollOptions describe this instance to the site's agent.
type EnrollOptions struct {
	BaseURL    string
	SiteKey    string // the location's site key; used for this call only, never logged
	DeviceID   string
	Gate       string // gate code (kiosk) or application label: A–Z 0–9, ≤ 16
	Kind       string
	POS        string
	GateName   string
	Platform   string
	AppVersion string
	Timeout    time.Duration // default 5 s
}

// EnrollResult is the agent's answer; Token must be kept by the app.
type EnrollResult struct {
	DeviceID string `json:"device_id"`
	Location string `json:"location"`
	Gate     string `json:"gate"`
	POS      string `json:"pos,omitempty"`
	Kind     string `json:"kind,omitempty"`
	SiteName string `json:"site_name,omitempty"`
	Token    string `json:"token"`
}

// EnrollError: Status is the HTTP status when the agent answered (401 wrong
// key, 404 enrollment off, 409 managed in devices.yaml), 0 when unreachable.
type EnrollError struct {
	Status int
	Msg    string
}

func (e *EnrollError) Error() string { return e.Msg }

// Enroll registers this instance and returns its token. Enrolling the same
// DeviceID again issues a new token and the old one stops working.
func Enroll(ctx context.Context, o EnrollOptions) (*EnrollResult, error) {
	if o.Platform == "" {
		o.Platform = runtime.GOOS
	}
	if o.Timeout <= 0 {
		o.Timeout = 5 * time.Second
	}
	body := map[string]string{"site_key": o.SiteKey, "device_id": o.DeviceID, "gate": o.Gate, "platform": o.Platform}
	for k, v := range map[string]string{"kind": o.Kind, "pos": o.POS, "gate_name": o.GateName, "app_version": o.AppVersion} {
		if v != "" {
			body[k] = v
		}
	}
	b, _ := json.Marshal(body)
	ctx, cancel := context.WithTimeout(ctx, o.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(o.BaseURL, "/")+"/v1/enroll", bytes.NewReader(b))
	if err != nil {
		return nil, &EnrollError{Msg: "enroll failed: " + err.Error()}
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, &EnrollError{Msg: "enroll failed: " + err.Error()}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var out struct {
		EnrollResult
		Error string `json:"error"`
	}
	_ = json.Unmarshal(raw, &out)
	if resp.StatusCode >= 300 {
		return nil, &EnrollError{Status: resp.StatusCode, Msg: strings.TrimSpace(fmt.Sprintf("enroll failed: HTTP %d %s", resp.StatusCode, out.Error))}
	}
	if out.Token == "" {
		return nil, &EnrollError{Msg: "enroll failed: malformed response"}
	}
	return &out.EnrollResult, nil
}

// Connect is the usual way to start: options from the environment (see
// FromEnv). Without a token it reads tokenFile, or enrolls once with
// SENTINEL_SITE_KEY and saves the token there (mode 600).
func Connect(ctx context.Context, o Options, tokenFile string) (*Client, error) {
	o = FromEnv(o)
	if o.DeviceID == "" {
		return nil, &EnrollError{Msg: "SENTINEL_DEVICE_ID is not set"}
	}
	if tokenFile == "" {
		tokenFile = ".sentinel-token"
	}
	if o.Token == "" {
		if b, err := os.ReadFile(tokenFile); err == nil {
			o.Token = strings.TrimSpace(string(b))
		}
	}
	if o.Token == "" {
		key := os.Getenv("SENTINEL_SITE_KEY")
		if key == "" {
			return nil, &EnrollError{Msg: "no SENTINEL_TOKEN and no SENTINEL_SITE_KEY to enroll with"}
		}
		if o.Gate == "" {
			return nil, &EnrollError{Msg: "SENTINEL_GATE is not set (gate code or application label)"}
		}
		base := o.BaseURL
		if base == "" {
			base = "http://127.0.0.1:8787"
		}
		r, err := Enroll(ctx, EnrollOptions{BaseURL: base, SiteKey: key, DeviceID: o.DeviceID, Gate: o.Gate,
			Kind: o.Kind, POS: o.POS, GateName: o.GateName, Platform: o.Platform, AppVersion: o.AppVersion})
		if err != nil {
			return nil, err
		}
		o.Token = r.Token
		if err := os.WriteFile(tokenFile, []byte(r.Token+"\n"), 0o600); err != nil {
			return nil, errors.New("enrolled, but could not save the token: " + err.Error())
		}
	}
	return New(o), nil
}
