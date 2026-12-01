use std::fs;
use std::path::PathBuf;
use tracing::warn;

const INIT_DIR: &str = "/tmp/oterm-shell-init";

const BASH_INIT_SCRIPT: &str = r#"# oterm OSC 133 shell integration for bash
# Load user's normal login/interactive shell configuration first.
if [ -f /etc/profile ]; then
  . /etc/profile
fi
if [ -f "$HOME/.bash_profile" ]; then
  . "$HOME/.bash_profile"
elif [ -f "$HOME/.bash_login" ]; then
  . "$HOME/.bash_login"
elif [ -f "$HOME/.profile" ]; then
  . "$HOME/.profile"
fi
if [ -z "${__OTERM_BASHRC_LOADED:-}" ] && [ -f "$HOME/.bashrc" ]; then
  __OTERM_BASHRC_LOADED=1
  . "$HOME/.bashrc"
fi

if [ -z "${__OTERM_OSC133_INSTALLED:-}" ]; then
  __OTERM_OSC133_INSTALLED=1
  bind 'set enable-bracketed-paste on' 2>/dev/null || true
  __OTERM_IN_CMD=0
  __OTERM_IN_PROMPT=1

  __oterm_osc() {
    if [ -n "${TMUX:-}" ]; then
      printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
    else
      printf '\033]%s\007' "$1"
    fi
  }

  __oterm_preexec() {
    [ "${__OTERM_IN_PROMPT:-0}" = "1" ] && return
    [ "${__OTERM_IN_CMD:-0}" = "1" ] && return
    local cmd="${BASH_COMMAND:-}"
    case "$cmd" in
      __oterm_precmd*|__oterm_preexec*) return ;;
    esac
    __OTERM_IN_CMD=1
    cmd="${cmd//$'\r'/ }"
    cmd="${cmd//$'\n'/ }"
    cmd="${cmd:0:2048}"
    __oterm_osc "133;C;${cmd}"
  }

  __oterm_precmd() {
    local rc=$?
    __OTERM_IN_PROMPT=1
    if [ "${__OTERM_IN_CMD:-0}" = "1" ]; then
      __oterm_osc "133;D;${rc}"
      __OTERM_IN_CMD=0
    fi
    __oterm_osc "7;file://${HOSTNAME:-localhost}${PWD}"
    __oterm_osc "133;A"
    case "${PS1:-}" in
      *"133;B"*) ;;
      *) PS1="${PS1}\[\$(__oterm_osc '133;B')\]" ;;
    esac
    __OTERM_IN_PROMPT=0
  }

  if declare -p PROMPT_COMMAND >/dev/null 2>&1 && [[ "$(declare -p PROMPT_COMMAND)" == "declare -a"* ]]; then
    PROMPT_COMMAND=(__oterm_precmd "${PROMPT_COMMAND[@]}")
  elif [ -n "${PROMPT_COMMAND:-}" ]; then
    PROMPT_COMMAND="__oterm_precmd; ${PROMPT_COMMAND}"
  else
    PROMPT_COMMAND="__oterm_precmd"
  fi

  trap '__oterm_preexec' DEBUG
fi
"#;

const ZSH_INIT_SCRIPT: &str = r#"# oterm OSC 133 shell integration for zsh
if [ -n "${OTERM_ORIG_ZDOTDIR:-}" ]; then
  ZDOTDIR="$OTERM_ORIG_ZDOTDIR"
  unset OTERM_ORIG_ZDOTDIR
else
  unset ZDOTDIR
fi

if [ -f /etc/zprofile ]; then
  . /etc/zprofile
fi
if [ -f "${ZDOTDIR:-$HOME}/.zprofile" ]; then
  . "${ZDOTDIR:-$HOME}/.zprofile"
fi
if [ -f "${ZDOTDIR:-$HOME}/.zshrc" ]; then
  . "${ZDOTDIR:-$HOME}/.zshrc"
fi

if [ -z "${__OTERM_OSC133_INSTALLED:-}" ]; then
  __OTERM_OSC133_INSTALLED=1
  __OTERM_IN_CMD=0

  __oterm_osc() {
    if [ -n "${TMUX:-}" ]; then
      printf '\033Ptmux;\033\033]%s\007\033\\' "$1"
    else
      printf '\033]%s\007' "$1"
    fi
  }

  __oterm_preexec() {
    __OTERM_IN_CMD=1
    local cmd="${1:-}"
    cmd="${cmd//$'\r'/ }"
    cmd="${cmd//$'\n'/ }"
    cmd="${cmd[1,2048]}"
    __oterm_osc "133;C;${cmd}"
  }

  __oterm_precmd() {
    local rc=$?
    if [ "${__OTERM_IN_CMD:-0}" = "1" ]; then
      __oterm_osc "133;D;${rc}"
      __OTERM_IN_CMD=0
    fi
    __oterm_osc "7;file://${HOST:-localhost}${PWD}"
    __oterm_osc "133;A"
    if [[ "${PROMPT:-}" != *"133;B"* ]]; then
      PROMPT="${PROMPT}%{\$(__oterm_osc '133;B')%}"
    fi
  }

  autoload -Uz add-zsh-hook
  add-zsh-hook preexec __oterm_preexec
  add-zsh-hook precmd __oterm_precmd
fi
"#;

fn shell_escape(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Ensures the OSC 133 init scripts exist on disk and returns the shell command
/// to launch inside a new tmux session. Falls back cleanly to a plain login
/// shell if writing the init files fails or the shell is unsupported.
pub fn build_integrated_shell_command(shell: &str) -> String {
    let dir = PathBuf::from(INIT_DIR);
    if let Err(e) = fs::create_dir_all(&dir) {
        warn!("failed to create {}: {e}", dir.display());
        return fallback_shell_command(shell);
    }

    if shell.ends_with("bash") {
        let bash_rc = dir.join("init.bash");
        if let Err(e) = fs::write(&bash_rc, BASH_INIT_SCRIPT) {
            warn!("failed to write {}: {e}", bash_rc.display());
            return fallback_shell_command(shell);
        }
        return format!(
            "exec {} --rcfile {} -i",
            shell_escape(shell),
            shell_escape(&bash_rc.to_string_lossy())
        );
    }

    if shell.ends_with("zsh") {
        let zsh_dir = dir.join("zsh");
        if let Err(e) = fs::create_dir_all(&zsh_dir) {
            warn!("failed to create {}: {e}", zsh_dir.display());
            return fallback_shell_command(shell);
        }
        let zsh_rc = zsh_dir.join(".zshrc");
        if let Err(e) = fs::write(&zsh_rc, ZSH_INIT_SCRIPT) {
            warn!("failed to write {}: {e}", zsh_rc.display());
            return fallback_shell_command(shell);
        }
        return format!(
            "OTERM_ORIG_ZDOTDIR=\"${{ZDOTDIR:-}}\" ZDOTDIR={} exec {} -l",
            shell_escape(&zsh_dir.to_string_lossy()),
            shell_escape(shell)
        );
    }

    fallback_shell_command(shell)
}

fn fallback_shell_command(shell: &str) -> String {
    if shell.ends_with("bash") || shell.ends_with("zsh") {
        format!("exec {} -l", shell_escape(shell))
    } else {
        format!("exec {}", shell_escape(shell))
    }
}
