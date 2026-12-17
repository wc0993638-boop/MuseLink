//! 本机 CLI Agent（Claude Code / Codex）检测与受控子进程托管引擎。
//! - 跨平台检测 PATH 与常见用户目录中的 `claude` / `codex` 可执行文件（带缓存，避免频繁磁盘探针）。
//! - 通过 stdin 传递精简提货单，避免 Windows `cmd.exe` 多行转义问题与命令行参数泄露。
//! - Windows 使用 `ChildJob`（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `CREATE_NO_WINDOW`），
//!   Unix 使用独立进程组（`setsid` / `killpg`），保证取消、换人、暂停或更新前挂起时干净回收整棵子进程树。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;

use super::audit::now_iso;

const DETECT_CACHE_TTL: Duration = Duration::from_secs(30);
const MAX_OUTPUT_TAIL_BYTES: usize = 8 * 1024;
const MAX_RETAINED_RUNS: usize = 32;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliPermissionMode {
    #[default]
    WorkspaceAuto,
    ToolDefault,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalCliTool {
    Claude,
    Codex,
}

impl LocalCliTool {
    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
        }
    }

    fn candidate_names(self) -> &'static [&'static str] {
        #[cfg(windows)]
        {
            match self {
                Self::Claude => &["claude.exe", "claude.cmd", "claude.bat"],
                Self::Codex => &["codex.exe", "codex.cmd", "codex.bat"],
            }
        }
        #[cfg(not(windows))]
        {
            match self {
                Self::Claude => &["claude"],
                Self::Codex => &["codex"],
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DetectedCliTool {
    pub tool: LocalCliTool,
    pub label: &'static str,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CliRunView {
    pub task_id: String,
    pub tool: LocalCliTool,
    pub state: &'static str,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CliRunnerSnapshot {
    pub detected_tools: Vec<DetectedCliTool>,
    pub auto_run_enabled: bool,
    pub auto_run_tool: Option<LocalCliTool>,
    pub permission_mode: CliPermissionMode,
    pub runs: Vec<CliRunView>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CliInvocation {
    pub program: PathBuf,
    pub args: Vec<String>,
}

pub(crate) fn build_cli_invocation(
    tool: LocalCliTool,
    executable: &Path,
    permission_mode: CliPermissionMode,
) -> CliInvocation {
    let mut tool_args: Vec<String> = match (tool, permission_mode) {
        (LocalCliTool::Claude, CliPermissionMode::WorkspaceAuto) => vec![
            "-p".into(),
            "--permission-mode".into(),
            "acceptEdits".into(),
        ],
        (LocalCliTool::Claude, CliPermissionMode::ToolDefault) => vec!["-p".into()],
        (LocalCliTool::Codex, CliPermissionMode::WorkspaceAuto) => vec![
            "exec".into(),
            "--sandbox".into(),
            "workspace-write".into(),
            "--skip-git-repo-check".into(),
            "-".into(),
        ],
        (LocalCliTool::Codex, CliPermissionMode::ToolDefault) => {
            vec!["exec".into(), "--skip-git-repo-check".into(), "-".into()]
        }
    };

    #[cfg(windows)]
    {
        let is_batch = executable
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
        if is_batch {
            let cmd = std::env::var_os("ComSpec")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("cmd.exe"));
            let mut args = vec![
                "/D".into(),
                "/C".into(),
                executable.to_string_lossy().into(),
            ];
            args.append(&mut tool_args);
            return CliInvocation { program: cmd, args };
        }
    }

    CliInvocation {
        program: executable.to_path_buf(),
        args: tool_args,
    }
}

fn extra_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(&appdata).join("npm"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(&local).join("Programs").join("claude"));
        }
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            let home = PathBuf::from(profile);
            dirs.push(home.join(".local").join("bin"));
            dirs.push(home.join(".claude").join("local"));
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            dirs.push(home.join(".local").join("bin"));
            dirs.push(home.join(".npm-global").join("bin"));
            dirs.push(home.join(".volta").join("bin"));
            dirs.push(home.join(".bun").join("bin"));
        }
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    dirs
}

fn find_executable(tool: LocalCliTool) -> Option<PathBuf> {
    let mut search_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|raw| std::env::split_paths(&raw).collect())
        .unwrap_or_default();
    search_dirs.extend(extra_search_dirs());

    let names = tool.candidate_names();
    for dir in search_dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn probe_all_tools() -> Vec<DetectedCliTool> {
    [LocalCliTool::Claude, LocalCliTool::Codex]
        .into_iter()
        .map(|tool| {
            let found = find_executable(tool);
            DetectedCliTool {
                tool,
                label: tool.label(),
                available: found.is_some(),
                executable: found.map(|p| p.to_string_lossy().into_owned()),
            }
        })
        .collect()
}

fn append_tail(buf: &mut Vec<u8>, chunk: &[u8]) {
    if chunk.is_empty() {
        return;
    }
    buf.extend_from_slice(chunk);
    if buf.len() > MAX_OUTPUT_TAIL_BYTES {
        let drop_len = buf.len() - MAX_OUTPUT_TAIL_BYTES;
        buf.drain(..drop_len);
    }
}

fn tail_string(buf: &[u8]) -> Option<String> {
    if buf.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(buf).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

struct ActiveRun {
    cancel_tx: Option<oneshot::Sender<()>>,
}

struct RunnerInner {
    detected_cache: Option<(Instant, Vec<DetectedCliTool>)>,
    runs: HashMap<String, CliRunView>,
    active: HashMap<String, ActiveRun>,
    auto_dispatched: HashSet<(String, u64)>,
}

pub(crate) struct CliRunner {
    inner: Arc<Mutex<RunnerInner>>,
    on_change: Arc<dyn Fn() + Send + Sync>,
}

impl CliRunner {
    pub(crate) fn new(on_change: Arc<dyn Fn() + Send + Sync>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(RunnerInner {
                detected_cache: None,
                runs: HashMap::new(),
                active: HashMap::new(),
                auto_dispatched: HashSet::new(),
            })),
            on_change,
        }
    }

    pub(crate) fn detected_tools(&self) -> Vec<DetectedCliTool> {
        {
            let guard = self.inner.lock().unwrap();
            if let Some((at, ref tools)) = guard.detected_cache
                && at.elapsed() < DETECT_CACHE_TTL
            {
                return tools.clone();
            }
        }
        let fresh = probe_all_tools();
        let mut guard = self.inner.lock().unwrap();
        guard.detected_cache = Some((Instant::now(), fresh.clone()));
        fresh
    }

    pub(crate) fn refresh_detected_tools(&self) -> Vec<DetectedCliTool> {
        let fresh = probe_all_tools();
        let mut guard = self.inner.lock().unwrap();
        guard.detected_cache = Some((Instant::now(), fresh.clone()));
        drop(guard);
        (self.on_change)();
        fresh
    }

    pub(crate) fn snapshot(
        &self,
        auto_run_enabled: bool,
        auto_run_tool: Option<LocalCliTool>,
        permission_mode: CliPermissionMode,
    ) -> CliRunnerSnapshot {
        let detected_tools = self.detected_tools();
        let mut runs: Vec<CliRunView> = self.inner.lock().unwrap().runs.values().cloned().collect();
        runs.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        CliRunnerSnapshot {
            detected_tools,
            auto_run_enabled,
            auto_run_tool,
            permission_mode,
            runs,
        }
    }

    pub(crate) fn mark_auto_dispatch_once(&self, task_id: &str, change_seq: u64) -> bool {
        let mut guard = self.inner.lock().unwrap();
        if guard.active.contains_key(task_id) {
            return false;
        }
        if guard.auto_dispatched.len() > 512 {
            guard.auto_dispatched.clear();
        }
        guard
            .auto_dispatched
            .insert((task_id.to_owned(), change_seq))
    }

    pub(crate) fn start_run(
        &self,
        task_id: String,
        tool: LocalCliTool,
        cwd: PathBuf,
        prompt: String,
        permission_mode: CliPermissionMode,
    ) -> Result<CliRunView, String> {
        let detected = self.detected_tools();
        let executable = detected
            .into_iter()
            .find(|item| item.tool == tool)
            .and_then(|item| item.executable)
            .map(PathBuf::from)
            .ok_or_else(|| format!("{} CLI is not installed or not found in PATH", tool.label()))?;

        if !cwd.is_dir() {
            return Err("task working directory does not exist".to_owned());
        }

        let started_at = now_iso();
        let view = CliRunView {
            task_id: task_id.clone(),
            tool,
            state: "starting",
            started_at,
            finished_at: None,
            exit_code: None,
            output_tail: None,
            error: None,
        };

        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        {
            let mut guard = self.inner.lock().unwrap();
            if guard.active.contains_key(&task_id) {
                return Err("a local CLI run is already active for this task".to_owned());
            }
            if guard.runs.len() >= MAX_RETAINED_RUNS
                && let Some(oldest_key) = guard
                    .runs
                    .iter()
                    .filter(|(id, _)| !guard.active.contains_key(*id))
                    .min_by(|a, b| a.1.started_at.cmp(&b.1.started_at))
                    .map(|(id, _)| id.clone())
            {
                guard.runs.remove(&oldest_key);
            }
            guard.runs.insert(task_id.clone(), view.clone());
            guard.active.insert(
                task_id.clone(),
                ActiveRun {
                    cancel_tx: Some(cancel_tx),
                },
            );
        }
        (self.on_change)();

        let inner = self.inner.clone();
        let on_change = self.on_change.clone();
        let invocation = build_cli_invocation(tool, &executable, permission_mode);

        tauri::async_runtime::spawn(async move {
            run_managed_cli(
                inner, on_change, task_id, invocation, cwd, prompt, cancel_rx,
            )
            .await;
        });

        Ok(view)
    }

    pub(crate) fn stop_run(&self, task_id: &str) -> bool {
        let cancel_tx = {
            let mut guard = self.inner.lock().unwrap();
            guard
                .active
                .get_mut(task_id)
                .and_then(|run| run.cancel_tx.take())
        };
        if let Some(tx) = cancel_tx {
            let _ = tx.send(());
            return true;
        }
        false
    }

    pub(crate) fn stop_all(&self) {
        let senders: Vec<oneshot::Sender<()>> = {
            let mut guard = self.inner.lock().unwrap();
            guard
                .active
                .values_mut()
                .filter_map(|run| run.cancel_tx.take())
                .collect()
        };
        for tx in senders {
            let _ = tx.send(());
        }
    }
}

async fn run_managed_cli(
    inner: Arc<Mutex<RunnerInner>>,
    on_change: Arc<dyn Fn() + Send + Sync>,
    task_id: String,
    invocation: CliInvocation,
    cwd: PathBuf,
    prompt: String,
    mut cancel_rx: oneshot::Receiver<()>,
) {
    let mut cmd = tokio::process::Command::new(&invocation.program);
    cmd.args(&invocation.args)
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            finish_run(
                &inner,
                &on_change,
                &task_id,
                "failed",
                None,
                None,
                Some(format!("failed to start CLI process: {err}")),
            );
            return;
        }
    };

    #[cfg(windows)]
    let child_job = super::job::ChildJob::attach_tokio(&child).ok();
    #[cfg(unix)]
    let child_pgid = child.id().map(|pid| pid as libc::pid_t);

    {
        let mut guard = inner.lock().unwrap();
        if let Some(view) = guard.runs.get_mut(&task_id) {
            view.state = "running";
        }
    }
    (on_change)();

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt.as_bytes()).await;
        let _ = stdin.write_all(b"\n").await;
        let _ = stdin.shutdown().await;
    }

    let stdout_handle = child.stdout.take().map(|mut reader| {
        tauri::async_runtime::spawn(async move {
            let mut tail = Vec::new();
            let mut chunk = [0u8; 2048];
            while let Ok(n) = reader.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                append_tail(&mut tail, &chunk[..n]);
            }
            tail
        })
    });
    let stderr_handle = child.stderr.take().map(|mut reader| {
        tauri::async_runtime::spawn(async move {
            let mut tail = Vec::new();
            let mut chunk = [0u8; 2048];
            while let Ok(n) = reader.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                append_tail(&mut tail, &chunk[..n]);
            }
            tail
        })
    });

    let mut stopped_by_user = false;
    let exit_status = tokio::select! {
        status = child.wait() => status.ok(),
        _ = &mut cancel_rx => {
            stopped_by_user = true;
            #[cfg(windows)]
            if let Some(ref job) = child_job {
                job.terminate();
            }
            #[cfg(unix)]
            if let Some(pgid) = child_pgid {
                unsafe {
                    let _ = libc::killpg(pgid, libc::SIGKILL);
                }
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            None
        }
    };

    #[cfg(windows)]
    drop(child_job);

    let mut combined = Vec::new();
    if let Some(handle) = stdout_handle
        && let Ok(bytes) = handle.await
    {
        append_tail(&mut combined, &bytes);
    }
    if let Some(handle) = stderr_handle
        && let Ok(bytes) = handle.await
    {
        if !combined.is_empty() && !bytes.is_empty() {
            append_tail(&mut combined, b"\n");
        }
        append_tail(&mut combined, &bytes);
    }
    let output_tail = tail_string(&combined);

    if stopped_by_user {
        finish_run(
            &inner,
            &on_change,
            &task_id,
            "stopped",
            None,
            output_tail,
            None,
        );
        return;
    }

    match exit_status {
        Some(status) if status.success() => {
            finish_run(
                &inner,
                &on_change,
                &task_id,
                "exited",
                status.code(),
                output_tail,
                None,
            );
        }
        Some(status) => {
            let code = status.code();
            let err_msg = match code {
                Some(c) => format!("CLI exited with status code {c}"),
                None => "CLI terminated unexpectedly".to_owned(),
            };
            finish_run(
                &inner,
                &on_change,
                &task_id,
                "failed",
                code,
                output_tail,
                Some(err_msg),
            );
        }
        None => {
            finish_run(
                &inner,
                &on_change,
                &task_id,
                "failed",
                None,
                output_tail,
                Some("failed to wait for CLI process".to_owned()),
            );
        }
    }
}

fn finish_run(
    inner: &Arc<Mutex<RunnerInner>>,
    on_change: &Arc<dyn Fn() + Send + Sync>,
    task_id: &str,
    state: &'static str,
    exit_code: Option<i32>,
    output_tail: Option<String>,
    error: Option<String>,
) {
    {
        let mut guard = inner.lock().unwrap();
        guard.active.remove(task_id);
        if let Some(view) = guard.runs.get_mut(task_id) {
            view.state = state;
            view.finished_at = Some(now_iso());
            view.exit_code = exit_code;
            view.output_tail = output_tail;
            view.error = error;
        }
    }
    (on_change)();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_expected_cli_invocations_for_permission_modes() {
        let claude_auto = build_cli_invocation(
            LocalCliTool::Claude,
            Path::new("claude"),
            CliPermissionMode::WorkspaceAuto,
        );
        assert_eq!(
            claude_auto.args,
            vec!["-p", "--permission-mode", "acceptEdits"]
        );

        let claude_def = build_cli_invocation(
            LocalCliTool::Claude,
            Path::new("claude"),
            CliPermissionMode::ToolDefault,
        );
        assert_eq!(claude_def.args, vec!["-p"]);

        let codex_auto = build_cli_invocation(
            LocalCliTool::Codex,
            Path::new("codex"),
            CliPermissionMode::WorkspaceAuto,
        );
        assert_eq!(
            codex_auto.args,
            vec![
                "exec",
                "--sandbox",
                "workspace-write",
                "--skip-git-repo-check",
                "-"
            ]
        );
        assert!(!codex_auto.args.iter().any(|arg| arg == "--full-auto"));

        let codex_def = build_cli_invocation(
            LocalCliTool::Codex,
            Path::new("codex"),
            CliPermissionMode::ToolDefault,
        );
        assert_eq!(codex_def.args, vec!["exec", "--skip-git-repo-check", "-"]);
    }

    #[cfg(windows)]
    #[test]
    fn wraps_windows_cmd_scripts_with_comspec() {
        let inv = build_cli_invocation(
            LocalCliTool::Codex,
            Path::new(r"C:\Users\dev\AppData\Roaming\npm\codex.cmd"),
            CliPermissionMode::WorkspaceAuto,
        );
        assert!(
            inv.program
                .to_string_lossy()
                .to_ascii_lowercase()
                .contains("cmd"),
            "expected cmd wrapper, got {:?}",
            inv.program
        );
        assert_eq!(inv.args[0], "/D");
        assert_eq!(inv.args[1], "/C");
        assert!(inv.args[2].ends_with("codex.cmd"));
        assert_eq!(inv.args[3], "exec");
    }

    #[test]
    fn auto_dispatch_deduplicates_same_task_change_seq() {
        let runner = CliRunner::new(Arc::new(|| {}));
        assert!(runner.mark_auto_dispatch_once("tsk_1", 10));
        assert!(!runner.mark_auto_dispatch_once("tsk_1", 10));
        assert!(runner.mark_auto_dispatch_once("tsk_1", 11));
    }

    #[test]
    fn append_tail_keeps_bounded_latest_bytes() {
        let mut buf = Vec::new();
        append_tail(&mut buf, &vec![b'a'; MAX_OUTPUT_TAIL_BYTES + 200]);
        assert_eq!(buf.len(), MAX_OUTPUT_TAIL_BYTES);
        append_tail(&mut buf, b"END");
        assert_eq!(buf.len(), MAX_OUTPUT_TAIL_BYTES);
        assert!(buf.ends_with(b"END"));
    }
}
