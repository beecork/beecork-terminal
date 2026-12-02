// PTY bridge: spawns real pseudo-terminals in Rust, one per session id, streams
// their output to the webview over Tauri Channels, and accepts input / resize.
// Sessions keep running in the background until explicitly killed.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Mutex, MutexGuard};
use std::thread;

use base64::Engine;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

// Shared with the rest of the app rather than re-derived here. `home_or_root` is
// where a shell opens when no cwd is supplied and none is configured: a bundled
// `.app` launches with cwd `/` (the drive root — a useless place to land), so we
// fall back to the user's home directory instead.
use crate::fs::{basename, home_or_root as fallback_cwd};

/// Distinguishes handles that reused the same session id, so a dying reader
/// thread only reaps the session it actually owns (not a fresh respawn).
static SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum PtyEvent {
    /// base64-encoded raw bytes from the pty
    Output(String),
    /// the child process exited
    Exit(i32),
}

/// One live pty per session id. Sessions persist until killed.
#[derive(Default)]
pub struct PtyState {
    sessions: Mutex<HashMap<String, PtyHandle>>,
}

/// The session map, taken in a way that SURVIVES a poisoned mutex.
///
/// `Mutex::lock` returns `Err` forever once any thread panicked while holding
/// the lock, so a plain `.unwrap()` here turns one bug into a dead window: the
/// next `pty_write` — a sync command, running INLINE on the IPC thread — would
/// panic, and with it goes every OTHER session's shell in that window, none of
/// which did anything wrong. Nothing here warrants that. The map holds owned
/// handles and every mutation is a single `insert`/`remove`, so a panic can
/// leave it stale but never torn; taking the guard anyway is strictly safer
/// than compounding the failure. The panic itself is not swallowed — it is
/// already in the crash log with its backtrace (see `diag.rs`).
fn sessions(state: &PtyState) -> MutexGuard<'_, HashMap<String, PtyHandle>> {
    state.sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct PtyHandle {
    master: Box<dyn MasterPty + Send>,
    /// Input is enqueued here and drained by a dedicated per-session writer
    /// thread. `pty_write` only sends (never blocks), so a child that isn't
    /// reading stdin can't stall the IPC/main thread, and FIFO channel order
    /// preserves keystroke order.
    input: Sender<Vec<u8>>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    /// The window label that owns this session, for window-close teardown.
    owner: String,
    /// The program this session's shell actually is, so we can quote paths the
    /// way IT parses them (see `quote_for_shell`).
    shell: String,
    token: u64,
}

/// Shell families that disagree about quoting (and, for PowerShell, about how it
/// is launched — see `shell::launch_args`).
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum ShellKind {
    Posix,
    Cmd,
    PowerShell,
}

/// Classify a shell by the basename of its program path.
pub(crate) fn shell_kind(program: &str) -> ShellKind {
    let base = basename(program).to_ascii_lowercase();
    let stem = base.strip_suffix(".exe").unwrap_or(&base);
    match stem {
        "cmd" | "command" => ShellKind::Cmd,
        "powershell" | "pwsh" => ShellKind::PowerShell,
        _ => ShellKind::Posix,
    }
}

impl ShellKind {
    /// What `pty_spawn` answers the webview with: the family of the shell that
    /// actually started, which on Windows is not always the one asked for (the
    /// default chain falls through to cmd).
    pub(crate) fn name(self) -> &'static str {
        match self {
            ShellKind::Posix => "posix",
            ShellKind::Cmd => "cmd",
            ShellKind::PowerShell => "powershell",
        }
    }
}

/// Quote a path so `program`'s shell reads it as exactly ONE argument.
///
/// This lives in Rust because only Rust knows which shell the session actually
/// spawned; the webview can only guess from a user-agent string, and "Windows"
/// is not one answer but two. cmd.exe takes POSIX single quotes literally, so
/// `cd 'C:\x'` fails outright. PowerShell accepts double quotes but *expands*
/// them, so `$`, a backtick, or `[]` in a filename would be interpolated —
/// single quotes are literal there, escaping `'` by doubling it. POSIX shells
/// are literal inside single quotes too, with the usual `'\''` dance. Pure, so
/// it is unit-tested.
fn quote_for_shell(program: &str, path: &str) -> String {
    match shell_kind(program) {
        // A Windows filename legally cannot contain `"`, so there is nothing to
        // escape — and cmd has no other usable literal quote.
        ShellKind::Cmd => format!("\"{}\"", path.replace('"', "")),
        ShellKind::PowerShell => format!("'{}'", path.replace('\'', "''")),
        ShellKind::Posix => format!("'{}'", path.replace('\'', "'\\''")),
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Does the inherited environment already select a UTF-8 character set? Follows
/// POSIX precedence — LC_ALL wins, then LC_CTYPE, then LANG — and the first *set*
/// (non-empty) one decides: a UTF-8 value means we're covered, a non-UTF-8 value
/// means the user deliberately chose a non-UTF-8 locale and we leave it be. Pure,
/// so it's unit-tested.
fn env_selects_utf8(lc_all: Option<&str>, lc_ctype: Option<&str>, lang: Option<&str>) -> bool {
    for v in [lc_all, lc_ctype, lang] {
        match v {
            Some(v) if !v.is_empty() => {
                let low = v.to_ascii_lowercase();
                return low.contains("utf-8") || low.contains("utf8");
            }
            _ => continue,
        }
    }
    false
}

/// Kill a removed session's child WITHOUT blocking the caller.
///
/// `portable_pty::Child::kill` is not the quick SIGKILL its name suggests. On
/// unix (portable-pty 0.8.1, `impl ChildKiller for std::process::Child`) it sends
/// SIGHUP and then gives the child a grace period before escalating: `try_wait`
/// five times with `thread::sleep(50ms)` between attempts. The first poll runs
/// microseconds after the signal, when the child has not begun dying, so the
/// ROUTINE cost is ~50 ms per live session and the ceiling is 200 ms. `wait()`
/// can then add an unbounded stall of its own if the child is in uninterruptible
/// sleep (a shell sitting in a stalled NFS/SMB/FUSE mount under its cwd) —
/// SIGKILL is recorded but not acted on until it leaves the kernel.
///
/// Every caller is on a thread that must not stall for that: `pty_kill` and
/// `pty_spawn` are sync commands running INLINE on the IPC/main thread (that is
/// deliberate — see the ordering note on each), and `kill_by_owner` runs on the
/// MAIN thread from the window `Destroyed` handler, where no `command(async)`
/// conversion could have reached it. Closing a window with a dozen panes
/// multiplied the grace period by twelve and froze the window for the sum.
///
/// So: deliver the signal synchronously, then hand the escalation and the reap to
/// a thread. `clone_killer` exists for exactly this — it returns a
/// `ProcessSignaller` whose `kill` is a bare `libc::kill(pid, SIGHUP)` with NO
/// grace loop — so the child is signalled before this function returns and window
/// close still cannot orphan a shell. The caller drops `master` and `input` as
/// soon as it returns, which closes the pty and ends the writer thread, so a
/// child that refuses to die holds up nothing but one detached thread.
///
/// Honest limit, true of every reap site in this file: portable-pty signals the
/// child PID only, never its process group, so the shell's own descendants are
/// not reaped by us — they get SIGHUP from the kernel when the master closes.
fn reap_detached(child: Box<dyn portable_pty::Child + Send + Sync>) {
    let mut killer = child.clone_killer();
    let _ = killer.kill();
    thread::spawn(move || {
        let mut child = child;
        let _ = child.kill();
        let _ = child.wait();
    });
}

/// Remove a session under lock, then kill it and reap it off-thread.
fn take_and_reap(state: &PtyState, id: &str) {
    let removed = sessions(state).remove(id);
    if let Some(h) = removed {
        reap_detached(h.child);
    }
}

/// Kill every session owned by a given window label (called on window close).
pub fn kill_by_owner(state: &PtyState, label: &str) {
    let removed: Vec<PtyHandle> = {
        let mut g = sessions(state);
        let ids: Vec<String> = g
            .iter()
            .filter(|(_, h)| h.owner == label)
            .map(|(k, _)| k.clone())
            .collect();
        ids.into_iter().filter_map(|id| g.remove(&id)).collect()
    };
    for h in removed {
        reap_detached(h.child);
    }
}

/// Why a shell would not start, without the command line. portable-pty's
/// message quotes the whole of it — for PowerShell that is the prompt hook, a
/// paragraph of script — and when every candidate fails the pane would print it
/// once per candidate. The reason is what follows.
fn spawn_failure(message: &str) -> &str {
    message
        .rsplit_once("` failed: ")
        .map_or(message, |(_, reason)| reason)
}

/// The command line and environment for one shell session in `dir`.
fn shell_command(program: &str, dir: &str) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(program);
    // Spawn a LOGIN shell, exactly like Terminal.app and iTerm2 do. A
    // Finder/Dock-launched .app starts from launchd's minimal environment; only a
    // login shell sources the profile files that repair PATH — /etc/zprofile's
    // path_helper and ~/.zprofile's `eval "$(brew shellenv)"`, which add
    // /opt/homebrew/bin (or /usr/local/bin on Intel). Without -l the shell is
    // interactive-but-not-login: it runs ~/.zshrc but NOT ~/.zprofile, so Homebrew
    // never enters PATH and CLIs that probe for tools (ffmpeg, sox, etc.) report
    // them "missing" even though they're installed. -l is understood by every
    // common unix login shell (zsh/bash/sh/fish); Windows shells don't take it.
    #[cfg(unix)]
    cmd.arg("-l");
    cmd.env("TERM", "xterm-256color");
    // Present as ourselves, not whatever terminal launched the app. The child
    // inherits our full environment (portable-pty copies std::env::vars_os),
    // so an inherited TERM_PROGRAM=Apple_Terminal makes /etc/zshrc source
    // Apple's shell-session integration *inside our pty* — the "Restored
    // session:" banner and per-tab history files fought over with the real
    // Terminal. Give the child a clean, honest identity instead.
    cmd.env("TERM_PROGRAM", "Beecork");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    cmd.env("COLORTERM", "truecolor");
    // On Windows, force Claude Code's *classic* renderer instead of its fullscreen
    // (alternate-screen) one. Claude Code's fullscreen renderer draws into the
    // alt-screen buffer — which has no scrollback — and scrolls itself via mouse
    // events, but on Windows/ConPTY that mouse-wheel path is broken: the wheel
    // scrolls nothing (same failure in Windows Terminal and VS Code — see
    // anthropics/claude-code#51393). The classic renderer keeps the conversation in
    // the terminal's normal scrollback, which we scroll correctly. This variable is
    // Claude-Code-specific and inert for every other program, so it doesn't
    // compromise our agent-agnostic stance; macOS/Linux are left alone, where
    // fullscreen rendering works fine.
    #[cfg(windows)]
    cmd.env("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN", "1");
    // Scrub the identity markers of whatever host terminal launched us, so tools
    // that feature-detect a terminal (iTerm2 integration, Windows Terminal, VS
    // Code) don't mistake our pty for that host and emit foreign escapes.
    for k in [
        "TERM_SESSION_ID",
        "LC_TERMINAL",
        "LC_TERMINAL_VERSION",
        "ITERM_SESSION_ID",
        "ITERM_PROFILE",
        "WT_SESSION",
        "WT_PROFILE_ID",
        "VSCODE_GIT_IPC_HANDLE",
        "VSCODE_GIT_ASKPASS_NODE",
    ] {
        cmd.env_remove(k);
    }
    // Only drop GIT_ASKPASS when it routes into VS Code — leave a deliberate one.
    if std::env::var("GIT_ASKPASS")
        .map(|v| {
            let v = v.to_lowercase();
            v.contains("vscode") || v.contains("code")
        })
        .unwrap_or(false)
    {
        cmd.env_remove("GIT_ASKPASS");
    }
    // Guarantee the shell a UTF-8 locale. A Finder/Dock-launched .app inherits NO
    // locale (unlike a terminal-launched dev build, which gets the user's LANG),
    // so the shell falls back to single-byte C mode and mangles every multibyte
    // character — Georgian, emoji, accents — rendering each as <XXXX> and
    // desyncing the line editor's cursor math on history recall. Every real
    // terminal sets this. We only fill a *fallback* when the inherited env doesn't
    // already select UTF-8, so a user's own locale choice is never overridden.
    #[cfg(unix)]
    if !env_selects_utf8(
        std::env::var("LC_ALL").ok().as_deref(),
        std::env::var("LC_CTYPE").ok().as_deref(),
        std::env::var("LANG").ok().as_deref(),
    ) {
        // en_US.UTF-8 always exists on macOS; C.UTF-8 is the portable default
        // elsewhere. Only LC_CTYPE is set — the one category that governs
        // multibyte handling — so we don't force message language on the user.
        let utf8 = if cfg!(target_os = "macos") { "en_US.UTF-8" } else { "C.UTF-8" };
        cmd.env("LC_CTYPE", utf8);
    }
    // PowerShell on Windows gets the prompt hook (folder tracking + the npm
    // execution-policy fix) — see `shell::POWERSHELL_HOOK`.
    cmd.args(crate::shell::launch_args(program));
    cmd.cwd(dir);
    cmd
}

#[tauri::command]
pub fn pty_spawn(
    state: tauri::State<PtyState>,
    app: AppHandle,
    window: tauri::Window,
    id: String,
    on_event: Channel<PtyEvent>,
    cwd: Option<String>,
    shell: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<&'static str, String> {
    let owner = window.label().to_string();
    // Replacing an existing session with this id is only legitimate when it's our
    // OWN window remounting (dev HMR, a pane restart) — then reap and re-open it.
    // A session with this id owned by a DIFFERENT window belongs to a window
    // that's actively using it: reaping it would SIGHUP its shell and kill
    // whatever's running (the ⌘N "lost Claude Code" bug). Refuse instead. The
    // frontend already keeps ids window-local, so this only ever guards a
    // regression, never normal use.
    match sessions(&state).get(&id).map(|h| h.owner.clone()) {
        Some(existing) if existing != owner => {
            return Err(format!(
                "session {id} is already open in another window ({existing})"
            ));
        }
        _ => {}
    }
    take_and_reap(&state, &id);

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(size(cols, rows))
        .map_err(|e| e.to_string())?;

    let dir = cwd.unwrap_or_else(fallback_cwd);
    // Start the first candidate shell that launches (see `shell::candidates`):
    // on Windows the default is PowerShell 7 → Windows PowerShell → cmd, so a
    // pwsh that is on PATH but broken degrades to a working shell instead of a
    // pane that fails on every keypress. An explicit choice is a single entry.
    let mut failures: Vec<String> = Vec::new();
    let mut started = None;
    // Read before the candidates are (see `shell::default_is_resolved`).
    let resolved_default = shell.is_none() && crate::shell::default_is_resolved();
    for program in crate::shell::candidates(shell.as_deref()) {
        match pair.slave.spawn_command(shell_command(&program, &dir)) {
            Ok(child) => {
                started = Some((program, child));
                break;
            }
            Err(e) => failures.push(format!("{program}: {}", spawn_failure(&e.to_string()))),
        }
    }
    drop(pair.slave);
    let Some((program, child)) = started else {
        return Err(failures.join("; "));
    };
    // Answered to the webview: the agent auto-start must not type into cmd
    // (see `startAgent` in TerminalPane), and only Rust knows which shell ran.
    let kind = shell_kind(&program).name();
    if !failures.is_empty() {
        // Worth a line in the local log — "why is my tab cmd?" — but off this
        // (IPC) thread, since it is file I/O.
        let note = format!("started {program} after: {}", failures.join("; "));
        thread::spawn(move || crate::diag::note("shell-fallback", &note));
    }
    if resolved_default {
        // So Settings names what really runs (see `shell::shell_info`).
        crate::shell::record_started_default(&program);
    }

    // From here the child is RUNNING but is not yet in the session map, so
    // nothing else will ever reap it: an early return that merely drops `child`
    // leaves a zombie holding a PID slot for the life of the app (`Drop` neither
    // kills nor waits). The realistic trigger is fd exhaustion — each live
    // session holds three dups of the master — and the pane retries on failure,
    // so the leak compounds precisely when the process is already short of
    // descriptors. Bind both fallible calls so the error path can clean up.
    let streams = pair
        .master
        .try_clone_reader()
        .and_then(|r| pair.master.take_writer().map(|w| (r, w)));
    let (mut reader, mut writer) = match streams {
        Ok(v) => v,
        Err(e) => {
            reap_detached(child);
            return Err(e.to_string());
        }
    };
    let token = SEQ.fetch_add(1, Ordering::Relaxed);

    // Writer thread: the only place that blocks on pty input. `pty_write` merely
    // enqueues, so a child that isn't draining stdin can never stall the caller.
    // Ends when the sender is dropped (session teardown).
    let (input, rx) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || {
        while let Ok(bytes) = rx.recv() {
            if writer.write_all(&bytes).is_err() {
                break;
            }
            let _ = writer.flush();
        }
    });

    // Insert the live handle BEFORE starting the reader thread, so that if the
    // child exits instantly the reader's token-guarded reap finds this entry
    // (otherwise it would miss and leave a zombie + stale map entry).
    sessions(&state).insert(
        id.clone(),
        PtyHandle {
            master: pair.master,
            input,
            child,
            owner,
            shell: program,
            token,
        },
    );

    // Reader thread: pump output, then on EOF reap the child + drop the session.
    let ch = on_event.clone();
    let app = app.clone();
    let thread_id = id;
    thread::spawn(move || {
        // 64 KiB per read batches whatever output is already available into one
        // message, so a flood (`yes`, a big `cat`, a chatty agent) becomes far
        // fewer IPC sends + base64 encodes. It adds no interactive latency: read()
        // still returns immediately with however few bytes are ready.
        let mut buf = [0u8; 65536];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let encoded = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    if ch.send(PtyEvent::Output(encoded)).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = ch.send(PtyEvent::Exit(-1));
        // Reap only if the map still holds THIS handle (not a respawn).
        if let Some(state) = app.try_state::<PtyState>() {
            let removed = {
                let mut g = sessions(&state);
                if g.get(&thread_id).map(|h| h.token) == Some(token) {
                    g.remove(&thread_id)
                } else {
                    None
                }
            };
            if let Some(h) = removed {
                // `Ok(0)` from the reader means every slave fd closed, NOT that
                // the child exited — portable-pty maps the master's EIO to EOF.
                // A child that `exec`ed into something detached
                // (`exec cmd </dev/null >/dev/null 2>&1`, `exec setsid cmd`) is
                // still alive here, and we have just removed the ONLY handle to
                // it, so `pty_kill` and `kill_by_owner` can no longer reach it.
                // Waiting on it inline would park this thread forever and, with
                // it, `h.master`, `h.input` and the writer thread blocked on
                // `rx.recv()` — the pane goes silently dead to keystrokes and
                // survives window close, with no SIGHUP at close either, because
                // the master is still held open. So kill it, like this file's two
                // other reap sites do, and reap off-thread so the fds and the
                // writer thread are released even if the child refuses to die. On
                // the normal path the child is already a zombie and this costs
                // nothing.
                reap_detached(h.child);
            }
        }
    });
    Ok(kind)
}

/// The session's input channel plus the shell it's running, taken under one lock.
/// `None` when there's no such session (a closed pane racing a late write).
fn session_input(state: &PtyState, id: &str) -> Option<(Sender<Vec<u8>>, String)> {
    let guard = sessions(state);
    guard.get(id).map(|h| (h.input.clone(), h.shell.clone()))
}

#[tauri::command]
pub fn pty_write(state: tauri::State<PtyState>, id: String, data: String) -> Result<(), String> {
    // Enqueue to the session's writer thread and return immediately — never block
    // the IPC/main thread on a pty whose child isn't draining stdin. The channel
    // is unbounded, so the send can't block; FIFO order preserves keystrokes.
    if let Some((tx, _)) = session_input(&state, &id) {
        let _ = tx.send(data.into_bytes());
    }
    Ok(())
}

/// `cd` a session into `dir`, quoted for the shell that session actually runs.
///
/// The exact line `pty_cd` types. Pure, so the shell-specific forms and the
/// submit byte are unit-tested rather than trusted.
///
/// Submitted with `\r`, not `\n`: that's the byte the Enter key sends, and the
/// only one Windows ConPTY (cmd.exe / PowerShell) accepts as "run this line". A
/// `\n` works on macOS/Linux but on Windows leaves the command typed-but-unrun.
///
/// `cd` is not the same command in every shell:
///   • PowerShell — `cd` is an alias for `Set-Location`, whose positional `-Path`
///     does WILDCARD matching, so a directory really named `work [old]` is read
///     as a character class and "does not exist". Quoting does not help: the
///     wildcard is interpreted at parameter binding, after the parser.
///     `-LiteralPath` turns it off.
///   • cmd.exe — `cd` will not change DRIVE without `/d`: from `C:\`,
///     `cd "D:\project"` silently sets D:'s current directory and leaves you on
///     C:. (cmd also expands `%VAR%` inside quotes with no usable escape at an
///     interactive prompt, so a directory whose NAME contains `%` cannot be
///     reached this way. Known, and not fixable from our side.)
fn cd_line(shell: &str, dir: &str) -> String {
    let quoted = quote_for_shell(shell, dir);
    match shell_kind(shell) {
        ShellKind::PowerShell => format!("Set-Location -LiteralPath {quoted}\r"),
        ShellKind::Cmd => format!("cd /d {quoted}\r"),
        ShellKind::Posix => format!("cd {quoted}\r"),
    }
}

/// The exact text `pty_insert_paths` types: quoted paths plus a trailing space,
/// and NO submit byte — dropping files onto a terminal types them, it doesn't run
/// them. Pure, so that distinction is pinned by a test.
fn insert_line(shell: &str, paths: &[String]) -> String {
    let quoted: Vec<String> = paths.iter().map(|p| quote_for_shell(shell, p)).collect();
    format!("{} ", quoted.join(" "))
}

/// `cd` a session into `dir`, quoted and phrased for the shell it actually runs.
#[tauri::command]
pub fn pty_cd(state: tauri::State<PtyState>, id: String, dir: String) -> Result<(), String> {
    if let Some((tx, shell)) = session_input(&state, &id) {
        let _ = tx.send(cd_line(&shell, &dir).into_bytes());
    }
    Ok(())
}

/// Type one or more shell-quoted paths at the session's prompt, with a trailing
/// space — what dropping files onto a native terminal does. Never submits.
#[tauri::command]
pub fn pty_insert_paths(
    state: tauri::State<PtyState>,
    id: String,
    paths: Vec<String>,
) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    if let Some((tx, shell)) = session_input(&state, &id) {
        let _ = tx.send(insert_line(&shell, &paths).into_bytes());
    }
    Ok(())
}

#[tauri::command]
pub fn pty_resize(
    state: tauri::State<PtyState>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let guard = sessions(&state);
    if let Some(h) = guard.get(&id) {
        h.master
            .resize(size(cols, rows))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Sync ON PURPOSE, like `pty_write`: after `reap_detached` this is enqueue-only
/// (one `remove` under lock, one signal, one thread spawn), and on the IPC thread
/// it is ordered with `pty_spawn` — in the order the two requests ARRIVE, which
/// is not always the order they were sent. A remount (HMR, ErrorBoundary "Try
/// again") kills an id and spawns it again at once, and a kill that arrived
/// second took the shell that spawn had just started; the pane therefore sends
/// that spawn only once this has answered (`killsInFlight` in TerminalPane).
/// See the threading rule in CLAUDE.md.
#[tauri::command]
pub fn pty_kill(state: tauri::State<PtyState>, id: String) -> Result<(), String> {
    take_and_reap(&state, &id);
    Ok(())
}

#[derive(Serialize)]
pub struct PtyStatus {
    /// the shell's working directory (so the file browser follows `cd`)
    cwd: Option<String>,
    /// the foreground command running at the prompt (e.g. "claude"), if any
    running: Option<String>,
    /// Whether `running` is an ANSWER or the absence of one. `running: None` has
    /// two very different causes: the shell owns the terminal again (genuinely
    /// idle at its prompt — `true`), or this tick could not read the foreground
    /// command at all (`false`). The UI reads a true idle as "your command
    /// finished — come look" and chimes for it, so a single unreadable tick
    /// reported as idle is a phantom completion for a session whose agent is
    /// still sitting right there. Always `false` on Windows, which has no
    /// foreground-group concept to read.
    running_known: bool,
    /// the running agent's conversation id, so a relaunch can resume *this* tab's
    /// own chat (`claude --resume <id>`) instead of whichever ran last. Only set
    /// for agents whose transcript we can locate (claude/codex); None otherwise.
    agent_session: Option<String>,
}

/// Live status for many sessions at once. ONE narrow process refresh serves the
/// whole batch, so the 2s poll costs a single cheap syscall burst rather than a
/// full process-table scan per session.
///
/// `with_agents` also resolves each running agent's conversation id. That costs a
/// transcript-directory scan per agent (and sometimes an `lsof`), and the id only
/// has to be current by the time the app is quit — so the UI asks for it on a
/// slow cadence instead of on every tick. Absent = don't.
///
/// `command(async)` matters here: a plain `#[tauri::command]` runs INLINE on the
/// IPC/main thread, and this one does a process-table refresh (plus, for a
/// running agent, a transcript-directory scan) every two seconds forever. On the
/// main thread that is a periodic UI hitch; off it, it costs nothing visible.
#[tauri::command(async)]
pub fn pty_status_all(
    state: tauri::State<'_, PtyState>,
    ids: Vec<String>,
    with_agents: Option<bool>,
) -> HashMap<String, PtyStatus> {
    let targets: Vec<(String, u32, Option<u32>)> = {
        let g = sessions(&state);
        ids.into_iter()
            .filter_map(|id| session_pids(g.get(&id)?).map(|(s, f)| (id, s, f)))
            .collect()
    };
    statuses_for(targets, with_agents.unwrap_or(false))
}

const RUNTIMES: &[&str] = &[
    "node", "deno", "bun", "python", "python3", "ruby", "perl", "sh", "bash", "zsh", "fish", "env",
];
/// Agent names we label prettily when detected. This is *cosmetic labeling only*:
/// the busy/idle dot is driven by webview output-activity (frontend), not this
/// process check, so it stays fully agent-agnostic. This `running` label feeds
/// only the session title (displayName) and the "come look" attention path;
/// unknown tools fall back to their own command name. See the decision brief.
const KNOWN_TOOLS: &[&str] = &["claude", "codex", "aider", "gemini", "ollama", "cursor"];

/// The shell pid and the tty's current foreground pid for a session. The
/// foreground pid comes straight from the terminal (`tcgetpgrp`): it equals the
/// shell when the shell owns the terminal (idle prompt), otherwise it's the
/// running command's process-group leader — no child-guessing.
fn session_pids(h: &PtyHandle) -> Option<(u32, Option<u32>)> {
    let shell = h.child.process_id()?;
    // The tty's foreground process group is a unix concept (`tcgetpgrp`);
    // portable-pty only exposes `process_group_leader` on unix. On Windows we
    // don't detect the foreground command yet — so the `running` label is absent
    // there (the busy dot is output-activity based and works cross-platform; cwd
    // tracking works too).
    #[cfg(unix)]
    let fg = h.master.process_group_leader().map(|p| p as u32);
    #[cfg(not(unix))]
    let fg = None;
    Some((shell, fg))
}

/// Resolve cwd + running-command for a batch of (id, shell_pid, fg_pid) targets
/// with a SINGLE narrow sysinfo refresh (only the pids we care about).
/// `with_agents` additionally pins each running agent's conversation id — the
/// only genuinely expensive part of this call, so callers opt in.
fn statuses_for(
    targets: Vec<(String, u32, Option<u32>)>,
    with_agents: bool,
) -> HashMap<String, PtyStatus> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut pids: Vec<Pid> = Vec::with_capacity(targets.len() * 2);
    for (_, shell, fg) in &targets {
        pids.push(Pid::from_u32(*shell));
        if let Some(f) = fg {
            pids.push(Pid::from_u32(*f));
        }
    }
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        false,
        ProcessRefreshKind::nothing()
            .with_cwd(UpdateKind::Always)
            .with_cmd(UpdateKind::Always),
    );
    // Phase 1: resolve cwd + running for every target, remembering the foreground
    // pid (only meaningful when a command actually runs) for the agent-id lookup.
    struct Row {
        id: String,
        cwd: Option<String>,
        running: Option<String>,
        running_known: bool,
        /// (pid, start time in unix seconds) — the start time lets the agent
        /// lookup reject a registry file left behind by an earlier owner of a
        /// recycled pid.
        fg_cmd: Option<(u32, u64)>,
    }
    let rows: Vec<Row> = targets
        .into_iter()
        .map(|(id, shell, fg)| {
            let cwd = sys
                .process(Pid::from_u32(shell))
                .and_then(|p| p.cwd())
                .map(|c| c.to_string_lossy().into_owned());
            // Three outcomes, and only two of them are answers — see
            // `running_known`. Reporting the third as "idle" is what makes the UI
            // announce a completion that never happened.
            let (running, running_known, fg_cmd) = match fg {
                // The shell owns the terminal: positively at its prompt.
                Some(f) if f == shell => (None, true, None),
                // A command owns it. Its group leader is normally readable; when
                // it isn't, the command is mid-exit or the pid went stale between
                // tcgetpgrp and this refresh — either way we don't know yet, and
                // the next tick (2s) answers properly.
                Some(f) => match sys
                    .process(Pid::from_u32(f))
                    .and_then(|p| command_label(p).map(|label| (label, p.start_time())))
                {
                    Some((label, started)) => (Some(label), true, Some((f, started))),
                    None => (None, false, None),
                },
                // No foreground group to read (tcgetpgrp failed; always on
                // Windows). Absence of a reading, not a reading of absence.
                None => (None, false, None),
            };
            Row { id, cwd, running, running_known, fg_cmd }
        })
        .collect();

    // Everything above is one cheap syscall burst. Everything below reads the
    // filesystem, so skip it entirely unless the caller asked for agent ids.
    if !with_agents {
        return rows
            .into_iter()
            .map(|r| {
                (
                    r.id,
                    PtyStatus {
                        cwd: r.cwd,
                        running: r.running,
                        running_known: r.running_known,
                        agent_session: None,
                    },
                )
            })
            .collect();
    }

    // Phase 2: which cwds hold *two or more* Claude tabs? Claude's own pid
    // registry answers exactly and runs first (see `resolve_agent_session`); only
    // when it misses AND tabs share a folder can the newest-transcript-in-folder
    // guess pick the wrong chat, so only there do we pay for the slow lsof
    // disambiguation. (Owned keys so phase 3 can consume `rows`.)
    let mut claude_cwd_counts: HashMap<String, usize> = HashMap::new();
    for r in &rows {
        if r.running.as_deref() == Some("claude") {
            if let Some(c) = r.cwd.clone() {
                *claude_cwd_counts.entry(c).or_default() += 1;
            }
        }
    }

    // Phase 3: build statuses, pinning each running agent's conversation id.
    rows.into_iter()
        .map(|r| {
            let agent_session = match r.running.as_deref() {
                Some(agent @ ("claude" | "codex")) => {
                    let collides = agent == "claude"
                        && r.cwd
                            .as_deref()
                            .and_then(|c| claude_cwd_counts.get(c))
                            .is_some_and(|&n| n > 1);
                    crate::agents::resolve_agent_session(agent, r.cwd.as_deref(), r.fg_cmd, collides)
                }
                _ => None,
            };
            (
                r.id,
                PtyStatus {
                    cwd: r.cwd,
                    running: r.running,
                    running_known: r.running_known,
                    agent_session,
                },
            )
        })
        .collect()
}


/// Pretty label for a foreground process (reads its argv/name, then classifies).
fn command_label(p: &sysinfo::Process) -> Option<String> {
    let argv: Vec<String> = p.cmd().iter().map(|c| c.to_string_lossy().into_owned()).collect();
    let name = p.name().to_string_lossy().into_owned();
    classify_command(&name, &argv)
}

fn script_stem(s: &str) -> &str {
    s.trim_end_matches(".js")
        .trim_end_matches(".mjs")
        .trim_end_matches(".cjs")
        .trim_end_matches(".ts")
        .trim_end_matches(".py")
        .trim_end_matches(".rb")
}

/// Label a foreground command from its process name + argv. Pure, so it's unit-
/// tested. Recognizes a known tool by the *basename of argv[0]* (exact, never a
/// substring over the whole line), and a runtime-wrapped tool (`node …/claude`)
/// by the stem of the first non-flag argument; falls back to the command's own
/// basename. `None` only when there's nothing to name.
fn classify_command(name: &str, argv: &[String]) -> Option<String> {
    let arg0_base = argv.first().map(|a| basename(a));
    // Direct invocation: `claude`, `codex`, …
    if let Some(b) = arg0_base {
        if KNOWN_TOOLS.contains(&b) {
            return Some(b.to_string());
        }
    }
    let cmd_name = arg0_base.unwrap_or(name);
    // Runtime wrapper (`node script.js`, `python manage.py`): name it by the
    // script it runs, not the runtime.
    if RUNTIMES.contains(&cmd_name) {
        if let Some(arg) = argv.iter().skip(1).find(|a| !a.starts_with('-')) {
            let stem = script_stem(basename(arg));
            if !stem.is_empty() {
                return Some(stem.to_string());
            }
        }
    }
    // Fallback: the command's own basename.
    if cmd_name.is_empty() {
        None
    } else {
        Some(cmd_name.to_string())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn resolves_own_status() {
        // Verifies the narrow process query works (cwd of our own process).
        let id = "self".to_string();
        let map = super::statuses_for(vec![(id.clone(), std::process::id(), None)], false);
        assert!(map.get(&id).unwrap().cwd.as_deref().is_some_and(|c| !c.is_empty()));
    }

    // The cheap path must still answer cwd/running — only the filesystem-walking
    // agent-id lookup is skipped when the caller doesn't ask for it.
    #[test]
    fn skipping_agents_still_reports_cwd() {
        let id = "self".to_string();
        let cheap = super::statuses_for(vec![(id.clone(), std::process::id(), None)], false);
        assert!(cheap.get(&id).unwrap().agent_session.is_none());
        assert!(cheap.get(&id).unwrap().cwd.is_some());
    }

    // The UI reads a genuine idle prompt as "your command finished — come look"
    // and chimes for it. So "nothing is running" and "I could not tell what is
    // running" must never arrive as the same answer: one unreadable tick reported
    // as idle is a phantom completion for a session whose agent is still there.
    #[test]
    fn an_unreadable_foreground_command_is_not_reported_as_an_idle_prompt() {
        let me = std::process::id();

        // fg == shell: the shell owns the terminal. A real answer — idle.
        let idle = super::statuses_for(vec![("s".into(), me, Some(me))], false);
        let idle = idle.get("s").unwrap();
        assert!(idle.running.is_none());
        assert!(idle.running_known, "an idle prompt is a reading, not a gap");

        // fg is a command we CAN read: a real answer — running.
        //
        // `spawn` returns between fork and exec: for a moment the child still
        // carries THIS process's name (the test thread's, cut to the kernel's 15
        // chars: "pty::tests::an_"), and one CI run read exactly that. Poll until
        // the exec has landed — it is a real reading either way, so the test is
        // about the label, not the timing.
        let child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let run = loop {
            let m = super::statuses_for(vec![("s".into(), me, Some(child.id()))], false);
            let landed = m.get("s").unwrap().running.as_deref() == Some("sleep");
            if landed || std::time::Instant::now() > deadline {
                break m;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        let run = run.get("s").unwrap();
        assert_eq!(run.running.as_deref(), Some("sleep"));
        assert!(run.running_known);

        // fg points at a pid we cannot read (it is gone). Not an idle prompt —
        // no reading at all, so the UI must hold what it had.
        let mut child = child;
        child.kill().unwrap();
        child.wait().unwrap();
        let gap = super::statuses_for(vec![("s".into(), me, Some(child.id()))], false);
        let gap = gap.get("s").unwrap();
        assert!(gap.running.is_none());
        assert!(!gap.running_known, "an unreadable foreground pid must not read as idle");

        // No foreground group at all (tcgetpgrp gave nothing; always so on
        // Windows) — also a gap, not an idle prompt.
        let none = super::statuses_for(vec![("s".into(), me, None)], false);
        assert!(!none.get("s").unwrap().running_known);
    }

    fn argv(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn utf8_locale_detection() {
        use super::env_selects_utf8 as u;
        // Nothing set (Finder-launched app) → needs a fallback.
        assert!(!u(None, None, None));
        // A UTF-8 value in any category is enough.
        assert!(u(None, None, Some("en_US.UTF-8")));
        assert!(u(None, Some("UTF-8"), None));
        assert!(u(Some("ka_GE.utf8"), None, None));
        // Precedence: the first *set* category decides. LC_ALL=C wins over a
        // UTF-8 LANG, so we must NOT claim UTF-8 (LC_ALL would override it anyway).
        assert!(!u(Some("C"), None, Some("en_US.UTF-8")));
        // LC_CTYPE=C beats a UTF-8 LANG for character handling.
        assert!(!u(None, Some("C"), Some("en_US.UTF-8")));
        // Empty strings are treated as unset and skipped.
        assert!(u(Some(""), Some(""), Some("en_US.UTF-8")));
        assert!(!u(Some(""), None, Some("POSIX")));
    }

    // Empirically confirm the running-command / foreground-group signal (which
    // feeds the session label + the "come look" attention path, not the dot): an
    // interactive shell's foreground process group (tcgetpgrp, via
    // process_group_leader) equals the shell at the prompt and DIFFERS while a
    // foreground command runs.
    #[cfg(unix)]
    #[test]
    fn foreground_group_tracks_the_running_command() {
        use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
        use std::io::{Read, Write};
        use std::time::Duration;

        let pair = native_pty_system()
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.arg("-i");
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let shell_pid = child.process_id().unwrap() as i32;

        // Drain output so the pty never blocks the shell.
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while reader.read(&mut buf).map(|n| n > 0).unwrap_or(false) {}
        });
        let mut writer = pair.master.take_writer().unwrap();

        // `&dyn`, not `&Box<dyn>` — the extra indirection buys nothing and clippy
        // rejects it (`borrowed_box`). Callers pass `&*pair.master`.
        let fg = |m: &(dyn MasterPty + Send)| m.process_group_leader();
        std::thread::sleep(Duration::from_millis(400));
        let idle = fg(&*pair.master);
        writer.write_all(b"sleep 3\n").unwrap();
        writer.flush().unwrap();
        std::thread::sleep(Duration::from_millis(600));
        let busy = fg(&*pair.master);
        let _ = child.kill();

        assert_eq!(idle, Some(shell_pid), "at the prompt the fg group is the shell");
        assert!(
            busy.is_some() && busy != Some(shell_pid),
            "while `sleep` runs the fg group should differ from the shell (idle={idle:?}, busy={busy:?})"
        );
    }

    // End-to-end proof of `shell::POWERSHELL_HOOK`, through a real ConPTY with
    // the exact command line `pty_spawn` builds, for every PowerShell installed
    // (5.1 always; 7 when present). Two promises:
    //  1. after a `cd`, the folder the status poll reads (`statuses_for` — the
    //     OS-level process cwd) follows it, because a bare PowerShell's never
    //     does. The target has a space, `[ ]`, `$` and Georgian in it.
    //  2. on a machine with no execution policy set anywhere, the session can
    //     run local scripts (npm's `.ps1` shims); with any explicit policy, the
    //     session leaves it alone.
    // Windows-only: CI's Windows job only type-checks it, so run it locally.
    #[cfg(windows)]
    #[test]
    fn powershell_sessions_follow_cd_and_can_run_local_scripts() {
        use portable_pty::{native_pty_system, PtySize};
        use std::io::{Read, Write};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        let shells: Vec<String> = crate::shell::resolved_default_candidates()
            .iter()
            .filter(|p| super::shell_kind(p) == super::ShellKind::PowerShell)
            .cloned()
            .collect();
        assert!(!shells.is_empty(), "Windows PowerShell ships with Windows");

        for program in shells {
            let tag = format!("{}-{}", std::process::id(), super::basename(&program));
            let start = std::env::temp_dir().join(format!("beecork-ps-start-{tag}"));
            let target = std::env::temp_dir()
                .join(format!("beecork ps [x] $y \u{10E5}\u{10D0}\u{10E0}\u{10D7}-{tag}"));
            std::fs::create_dir_all(&start).unwrap();
            std::fs::create_dir_all(&target).unwrap();
            let target_s = target.to_string_lossy().into_owned();

            let pair = native_pty_system()
                .openpty(PtySize { rows: 30, cols: 200, pixel_width: 0, pixel_height: 0 })
                .unwrap();
            let mut cmd = super::shell_command(&program, &start.to_string_lossy());
            // A Process-scope policy inherited from whatever runs the tests
            // (`powershell -ExecutionPolicy Bypass`) would mask the default case.
            cmd.env_remove("PSExecutionPolicyPreference");
            let mut child = pair.slave.spawn_command(cmd).unwrap();
            drop(pair.slave);
            let pid = child.process_id().unwrap();

            let out = Arc::new(Mutex::new(String::new()));
            let mut reader = pair.master.try_clone_reader().unwrap();
            let sink = Arc::clone(&out);
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    sink.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            });
            let mut writer = pair.master.take_writer().unwrap();
            let mut send = |line: &str| {
                writer.write_all(line.as_bytes()).unwrap();
                writer.flush().unwrap();
            };
            // Wait for `needle` in the output. Markers are built by concatenation
            // so the typed echo never matches — only the evaluated result does.
            let wait_for = |needle: &str| {
                let deadline = Instant::now() + Duration::from_secs(45);
                while Instant::now() < deadline {
                    if out.lock().unwrap().contains(needle) {
                        return true;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                false
            };

            send("'BCK' + '-READY'\r");
            assert!(wait_for("BCK-READY"), "{program} never became ready");

            // 1. Folder tracking, via the exact line `pty_cd` sends.
            send(&super::cd_line(&program, &target_s));
            let deadline = Instant::now() + Duration::from_secs(20);
            let mut seen = None;
            while Instant::now() < deadline {
                let m = super::statuses_for(vec![("s".into(), pid, None)], false);
                seen = m.get("s").and_then(|s| s.cwd.clone());
                if seen.as_deref().map(|c| c.trim_end_matches('\\')) == Some(target_s.as_str()) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            assert_eq!(
                seen.as_deref().map(|c| c.trim_end_matches('\\')),
                Some(target_s.as_str()),
                "{program}: the polled cwd must follow Set-Location"
            );

            // 2. Execution policy. Report: how many non-Process scopes set a
            // policy, and the Process scope's value.
            send(
                "$s = Get-ExecutionPolicy -List; 'BCK' + '-POL=' + \
                 @($s | Where-Object { $_.Scope -ne 'Process' -and $_.ExecutionPolicy -ne 'Undefined' }).Count + \
                 '=' + ($s | Where-Object { $_.Scope -eq 'Process' }).ExecutionPolicy + '=END'\r",
            );
            // Wait for the EVALUATED report. Its end marker alone proves nothing:
            // it is in the typed echo, and PSReadLine also shows it in grey as a
            // prediction once an earlier run has put this line in the history —
            // which made this read a race that a second ConPTY test loses.
            let deadline = Instant::now() + Duration::from_secs(45);
            let (text, report) = loop {
                let text = out.lock().unwrap().clone();
                let found = text
                    .match_indices("BCK-POL=")
                    .map(|(i, _)| &text[i + "BCK-POL=".len()..])
                    .find(|rest| {
                        rest.starts_with(|c: char| c.is_ascii_digit()) && rest.contains("=END")
                    })
                    .and_then(|rest| rest.split("=END").next())
                    .map(str::to_string);
                if let Some(report) = found {
                    break (text, report);
                }
                assert!(Instant::now() < deadline, "{program}: no policy report:\n{text}");
                std::thread::sleep(Duration::from_millis(100));
            };
            let (set_scopes, process) = report.split_once('=').unwrap();
            if set_scopes == "0" {
                assert_eq!(process, "RemoteSigned", "{program}: untouched default must be relaxed");
            } else {
                assert_eq!(process, "Undefined", "{program}: an explicit policy must be left alone");
            }

            // Nothing the hook did may surface as an error record.
            assert!(
                !text.contains("CategoryInfo"),
                "{program}: the hook printed an error:\n{text}"
            );

            let _ = child.kill();
            let _ = child.wait();
            // The process held `target` as its cwd; give Windows a moment to let go.
            for _ in 0..20 {
                if std::fs::remove_dir_all(&target).is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = std::fs::remove_dir_all(&start);
        }
    }

    // End-to-end proof of the hook's third promise (`shell::POWERSHELL_HOOK`),
    // through a real ConPTY, for every PowerShell installed. The session starts
    // 40 columns wide in a folder whose prompt is longer than that, so the
    // prompt is drawn FOLDED; then the terminal becomes 200 columns wide, as
    // when a small window is maximised. A command typed after that must sit at
    // the end of the whole prompt. Without the hook's handler PSReadLine writes
    // it at the column it remembered from the folded prompt, over the path — the
    // row then reads `PS C:\Users\me\AppData\Lo'BCK' + '-ONE'…` (checked against
    // a session started without the hook, PSReadLine 2.4.5 and 2.0.0).
    // Twice per shell: a prompt ending mid-row, and one ending FLUSH with the
    // right edge of the 40-column terminal, where the console holds the cursor
    // on the prompt's last cell instead of after it. The folder name is padded
    // to make each length on purpose — the flush one first turned up by chance,
    // whenever the test's process id had four digits.
    // The row is read back from the console's own screen buffer, not from the
    // escape stream, so the test does not depend on how ConPTY encodes it.
    // Windows-only: CI's Windows job only type-checks it, so run it locally.
    #[cfg(windows)]
    #[test]
    fn a_folded_powershell_prompt_survives_being_widened() {
        use portable_pty::{native_pty_system, PtySize};
        use std::io::{Read, Write};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        let shells: Vec<String> = crate::shell::resolved_default_candidates()
            .iter()
            .filter(|p| super::shell_kind(p) == super::ShellKind::PowerShell)
            .cloned()
            .collect();
        assert!(!shells.is_empty(), "Windows PowerShell ships with Windows");

        // `rest`: how many cells of the prompt's last row are used at 40 columns.
        for (program, rest) in shells.iter().flat_map(|p| [(p, 20usize), (p, 0)]) {
            let base = format!(
                "beecork-ps-fold-{}-{}-",
                std::process::id(),
                super::basename(program)
            );
            // The prompt is `PS ` + the folder + `> `.
            let cells = std::env::temp_dir().join(&base).to_string_lossy().chars().count() + 5;
            let name = format!("{base}{}", "x".repeat((rest + 40 - cells % 40) % 40));
            let start = std::env::temp_dir().join(&name);
            std::fs::create_dir_all(&start).unwrap();
            let size = |cols| PtySize { rows: 30, cols, pixel_width: 0, pixel_height: 0 };

            let pair = native_pty_system().openpty(size(40)).unwrap();
            let mut cmd = super::shell_command(program, &start.to_string_lossy());
            cmd.env_remove("PSExecutionPolicyPreference");
            let mut child = pair.slave.spawn_command(cmd).unwrap();
            drop(pair.slave);

            let out = Arc::new(Mutex::new(String::new()));
            let mut reader = pair.master.try_clone_reader().unwrap();
            let sink = Arc::clone(&out);
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    sink.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            });
            let mut writer = pair.master.take_writer().unwrap();
            let mut send = |line: &str| {
                writer.write_all(line.as_bytes()).unwrap();
                writer.flush().unwrap();
            };
            // Markers are built by concatenation so the typed echo never matches.
            let wait_for = |needle: &str| {
                let deadline = Instant::now() + Duration::from_secs(45);
                while Instant::now() < deadline {
                    if out.lock().unwrap().contains(needle) {
                        return true;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                false
            };

            // The prompt that follows this command is drawn at 40 columns: folded.
            // (And keep the rest of this session out of the user's history file.)
            // Under strict mode, as a profile may set it: the repair must still
            // work there, where reading a variable that was never set throws.
            send(
                "try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch { }; \
                 Set-StrictMode -Version Latest; 'BCK' + '-READY'\r",
            );
            assert!(wait_for("BCK-READY"), "{program} never became ready");
            std::thread::sleep(Duration::from_millis(1000));

            pair.master.resize(size(200)).unwrap();
            // Several of PSReadLine's 300 ms idle ticks.
            std::thread::sleep(Duration::from_millis(2000));

            send("'BCK' + '-ONE'\r");
            assert!(wait_for("BCK-ONE"), "{program}: the command after the resize never ran");

            // The row that command was typed on, as the console holds it; and
            // whether the handler shows up among the session's jobs/subscribers.
            send(
                "$r = $Host.UI.RawUI; $w = $r.BufferSize.Width; 'BCK' + '-ROW=' + \
                 ((0..$r.CursorPosition.Y | ForEach-Object { -join ($r.GetBufferContents(\
                 (New-Object System.Management.Automation.Host.Rectangle 0, $_, ($w - 1), $_)) | \
                 ForEach-Object { $_.Character }) } | Where-Object { $_ -like '*-ONE''*' } | \
                 Select-Object -First 1) -replace '\\s+$', '') + '=SEEN=' + \
                 @(Get-Job).Count + '/' + @(Get-EventSubscriber).Count + '=END'\r",
            );
            // Wait for the EVALUATED report. Its end marker alone proves nothing:
            // it is in the typed echo, and PSReadLine also shows it in grey as a
            // prediction once an earlier run has put this line in the history.
            let deadline = Instant::now() + Duration::from_secs(45);
            let (text, report) = loop {
                let text = out.lock().unwrap().clone();
                let found = text
                    .match_indices("BCK-ROW=")
                    .map(|(i, _)| &text[i + "BCK-ROW=".len()..])
                    .find(|rest| rest.starts_with("PS ") && rest.contains("=END"))
                    .and_then(|rest| rest.split("=END").next())
                    .map(str::to_string);
                if let Some(report) = found {
                    break (text, report);
                }
                assert!(Instant::now() < deadline, "{program}: no report:\n{text}");
                std::thread::sleep(Duration::from_millis(100));
            };
            let (row, seen) = report.split_once("=SEEN=").unwrap();
            assert!(
                row.ends_with(&format!("{name}> 'BCK' + '-ONE'")),
                "{program}, prompt ending at cell {rest} of 40: typed text must follow \
                 the WHOLE prompt, got: {row}"
            );
            assert_eq!(seen, "0/0", "{program}: the handler must stay out of Get-Job");
            assert!(
                !text.contains("CategoryInfo"),
                "{program}: the hook printed an error:\n{text}"
            );

            let _ = child.kill();
            let _ = child.wait();
            for _ in 0..20 {
                if std::fs::remove_dir_all(&start).is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }

    // The hook's resize repair replays the prompt's RETURNED text from the
    // start of a row (`shell::POWERSHELL_HOOK`, part 3). A prompt that draws
    // part of itself with `Write-Host` returns only the rest, which starts
    // wherever `Write-Host` left the cursor — so it must be left to PSReadLine.
    // It used to be left alone only by luck: the cursor check rarely matches
    // such a prompt. This is a prompt it DOES match. `Write-Host` draws 199
    // cells and the prompt returns 40, so the returned text starts on the LAST
    // cell of a 200-column row; 40 is a whole row at the old width, which makes
    // the check read the cursor as "flush with the old edge". Replayed from the
    // row's start, the text was drawn one cell to the right of where it was and
    // the command typed after it landed one cell late. Windows-only: CI's
    // Windows job only type-checks it, so run it locally.
    #[cfg(windows)]
    #[test]
    fn a_prompt_drawn_with_write_host_is_left_to_psreadline() {
        use portable_pty::{native_pty_system, PtySize};
        use std::io::{Read, Write};
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};

        let shells: Vec<String> = crate::shell::resolved_default_candidates()
            .iter()
            .filter(|p| super::shell_kind(p) == super::ShellKind::PowerShell)
            .cloned()
            .collect();
        assert!(!shells.is_empty(), "Windows PowerShell ships with Windows");

        for program in &shells {
            let size = |cols| PtySize { rows: 30, cols, pixel_width: 0, pixel_height: 0 };
            let pair = native_pty_system().openpty(size(40)).unwrap();
            let mut cmd = super::shell_command(program, &std::env::temp_dir().to_string_lossy());
            cmd.env_remove("PSExecutionPolicyPreference");
            let mut child = pair.slave.spawn_command(cmd).unwrap();
            drop(pair.slave);

            let out = Arc::new(Mutex::new(String::new()));
            let mut reader = pair.master.try_clone_reader().unwrap();
            let sink = Arc::clone(&out);
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    sink.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            });
            let mut writer = pair.master.take_writer().unwrap();
            let mut send = |line: &str| {
                writer.write_all(line.as_bytes()).unwrap();
                writer.flush().unwrap();
            };
            let wait_for = |needle: &str| {
                let deadline = Instant::now() + Duration::from_secs(45);
                while Instant::now() < deadline {
                    if out.lock().unwrap().contains(needle) {
                        return true;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                false
            };

            // The user's prompt, as the hook calls it: `Write-Host` draws 199
            // cells, then 40 are returned (`r` x38 and `> `). The prompt that
            // follows this command is drawn with it, at 40 columns.
            send(
                "try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch { }; \
                 $global:__BeecorkPrompt = { Write-Host ('w' * 199) -NoNewline; ('r' * 38) + '> ' }; \
                 'BCK' + '-READY'\r",
            );
            assert!(wait_for("BCK-READY"), "{program} never became ready");
            std::thread::sleep(Duration::from_millis(1000));

            pair.master.resize(size(200)).unwrap();
            std::thread::sleep(Duration::from_millis(2000));

            send("'BCK' + '-ONE'\r");
            assert!(wait_for("BCK-ONE"), "{program}: the command after the resize never ran");

            // The row the command was typed on, from the console's own buffer.
            send(
                "$r = $Host.UI.RawUI; $w = $r.BufferSize.Width; 'BCK' + '-ROW=' + \
                 ((0..$r.CursorPosition.Y | ForEach-Object { -join ($r.GetBufferContents(\
                 (New-Object System.Management.Automation.Host.Rectangle 0, $_, ($w - 1), $_)) | \
                 ForEach-Object { $_.Character }) } | Where-Object { $_ -like '*-ONE''*' } | \
                 Select-Object -First 1) -replace '\\s+$', '') + '=END'\r",
            );
            let deadline = Instant::now() + Duration::from_secs(45);
            let (text, row) = loop {
                let text = out.lock().unwrap().clone();
                let found = text
                    .match_indices("BCK-ROW=")
                    .map(|(i, _)| &text[i + "BCK-ROW=".len()..])
                    .find(|rest| rest.starts_with('r') && rest.contains("=END"))
                    .and_then(|rest| rest.split("=END").next())
                    .map(str::to_string);
                if let Some(row) = found {
                    break (text, row);
                }
                assert!(Instant::now() < deadline, "{program}: no report:\n{text}");
                std::thread::sleep(Duration::from_millis(100));
            };
            // The returned text's first cell ends the row above; this row holds
            // the other 39, then what was typed.
            assert_eq!(
                row,
                format!("{}> 'BCK' + '-ONE'", "r".repeat(37)),
                "{program}: the prompt must stay where Write-Host and PSReadLine drew it"
            );
            assert!(
                !text.contains("CategoryInfo"),
                "{program}: the hook printed an error:\n{text}"
            );

            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn a_spawn_failure_is_reported_without_the_command_line() {
        let long = "CreateProcessW `\"C:\\\\x\\\\pwsh.exe\" \"-NoExit\" \"-Command\" \"if (...) { ... }\"` in cwd `Some(\"C:\\\\Users\")` failed: The system cannot find the file specified. (os error 2)";
        assert_eq!(
            super::spawn_failure(long),
            "The system cannot find the file specified. (os error 2)"
        );
        // Anything in another shape is passed through whole.
        assert_eq!(super::spawn_failure("No such file or directory"), "No such file or directory");
    }

    #[test]
    fn classify_direct_tool() {
        assert_eq!(super::classify_command("claude", &argv(&["claude"])), Some("claude".into()));
        assert_eq!(
            super::classify_command("claude", &argv(&["/opt/homebrew/bin/claude"])),
            Some("claude".into())
        );
    }

    #[test]
    fn classify_runtime_wrapped_tool() {
        assert_eq!(
            super::classify_command("node", &argv(&["node", "/opt/bin/claude"])),
            Some("claude".into())
        );
    }

    #[test]
    fn classify_plain_runtime_script() {
        assert_eq!(
            super::classify_command("python3", &argv(&["python3", "manage.py", "runserver"])),
            Some("manage".into())
        );
    }

    #[test]
    fn classify_path_containing_tool_name_is_not_a_false_match() {
        // A file argument merely *containing* a tool name must not label the session.
        assert_eq!(
            super::classify_command("vim", &argv(&["vim", "/Users/me/notes/claude-tips.md"])),
            Some("vim".into())
        );
    }

    #[test]
    fn classify_unknown_command() {
        assert_eq!(super::classify_command("htop", &argv(&["htop"])), Some("htop".into()));
    }

    #[test]
    fn shell_kind_reads_the_program_basename() {
        use super::{shell_kind, ShellKind};
        assert_eq!(shell_kind("/bin/zsh"), ShellKind::Posix);
        assert_eq!(shell_kind("/usr/local/bin/fish"), ShellKind::Posix);
        assert_eq!(shell_kind("C:\\Windows\\System32\\cmd.exe"), ShellKind::Cmd);
        assert_eq!(shell_kind("CMD.EXE"), ShellKind::Cmd);
        assert_eq!(shell_kind("powershell.exe"), ShellKind::PowerShell);
        assert_eq!(shell_kind("/opt/microsoft/powershell/7/pwsh"), ShellKind::PowerShell);
        // Unknown shells get the POSIX treatment — the safe default off Windows.
        assert_eq!(shell_kind("/bin/nu"), ShellKind::Posix);
    }

    #[test]
    fn cd_line_submits_with_a_carriage_return_in_every_shell() {
        use super::cd_line;
        assert_eq!(cd_line("/bin/zsh", "/Users/me/my proj"), "cd '/Users/me/my proj'\r");
        // PowerShell needs -LiteralPath, or `[ ]` in a real directory name is
        // read as a wildcard character class and the cd fails.
        assert_eq!(
            cd_line("powershell.exe", "C:\\work [old]"),
            "Set-Location -LiteralPath 'C:\\work [old]'\r"
        );
        // cmd needs /d, or changing drive silently does nothing at all.
        assert_eq!(cd_line("cmd.exe", "D:\\project"), "cd /d \"D:\\project\"\r");
        // The law: `\r`, never `\n` — `\n` leaves the line typed-but-unrun on ConPTY.
        for shell in ["/bin/zsh", "cmd.exe", "pwsh"] {
            let line = cd_line(shell, "/tmp/x");
            assert!(line.ends_with('\r'), "{shell}: must submit with \\r");
            assert!(!line.contains('\n'), "{shell}: \\n does not submit on Windows");
        }
    }

    #[test]
    fn insert_line_types_paths_but_never_submits() {
        use super::insert_line;
        let line = insert_line("/bin/zsh", &["/a b".into(), "/c'd".into()]);
        assert_eq!(line, r"'/a b' '/c'\''d' ");
        assert!(
            !line.contains('\r') && !line.contains('\n'),
            "dropping files onto a terminal types them — it must never run them"
        );
        assert!(line.ends_with(' '), "trailing space separates them from what is typed next");
    }

    #[test]
    fn quoting_matches_each_shell() {
        use super::quote_for_shell as q;
        // POSIX: literal single quotes, with the classic '\'' escape.
        assert_eq!(q("/bin/zsh", "/Users/me/my proj"), "'/Users/me/my proj'");
        assert_eq!(q("/bin/zsh", "/tmp/it's"), r"'/tmp/it'\''s'");
        // A POSIX single-quoted string expands nothing — the whole point.
        assert_eq!(q("/bin/bash", "/tmp/$HOME`x`"), "'/tmp/$HOME`x`'");
        // cmd.exe: double quotes. POSIX single quotes would be taken LITERALLY
        // here, which is why the old one-size-fits-all quoting broke `cd`.
        assert_eq!(q("cmd.exe", "C:\\Users\\me\\my proj"), "\"C:\\Users\\me\\my proj\"");
        // PowerShell: single quotes (literal), doubling any embedded quote — a
        // double-quoted string there would interpolate $ and backticks.
        assert_eq!(q("powershell.exe", "C:\\a\\$env b"), "'C:\\a\\$env b'");
        assert_eq!(q("pwsh", "C:\\it's"), "'C:\\it''s'");
    }

}
