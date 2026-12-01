//! Signed binary self-upgrade (opt-in).
//!
//! Every oterm instance is a single self-contained binary (web assets are embedded),
//! so a multi-host upgrade is "push one file per arch". This module adds an optional
//! endpoint for that:
//!
//! ```text
//! POST {base}/api/upgrade            body = raw binary
//!      X-Oterm-Update-Token: <token>          (required; env OTERM_UPDATE_TOKEN)
//!      X-Oterm-Signature:   <hex ed25519>     (required when OTERM_UPDATE_PUBKEY is set)
//!      X-Oterm-Version:     <label>           (optional, logged)
//! GET  {base}/api/upgrade/status     same token header
//! ```
//!
//! The handler only *stages* the file: it verifies the signature, writes it under
//! `OTERM_UPDATE_DIR`, then hands the swap to a detached transient systemd unit so the
//! restart cannot kill the swap halfway and the HTTP response can be flushed first.
//! `oterm upgrade apply` sanity-checks the new binary (`--version`), keeps a backup of
//! the previous one, atomically renames over the target and restarts the unit.
//!
//! Disabled unless a token is configured: without one the routes are not even mounted.

use crate::server::AppState;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::{info, warn};

/// Anything smaller than this cannot be a release binary; larger ones are refused
/// before touching the disk (Cloudflare also caps request bodies).
pub const MIN_BYTES: usize = 1 << 20;
pub const MAX_BYTES: usize = 96 << 20;

#[derive(Clone, Debug)]
pub struct UpgradeConfig {
    pub token: Option<String>,
    /// Ed25519 verifying key (32 raw bytes, hex in env). When set, every push must be
    /// signed; the private key never leaves the build host.
    pub pubkey: Option<[u8; 32]>,
    pub dir: PathBuf,
    pub unit: String,
}

impl UpgradeConfig {
    pub fn enabled(&self) -> bool {
        self.token.is_some()
    }

    pub fn staged_path(&self) -> PathBuf {
        self.dir.join("oterm.staged")
    }

    pub fn parse_pubkey(hex_key: Option<&str>) -> Result<Option<[u8; 32]>, String> {
        let Some(raw) = hex_key.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let bytes = hex::decode(raw).map_err(|e| format!("update pubkey is not hex: {e}"))?;
        if bytes.len() != 32 {
            return Err(format!(
                "update pubkey must be 32 bytes (64 hex chars), got {}",
                bytes.len()
            ));
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&bytes);
        Ok(Some(key))
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn reply(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "error": code, "message": message }))).into_response()
}

fn authorized(cfg: &UpgradeConfig, headers: &HeaderMap) -> bool {
    let Some(expected) = cfg.token.as_deref().filter(|t| !t.is_empty()) else {
        return false;
    };
    headers
        .get("x-oterm-update-token")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|got| constant_time_eq(got, expected))
}

fn verify_signature(cfg: &UpgradeConfig, headers: &HeaderMap, body: &[u8]) -> Result<(), String> {
    let Some(pubkey) = cfg.pubkey else {
        return Ok(());
    };
    let raw = headers
        .get("x-oterm-signature")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing X-Oterm-Signature".to_string())?;
    let sig_bytes = hex::decode(raw.trim()).map_err(|_| "signature is not hex".to_string())?;
    let sig_arr: [u8; 64] = sig_bytes
        .as_slice()
        .try_into()
        .map_err(|_| format!("signature must be 64 bytes, got {}", sig_bytes.len()))?;
    let key = ed25519_dalek::VerifyingKey::from_bytes(&pubkey)
        .map_err(|_| "configured pubkey is not a valid ed25519 point".to_string())?;
    use ed25519_dalek::Verifier;
    key.verify(body, &ed25519_dalek::Signature::from_bytes(&sig_arr))
        .map_err(|_| "signature does not match the payload".to_string())
}

fn now_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn stage(cfg: &UpgradeConfig, body: &[u8]) -> Result<(PathBuf, String), String> {
    fs::create_dir_all(&cfg.dir).map_err(|e| format!("cannot create {}: {e}", cfg.dir.display()))?;
    let _ = fs::set_permissions(&cfg.dir, fs::Permissions::from_mode(0o700));
    let staged = cfg.staged_path();
    let tmp = cfg.dir.join(format!("oterm.staged.{}", now_ts()));
    fs::write(&tmp, body).map_err(|e| format!("write failed: {e}"))?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("chmod failed: {e}"))?;
    fs::rename(&tmp, &staged).map_err(|e| format!("rename failed: {e}"))?;
    let digest = Sha256::digest(body);
    Ok((staged, hex::encode(digest)))
}

fn schedule_apply(cfg: &UpgradeConfig, staged: &Path) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot resolve own path: {e}"))?;
    let unit = format!("oterm-upgrade-{}", now_ts());
    let out = Command::new("systemd-run")
        .args([
            "--collect",
            "--no-block",
            "--quiet",
            &format!("--unit={unit}"),
        ])
        .arg(&exe)
        .args([
            "upgrade",
            "apply",
            "--staged",
            &staged.to_string_lossy(),
            "--target",
            &exe.to_string_lossy(),
            "--unit",
            &cfg.unit,
        ])
        .output()
        .map_err(|e| format!("systemd-run unavailable: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("systemd-run failed: {}", stderr.trim()));
    }
    Ok(unit)
}

/// GET {base}/api/upgrade/status — what is running and what is staged.
pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let cfg = &state.upgrade;
    if !authorized(cfg, &headers) {
        return reply(StatusCode::UNAUTHORIZED, "update_auth_required", "invalid or missing X-Oterm-Update-Token");
    }
    let staged = cfg.staged_path();
    let staged_info = match fs::metadata(&staged) {
        Ok(m) => json!({
            "path": staged.display().to_string(),
            "bytes": m.len(),
            "modified": m.modified().ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs()),
        }),
        Err(_) => json!(null),
    };
    Json(json!({
        "ok": true,
        "running": {
            "version": env!("CARGO_PKG_VERSION"),
            "label": state.label.as_str(),
            "hostname": state.hostname.as_str(),
            "exe": std::env::current_exe().ok().map(|p| p.display().to_string()),
            // Lets a push be verified even when the version string does not change.
            "exe_sha256": exe_sha256(),
        },
        "upgrade": {
            "enabled": cfg.enabled(),
            "signature_required": cfg.pubkey.is_some(),
            "dir": cfg.dir.display().to_string(),
            "unit": cfg.unit,
            "staged": staged_info,
            "limits": { "min_bytes": MIN_BYTES, "max_bytes": MAX_BYTES },
        }
    }))
    .into_response()
}

/// POST {base}/api/upgrade — stage a signed binary and schedule the swap.
pub async fn push(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let cfg = &state.upgrade;
    let peer = headers
        .get("cf-connecting-ip")
        .or_else(|| headers.get("x-forwarded-for"))
        .and_then(|v| v.to_str().ok())
        .unwrap_or("-")
        .to_string();

    if !authorized(cfg, &headers) {
        warn!("upgrade rejected from {peer}: bad token");
        return reply(StatusCode::UNAUTHORIZED, "update_auth_required", "invalid or missing X-Oterm-Update-Token");
    }
    if body.len() < MIN_BYTES {
        return reply(StatusCode::BAD_REQUEST, "payload_too_small", "that is not a release binary");
    }
    if body.len() > MAX_BYTES {
        return reply(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large", "binary exceeds the configured limit");
    }
    if let Err(e) = verify_signature(cfg, &headers, &body) {
        warn!("upgrade rejected from {peer}: {e}");
        return reply(StatusCode::FORBIDDEN, "bad_signature", &e);
    }

    let (staged, sha256) = match stage(cfg, &body) {
        Ok(v) => v,
        Err(e) => {
            warn!("upgrade staging failed: {e}");
            return reply(StatusCode::INTERNAL_SERVER_ERROR, "stage_failed", &e);
        }
    };

    let requested = headers
        .get("x-oterm-version")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("-")
        .to_string();

    match schedule_apply(cfg, &staged) {
        Ok(unit) => {
            info!(
                "upgrade accepted from {peer}: {} bytes sha256={sha256} requested_version={requested} unit={unit}",
                body.len()
            );
            (
                StatusCode::ACCEPTED,
                Json(json!({
                    "ok": true,
                    "staged": staged.display().to_string(),
                    "bytes": body.len(),
                    "sha256": sha256,
                    "requested_version": requested,
                    "apply_unit": unit,
                    "message": "staged; the service will restart in ~1s",
                })),
            )
                .into_response()
        }
        Err(e) => {
            warn!("upgrade staged but apply could not be scheduled: {e}");
            reply(StatusCode::INTERNAL_SERVER_ERROR, "apply_not_scheduled", &e)
        }
    }
}

/// Apply a staged binary: sanity-check, back up, atomically replace, restart.
/// Runs from a transient systemd unit so it survives the restart it triggers.
pub fn apply(staged: &Path, target: &Path, unit: &str) -> Result<String, String> {
    // Give the HTTP response a moment to flush before the restart drops connections.
    std::thread::sleep(std::time::Duration::from_millis(1200));

    let check = Command::new(staged)
        .arg("--version")
        .output()
        .map_err(|e| format!("cannot execute staged binary: {e}"))?;
    if !check.status.success() {
        return Err(format!(
            "staged binary failed --version (status {:?})",
            check.status.code()
        ));
    }

    let ts = now_ts();
    let backup = PathBuf::from(format!("{}.bak-{ts}", target.display()));
    if target.exists() {
        fs::copy(target, &backup).map_err(|e| format!("backup failed: {e}"))?;
    }
    let tmp = PathBuf::from(format!("{}.next", target.display()));
    fs::copy(staged, &tmp).map_err(|e| format!("copy failed: {e}"))?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("chmod failed: {e}"))?;
    fs::rename(&tmp, target).map_err(|e| format!("atomic replace failed: {e}"))?;

    let repo_dir = target.parent().unwrap_or_else(|| Path::new("/usr/local/bin"));
    prune_backups(repo_dir, &target.file_name().unwrap_or_default().to_string_lossy(), 3);

    let restarted = Command::new("systemctl").args(["restart", unit]).output();
    let _ = fs::remove_file(staged);
    match restarted {
        Ok(o) if o.status.success() => Ok(format!("installed {} and restarted {unit}", target.display())),
        Ok(o) => Err(format!(
            "installed {} but `systemctl restart {unit}` failed: {}",
            target.display(),
            String::from_utf8_lossy(&o.stderr).trim()
        )),
        Err(e) => Err(format!("installed {} but cannot run systemctl: {e}", target.display())),
    }
}

fn prune_backups(dir: &Path, stem: &str, keep: usize) {
    let prefix = format!("{stem}.bak-");
    let mut backups: Vec<PathBuf> = fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| n.to_string_lossy().starts_with(&prefix))
                .unwrap_or(false)
        })
        .collect();
    backups.sort();
    let excess = backups.len().saturating_sub(keep);
    for old in backups.into_iter().take(excess) {
        let _ = fs::remove_file(old);
    }
}

use ed25519_dalek::{Signer, SigningKey};

/// Create `<out>.key` (hex seed, 0600) and `<out>.pub` (hex verifying key).
/// Returns (secret_hex, public_hex).
pub fn generate_keypair(out: &str) -> anyhow::Result<(String, String)> {
    let mut csprng = rand::rngs::OsRng;
    let sk = SigningKey::generate(&mut csprng);
    let secret_hex = hex::encode(sk.to_bytes());
    let public_hex = hex::encode(sk.verifying_key().to_bytes());

    let key_path = format!("{out}.key");
    fs::write(&key_path, format!("{secret_hex}\n"))?;
    fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600))?;
    let pub_path = format!("{out}.pub");
    fs::write(&pub_path, format!("{public_hex}\n"))?;
    Ok((secret_hex, public_hex))
}

fn load_signing_key(key: &Path) -> anyhow::Result<SigningKey> {
    let raw = fs::read_to_string(key)?;
    let bytes = hex::decode(raw.trim())?;
    let arr: [u8; 32] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| anyhow::anyhow!("key file must contain a 32-byte hex seed"))?;
    Ok(SigningKey::from_bytes(&arr))
}

/// Hex signature for `X-Oterm-Signature` over the exact bytes that will be pushed.
pub fn sign_file(key: &Path, input: &Path) -> anyhow::Result<String> {
    let sk = load_signing_key(key)?;
    let data = fs::read(input)?;
    Ok(hex::encode(sk.sign(&data).to_bytes()))
}

/// The verifying key that belongs to `key` (paste into OTERM_UPDATE_PUBKEY).
pub fn public_key_of(key: &Path) -> anyhow::Result<String> {
    Ok(hex::encode(load_signing_key(key)?.verifying_key().to_bytes()))
}

/// sha256 of the binary that is currently on disk at `current_exe()`.
pub fn exe_sha256() -> Option<String> {
    let path = std::env::current_exe().ok()?;
    let data = fs::read(path).ok()?;
    Some(hex::encode(Sha256::digest(&data)))
}
