use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::warn;

const HALF_LIFE_MS: f64 = 7.0 * 24.0 * 3600.0 * 1000.0;
const MAX_KEYS: usize = 64;
const MAX_KEY_LEN: usize = 32;
const MAX_DELTA_PER_POST: u32 = 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyMetric {
    pub count: u64,
    pub score: f64,
    pub last_used_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct MetricsFile {
    total_taps: u64,
    updated_at_ms: u64,
    keys: BTreeMap<String, KeyMetric>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RankedKeyMetric {
    pub key: String,
    pub count: u64,
    pub score: f64,
    pub last_used_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MobileKeyMetricsSnapshot {
    pub total_taps: u64,
    pub updated_at_ms: u64,
    pub keys: BTreeMap<String, KeyMetric>,
    pub ranked: Vec<RankedKeyMetric>,
}

pub struct MobileKeyMetrics {
    path: PathBuf,
    inner: Mutex<MetricsFile>,
}

impl MobileKeyMetrics {
    pub fn load_default() -> Self {
        let path = resolve_metrics_path();
        Self::load_from(path)
    }

    pub fn load_from(path: PathBuf) -> Self {
        let initial = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<MetricsFile>(&s).ok())
            .unwrap_or_default();
        Self {
            path,
            inner: Mutex::new(initial),
        }
    }

    pub fn record_taps(&self, taps: &HashMap<String, u32>) -> u64 {
        let now = now_ms();
        let mut guard = self.inner.lock().unwrap();
        let mut changed = false;

        for (raw_key, &raw_delta) in taps {
            if raw_delta == 0 {
                continue;
            }
            let key = raw_key.trim();
            if key.is_empty()
                || key.len() > MAX_KEY_LEN
                || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            {
                continue;
            }
            if !guard.keys.contains_key(key) && guard.keys.len() >= MAX_KEYS {
                continue;
            }
            let delta = raw_delta.min(MAX_DELTA_PER_POST) as u64;
            let entry = guard.keys.entry(key.to_string()).or_insert(KeyMetric {
                count: 0,
                score: 0.0,
                last_used_ms: now,
            });
            let decayed = decay_score(entry.score, entry.last_used_ms, now);
            entry.count = entry.count.saturating_add(delta);
            entry.score = ((decayed + delta as f64) * 1000.0).round() / 1000.0;
            entry.last_used_ms = now;
            guard.total_taps = guard.total_taps.saturating_add(delta);
            guard.updated_at_ms = now;
            changed = true;
        }

        let total = guard.total_taps;
        if changed {
            if let Ok(json) = serde_json::to_string_pretty(&*guard) {
                let path = self.path.clone();
                // Best-effort atomic write
                if let Some(parent) = path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let tmp = path.with_extension("json.tmp");
                if fs::write(&tmp, &json).is_ok() {
                    if let Err(e) = fs::rename(&tmp, &path) {
                        warn!("failed to persist mobile key metrics to {}: {e}", path.display());
                    }
                }
            }
        }
        total
    }

    pub fn snapshot(&self) -> MobileKeyMetricsSnapshot {
        let now = now_ms();
        let guard = self.inner.lock().unwrap();
        let mut ranked: Vec<RankedKeyMetric> = guard
            .keys
            .iter()
            .map(|(k, v)| {
                let eff = (decay_score(v.score, v.last_used_ms, now) * 1000.0).round() / 1000.0;
                RankedKeyMetric {
                    key: k.clone(),
                    count: v.count,
                    score: eff,
                    last_used_ms: v.last_used_ms,
                }
            })
            .collect();
        ranked.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.count.cmp(&a.count))
                .then_with(|| a.key.cmp(&b.key))
        });

        MobileKeyMetricsSnapshot {
            total_taps: guard.total_taps,
            updated_at_ms: guard.updated_at_ms,
            keys: guard.keys.clone(),
            ranked,
        }
    }
}

fn decay_score(score: f64, last_used_ms: u64, now_ms: u64) -> f64 {
    if score <= 0.0 || now_ms <= last_used_ms {
        return score.max(0.0);
    }
    let elapsed = (now_ms - last_used_ms) as f64;
    score * 0.5_f64.powf(elapsed / HALF_LIFE_MS)
}

fn resolve_metrics_path() -> PathBuf {
    let preferred = PathBuf::from("/var/lib/oterm");
    if fs::create_dir_all(&preferred).is_ok() {
        return preferred.join("mobile_key_metrics.json");
    }
    PathBuf::from("/tmp/oterm-mobile-key-metrics.json")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_ranks_and_persists_mobile_key_metrics() {
        let tmp = std::env::temp_dir().join(format!("oterm-metrics-test-{}.json", now_ms()));
        let store = MobileKeyMetrics::load_from(tmp.clone());

        let mut batch = HashMap::new();
        batch.insert("paste".into(), 5);
        batch.insert("ctrl_c".into(), 2);
        batch.insert("bad key!".into(), 99); // rejected
        let total = store.record_taps(&batch);
        assert_eq!(total, 7);

        let reloaded = MobileKeyMetrics::load_from(tmp.clone());
        let snap = reloaded.snapshot();
        assert_eq!(snap.total_taps, 7);
        assert_eq!(snap.ranked.len(), 2);
        assert_eq!(snap.ranked[0].key, "paste");
        assert_eq!(snap.ranked[0].count, 5);
        assert_eq!(snap.ranked[1].key, "ctrl_c");

        let _ = fs::remove_file(tmp);
    }
}
