package sentinel

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
)

// row is one event waiting for the agent's acknowledgement.
type row struct {
	ID       int64  `json:"id"`
	Created  int64  `json:"created"` // unix ms
	Priority int    `json:"priority"`
	Payload  *Event `json:"payload"`
}

// outbox keeps rows in memory, oldest first, and optionally mirrors them
// to a JSON file so they survive a restart. Not safe for concurrent use;
// the client holds its mutex around every call.
type outbox struct {
	rows    []*row // ordered by ID
	nextID  int64
	maxRows int
	path    string
	dirty   bool
}

func newOutbox(path string, maxRows int) (*outbox, error) {
	o := &outbox{nextID: 1, maxRows: maxRows, path: path}
	if path == "" {
		return o, nil
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return o, nil
	}
	if err != nil {
		return nil, err
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &o.rows); err != nil {
			return nil, err
		}
	}
	sort.Slice(o.rows, func(i, j int) bool { return o.rows[i].ID < o.rows[j].ID })
	for _, r := range o.rows {
		if r.ID >= o.nextID {
			o.nextID = r.ID + 1
		}
	}
	return o, nil
}

// add stores events and returns how many rows were dropped to stay within
// maxRows: oldest normal-priority first, then oldest high-priority.
func (o *outbox) add(evs []*Event, now int64) int {
	for _, e := range evs {
		p := 0
		if isHighPriority(e) {
			p = 1
		}
		o.rows = append(o.rows, &row{ID: o.nextID, Created: now, Priority: p, Payload: e})
		o.nextID++
	}
	o.dirty = o.dirty || len(evs) > 0
	excess := len(o.rows) - o.maxRows
	if excess <= 0 {
		return 0
	}
	victims := make([]*row, len(o.rows))
	copy(victims, o.rows)
	sort.SliceStable(victims, func(i, j int) bool {
		if victims[i].Priority != victims[j].Priority {
			return victims[i].Priority < victims[j].Priority
		}
		return victims[i].ID < victims[j].ID
	})
	drop := map[int64]bool{}
	for _, r := range victims[:excess] {
		drop[r.ID] = true
	}
	o.remove(drop)
	return excess
}

func (o *outbox) peek(n int) []*row {
	if n > len(o.rows) {
		n = len(o.rows)
	}
	out := make([]*row, n)
	copy(out, o.rows[:n])
	return out
}

func (o *outbox) delete(ids []int64) {
	if len(ids) == 0 {
		return
	}
	drop := make(map[int64]bool, len(ids))
	for _, id := range ids {
		drop[id] = true
	}
	o.remove(drop)
}

func (o *outbox) remove(drop map[int64]bool) {
	kept := o.rows[:0]
	for _, r := range o.rows {
		if !drop[r.ID] {
			kept = append(kept, r)
		}
	}
	for i := len(kept); i < len(o.rows); i++ {
		o.rows[i] = nil
	}
	if len(kept) != len(o.rows) {
		o.dirty = true
	}
	o.rows = kept
}

func (o *outbox) count() int { return len(o.rows) }

// expire drops rows created before cutoff (unix ms).
func (o *outbox) expire(cutoff int64) int {
	drop := map[int64]bool{}
	for _, r := range o.rows {
		if r.Created < cutoff {
			drop[r.ID] = true
		}
	}
	o.remove(drop)
	return len(drop)
}

// snapshot returns the file content to write, or nil when nothing changed.
func (o *outbox) snapshot() []byte {
	if o.path == "" || !o.dirty {
		return nil
	}
	o.dirty = false
	b, err := json.Marshal(o.rows)
	if err != nil {
		o.dirty = true
		return nil
	}
	return b
}

// writeFile replaces path atomically (temp file + rename).
func writeFile(path string, b []byte) error {
	tmp := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
