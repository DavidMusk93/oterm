use clap::{Args, Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "oterm",
    version,
    about = "oterm: Online Terminal — SOTA web terminal in Rust with server-side TOTP auth and persistent PTY sessions"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Start the oterm HTTP/WebSocket server
    Serve(ServeArgs),
    /// Manage server-side TOTP secret (bound strictly on server)
    Otp(OtpArgs),
    /// Binary self-upgrade helpers (keygen / sign / apply)
    Upgrade(UpgradeArgs),
}

#[derive(Args, Debug, Clone)]
pub struct ServeArgs {
    /// Listen address (host:port)
    #[arg(long, env = "OTERM_BIND", default_value = "127.0.0.1:8782")]
    pub bind: String,

    /// Base URL path where oterm is mounted (e.g. /oterm or /)
    #[arg(long, env = "OTERM_BASE_PATH", default_value = "/oterm")]
    pub base_path: String,

    /// Path to server-side TOTP secret file
    #[arg(long, env = "OTERM_SECRET_PATH", default_value = "/etc/oterm/totp.secret")]
    pub secret_path: PathBuf,

    /// OTP idle lock timeout in seconds; automatically renews on user activity (default: 1800 = 30 minutes)
    #[arg(long, env = "OTERM_AUTH_TTL", default_value_t = 1800)]
    pub auth_ttl: u64,

    /// Per-session scrollback ring buffer size in bytes (default: 100 MiB)
    #[arg(long, env = "OTERM_RING_BUFFER_BYTES", default_value_t = 100 * 1024 * 1024)]
    pub ring_buffer_bytes: usize,

    /// Dedicated tmux socket name for restart-proof persistent sessions
    #[arg(long, env = "OTERM_TMUX_SOCKET", default_value = "oterm")]
    pub tmux_socket: String,

    /// Project-level tmux config, applied only when oterm has to cold-start the
    /// tmux server. A live server is owned by the ops unit (`oterm-tmux@`), so
    /// upgrades never re-apply or mutate its options.
    #[arg(long, env = "OTERM_TMUX_CONF", default_value = "/etc/oterm/tmux.conf")]
    pub tmux_config: PathBuf,

    /// Disable tmux persistence backend even if tmux is installed
    #[arg(long, env = "OTERM_NO_TMUX", default_value_t = false)]
    pub no_tmux: bool,

    /// Maximum concurrent persistent PTY sessions
    #[arg(long, env = "OTERM_MAX_SESSIONS", default_value_t = 16)]
    pub max_sessions: usize,

    /// Shell executable to spawn in PTY
    #[arg(long, env = "OTERM_SHELL")]
    pub shell: Option<String>,

    /// Initial working directory for new PTY sessions
    #[arg(long, env = "OTERM_CWD")]
    pub cwd: Option<PathBuf>,

    /// Force Secure flag on session cookies (auto-detected via X-Forwarded-Proto if false)
    #[arg(long, env = "OTERM_SECURE_COOKIE", default_value_t = false)]
    pub secure_cookie: bool,

    /// TOTP issuer label
    #[arg(long, env = "OTERM_ISSUER", default_value = "oterm")]
    pub issuer: String,

    /// TOTP account label
    #[arg(long, env = "OTERM_ACCOUNT", default_value = "")]
    pub account: String,

    /// Human-readable backend label shown in the browser tab and UI (defaults to hostname)
    #[arg(long, env = "OTERM_LABEL")]
    pub label: Option<String>,

    /// Secret token gating POST {base}/api/upgrade; unset disables the upgrade API
    #[arg(long, env = "OTERM_UPDATE_TOKEN")]
    pub update_token: Option<String>,

    /// Ed25519 public key (hex, 32 bytes) every pushed binary must be signed with
    #[arg(long, env = "OTERM_UPDATE_PUBKEY")]
    pub update_pubkey: Option<String>,

    /// Directory where pushed binaries are staged before the swap
    #[arg(long, env = "OTERM_UPDATE_DIR", default_value = "/var/lib/oterm/upgrade")]
    pub update_dir: PathBuf,

    /// systemd unit restarted after the binary is replaced
    #[arg(long, env = "OTERM_UPDATE_UNIT", default_value = "oterm")]
    pub update_unit: String,
}

impl ServeArgs {
    /// Returns normalized base path: either "" (root) or "/segment" (no trailing slash).
    pub fn normalized_base_path(&self) -> String {
        let trimmed = self.base_path.trim().trim_end_matches('/');
        if trimmed.is_empty() || trimmed == "/" {
            String::new()
        } else if trimmed.starts_with('/') {
            trimmed.to_string()
        } else {
            format!("/{}", trimmed)
        }
    }

    pub fn resolved_shell(&self) -> String {
        self.shell
            .clone()
            .or_else(|| std::env::var("SHELL").ok())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/bash".to_string())
    }

    pub fn resolved_cwd(&self) -> PathBuf {
        self.cwd
            .clone()
            .or_else(|| std::env::var("HOME").ok().map(PathBuf::from))
            .unwrap_or_else(|| PathBuf::from("/root"))
    }
}

#[derive(Args, Debug)]
pub struct OtpArgs {
    #[command(subcommand)]
    pub action: OtpAction,
}

#[derive(Subcommand, Debug)]
pub enum OtpAction {
    /// Generate and bind a new server-side TOTP secret and display its QR code
    Init {
        #[arg(long, env = "OTERM_SECRET_PATH", default_value = "/etc/oterm/totp.secret")]
        secret_path: PathBuf,
        #[arg(long, env = "OTERM_ISSUER", default_value = "oterm")]
        issuer: String,
        #[arg(long, env = "OTERM_ACCOUNT", default_value = "")]
        account: String,
        /// Overwrite existing secret file if present
        #[arg(long, default_value_t = false)]
        force: bool,
    },
    /// Display the QR code and URI for the existing server-side TOTP secret
    Show {
        #[arg(long, env = "OTERM_SECRET_PATH", default_value = "/etc/oterm/totp.secret")]
        secret_path: PathBuf,
        #[arg(long, env = "OTERM_ISSUER", default_value = "oterm")]
        issuer: String,
        #[arg(long, env = "OTERM_ACCOUNT", default_value = "")]
        account: String,
    },
    /// Verify a 6-digit TOTP code against the server-side secret
    Verify {
        #[arg(long, env = "OTERM_SECRET_PATH", default_value = "/etc/oterm/totp.secret")]
        secret_path: PathBuf,
        #[arg(long, env = "OTERM_ISSUER", default_value = "oterm")]
        issuer: String,
        #[arg(long, env = "OTERM_ACCOUNT", default_value = "")]
        account: String,
        /// 6-digit TOTP code
        code: String,
    },
}

/// Short machine hostname (`/etc/hostname` first, then `$HOSTNAME`).
pub fn hostname() -> String {
    for path in ["/etc/hostname", "/proc/sys/kernel/hostname"] {
        if let Ok(s) = std::fs::read_to_string(path) {
            let name = s.trim();
            if !name.is_empty() {
                return name.split('.').next().unwrap_or(name).to_string();
            }
        }
    }
    std::env::var("HOSTNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "oterm".to_string())
}

/// Backend label used to tell several oterm instances apart in browser tabs.
/// Explicit `--label` / `OTERM_LABEL` wins, otherwise the short hostname.
pub fn resolve_label(label: &Option<String>) -> String {
    label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(hostname)
}

/// Fall back to the machine hostname when no explicit account is configured,
/// so the otpauth label is never hardcoded to a personal domain.
pub fn resolve_account(account: &str) -> String {
    if !account.trim().is_empty() {
        return account.trim().to_string();
    }
    std::fs::read_to_string("/etc/hostname")
        .map(|s| s.trim().to_string())
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "oterm".to_string())
}

#[derive(Args, Debug)]
pub struct UpgradeArgs {
    #[command(subcommand)]
    pub action: UpgradeAction,
}

#[derive(Subcommand, Debug)]
pub enum UpgradeAction {
    /// Generate an ed25519 update keypair (writes <out>.key and <out>.pub)
    Keygen {
        #[arg(long, default_value = "oterm-update")]
        out: String,
    },
    /// Sign a release binary: prints the hex signature for X-Oterm-Signature
    Sign {
        #[arg(long)]
        key: PathBuf,
        #[arg(long = "in")]
        input: PathBuf,
    },
    /// Install a staged binary and restart the unit (used by the API, detached)
    Apply {
        #[arg(long)]
        staged: PathBuf,
        #[arg(long)]
        target: PathBuf,
        #[arg(long, default_value = "oterm")]
        unit: String,
    },
    /// Verify that a key file matches a public key (sanity check before deploying)
    Pubkey {
        #[arg(long)]
        key: PathBuf,
    },
}
