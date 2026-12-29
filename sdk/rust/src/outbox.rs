//! Events waiting for the agent's acknowledgement, oldest first, optionally
//! mirrored to a JSON file so they survive a restart.

use crate::Event;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Row {
    pub id: u64,
    pub created: u64, // unix ms
    pub priority: u8, // 1 = keep longer when full
    pub payload: Event,
}

pub(crate) struct Outbox {
    rows: Vec<Row>,
    next_id: u64,
    max_rows: usize,
    path: Option<PathBuf>,
    dirty: bool,
}

impl Outbox {
    /// Opens the file (if any). An unreadable file yields an in-memory outbox and the error.
    pub fn open(path: Option<PathBuf>, max_rows: usize) -> (Outbox, Option<String>) {
        let mut o = Outbox { rows: vec![], next_id: 1, max_rows, path: path.clone(), dirty: false };
        let Some(p) = path else { return (o, None) };
        match std::fs::read(&p) {
            Ok(b) if !b.is_empty() => match serde_json::from_slice::<Vec<Row>>(&b) {
                Ok(mut rows) => {
                    rows.sort_by_key(|r| r.id);
                    o.next_id = rows.last().map_or(1, |r| r.id + 1);
                    o.rows = rows;
                }
                Err(e) => {
                    o.path = None;
                    return (o, Some(e.to_string()));
                }
            },
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                o.path = None;
                return (o, Some(e.to_string()));
            }
        }
        (o, None)
    }

    /// Adds (event, priority) pairs; returns how many rows were dropped to stay
    /// within max_rows (oldest normal-priority first, then oldest high-priority).
    pub fn add(&mut self, evs: Vec<(Event, u8)>, now_ms: u64) -> usize {
        for (payload, priority) in evs {
            self.rows.push(Row { id: self.next_id, created: now_ms, priority, payload });
            self.next_id += 1;
            self.dirty = true;
        }
        let excess = self.rows.len().saturating_sub(self.max_rows);
        if excess == 0 {
            return 0;
        }
        let mut order: Vec<(u8, u64)> = self.rows.iter().map(|r| (r.priority, r.id)).collect();
        order.sort();
        let drop: std::collections::HashSet<u64> = order.into_iter().take(excess).map(|(_, id)| id).collect();
        self.rows.retain(|r| !drop.contains(&r.id));
        excess
    }

    pub fn peek(&self, n: usize) -> Vec<Row> {
        self.rows.iter().take(n).cloned().collect()
    }

    pub fn delete(&mut self, ids: &[u64]) {
        if ids.is_empty() {
            return;
        }
        let before = self.rows.len();
        self.rows.retain(|r| !ids.contains(&r.id));
        self.dirty |= self.rows.len() != before;
    }

    pub fn count(&self) -> usize {
        self.rows.len()
    }

    pub fn expire(&mut self, cutoff_ms: u64) -> usize {
        let before = self.rows.len();
        self.rows.retain(|r| r.created >= cutoff_ms);
        let n = before - self.rows.len();
        self.dirty |= n > 0;
        n
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    /// The file content to write when something changed (or when forced).
    pub fn snapshot(&mut self, force: bool) -> Option<(PathBuf, Vec<u8>)> {
        let path = self.path.clone()?;
        if !self.dirty && !force {
            return None;
        }
        self.dirty = false;
        serde_json::to_vec(&self.rows).ok().map(|b| (path, b))
    }
}

/// Replaces path atomically (temp file + rename).
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "outbox".into());
    let tmp = path.with_file_name(format!(".{name}.tmp"));
    write_private(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

/// Writes a file only the owner can read (mode 600 on Unix).
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()
}
