mod assets;
mod auth;
mod blocks;
mod complete;
mod config;
mod metrics;
mod protocol;
mod render;
mod ringbuf;
mod server;
mod session;
mod shell_init;
mod upgrade;

use anyhow::Result;
use clap::Parser;
use config::{Cli, Commands, OtpAction, UpgradeAction};
use tracing_subscriber::EnvFilter;

#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

#[export_name = "_rjem_malloc_conf"]
static MALLOC_CONF: &[u8] =
    b"background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:1000,narenas:2\0";

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("oterm=info")),
        )
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Serve(args) => server::run_server(args).await,
        Commands::Otp(otp) => match otp.action {
            OtpAction::Init {
                secret_path,
                issuer,
                account,
                force,
            } => {
                let secret = auth::generate_secret_bytes();
                let b32 = auth::save_secret_file(&secret_path, &secret, force)?;
                let totp = auth::build_totp(secret, &issuer, &config::resolve_account(&account))?;
                let url = totp.get_url();
                let qr = auth::render_qr_terminal(&url)?;
                println!("TOTP secret generated and saved to {}", secret_path.display());
                println!("Permissions set to 0600 (server-side binding only).\n");
                println!("{qr}\n");
                println!("Manual secret (Base32): {b32}");
                println!("otpauth URI:            {url}");
                Ok(())
            }
            OtpAction::Show {
                secret_path,
                issuer,
                account,
            } => {
                let secret = auth::load_secret_bytes(&secret_path)?;
                let b32 = auth::encode_base32(&secret);
                let totp = auth::build_totp(secret, &issuer, &config::resolve_account(&account))?;
                let url = totp.get_url();
                let qr = auth::render_qr_terminal(&url)?;
                println!("Server-side TOTP secret ({}):\n", secret_path.display());
                println!("{qr}\n");
                println!("Manual secret (Base32): {b32}");
                println!("otpauth URI:            {url}");
                Ok(())
            }
            OtpAction::Verify {
                secret_path,
                issuer,
                account,
                code,
            } => {
                let ok = auth::verify_secret_file_code(&secret_path, &issuer, &config::resolve_account(&account), &code)?;
                if ok {
                    println!("OK: valid TOTP code");
                    Ok(())
                } else {
                    anyhow::bail!("INVALID: TOTP code rejected");
                }
            }
        },
        Commands::Upgrade(u) => match u.action {
            UpgradeAction::Keygen { out } => {
                let (secret_hex, public_hex) = upgrade::generate_keypair(&out)?;
                println!("wrote {out}.key (0600) and {out}.pub");
                println!("public key (set OTERM_UPDATE_PUBKEY on every target): {public_hex}");
                println!("keep {out}.key off the targets; sign releases with `oterm upgrade sign`");
                let _ = secret_hex;
                Ok(())
            }
            UpgradeAction::Sign { key, input } => {
                let sig = upgrade::sign_file(&key, &input)?;
                println!("{sig}");
                Ok(())
            }
            UpgradeAction::Pubkey { key } => {
                println!("{}", upgrade::public_key_of(&key)?);
                Ok(())
            }
            UpgradeAction::Apply {
                staged,
                target,
                unit,
            } => match upgrade::apply(&staged, &target, &unit) {
                Ok(msg) => {
                    println!("{msg}");
                    Ok(())
                }
                Err(e) => anyhow::bail!("{e}"),
            },
        },
    }
}
