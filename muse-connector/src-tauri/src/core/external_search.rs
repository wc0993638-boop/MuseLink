//! 外部搜索命令后端（JSON v1 stdin/stdout 协议）。
//!
//! 查询语义：
//! - `query` 为已去首尾空白并转小写的文件/目录名关键词（空字符串匹配全部名称）；
//! - 目前固定传 `regex: false`、`case_sensitive: false`：表示按大小写不敏感的字面子串匹配名称，
//!   并与内置 `search.rs::SearchQuery::matches` 二次核验对齐；
//! - `extensions` 为小写无前导点扩展名过滤列表（为空表示不限扩展名）。
//!
//! 安全边界：
//! - 仅接受本机桌面配置（绝不经 `/agent/v1` 或 `/approval` 修改）；
//! - 严禁通过 shell 执行，一律以 `argv` 数组直接启动可执行文件；
//! - 剥离敏感凭证与 `MUSE_*` 环境变量；
//! - 强制超时、输出字节上限与整棵子进程树回收（Windows `ChildJob` / Unix `setsid`+`killpg`）；
//! - 返回的路径仅作不可信候选集，由 `core/search.rs::external_entry` 做授权根、敏感目录、
//!   子目录令牌与符号链接/重解析点二次过滤；
//! - 已配置的可执行文件与引用的本地脚本路径由 `AccessRuntime` 动态纳入写保护。

use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::profile::{ExternalSearchConfig, msg, msgf};

use super::access::{canonicalize_direct, is_network_path};
use super::audit::{Audit, RuntimeLogCategory, sanitize_diagnostic_text};
use super::env_scrub::is_sensitive_env_name;

pub(crate) const PROTOCOL_VERSION: u32 = 1;
pub(crate) const MAX_EXTERNAL_ARGS: usize = 32;
pub(crate) const MAX_EXTERNAL_ARG_BYTES: usize = 4096;
pub(crate) const MAX_EXTERNAL_STDOUT_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_EXTERNAL_STDERR_BYTES: usize = 8 * 1024;
pub(crate) const MAX_EXTERNAL_CANDIDATES: usize = 4096;
pub(crate) const DEFAULT_QUERY_TIMEOUT: Duration = Duration::from_millis(2_500);
pub(crate) const TEST_QUERY_TIMEOUT: Duration = Duration::from_millis(5_000);
const LOG_COOLDOWN: Duration = Duration::from_secs(60);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
struct ExternalQueryRequest<'a> {
    version: u32,
    query: &'a str,
    regex: bool,
    case_sensitive: bool,
    extensions: &'a [String],
    limit: usize,
    roots: &'a [String],
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ExternalErrorField {
    Structured {
        #[serde(default)]
        code: Option<String>,
        #[serde(default)]
        message: Option<String>,
    },
    Text(String),
}

#[derive(Debug, Deserialize)]
struct ExternalEntryItem {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ExternalQueryPayload {
    Object {
        #[serde(default)]
        error: Option<ExternalErrorField>,
        #[serde(default)]
        paths: Option<Vec<String>>,
        #[serde(default)]
        entries: Option<Vec<ExternalEntryItem>>,
        #[serde(default)]
        complete: Option<bool>,
    },
    Array(Vec<String>),
}

#[derive(Debug, Clone)]
pub(crate) struct ExternalCandidates {
    pub paths: Vec<PathBuf>,
    pub complete: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExternalSearchTestResult {
    pub ok: bool,
    pub duration_ms: u64,
    pub raw_count: usize,
    pub matched_count: usize,
    pub complete: bool,
    pub sample_paths: Vec<String>,
    pub error: Option<String>,
}

#[derive(Default)]
pub(crate) struct ExternalSearchLogger {
    last_log: Mutex<Option<(String, Instant)>>,
}

impl ExternalSearchLogger {
    pub(crate) fn log_warning(&self, logs: Option<&Arc<Audit>>, detail: &str) {
        let Some(logs) = logs else {
            return;
        };
        let (clean, _) = sanitize_diagnostic_text(detail, true, 240);
        if clean.is_empty() {
            return;
        }
        let now = Instant::now();
        let mut guard = self.last_log.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|(prev, at)| prev == &clean && now.duration_since(*at) < LOG_COOLDOWN)
        {
            return;
        }
        *guard = Some((clean.clone(), now));
        logs.runtime_event(RuntimeLogCategory::Index, "warning", &clean);
    }
}

/// 规范化外部搜索配置（去除可执行路径首尾空白并校验合法性）。
pub(crate) fn normalize_and_validate_config(
    raw: &ExternalSearchConfig,
) -> Result<ExternalSearchConfig, String> {
    let executable = raw.executable.trim().to_string();
    if executable.is_empty() {
        return Err(msg(
            "请指定外部搜索可执行文件的绝对路径。",
            "Specify the absolute path to the external search executable.",
            "外部検索実行ファイルの絶対パスを指定してください。",
            "외부 검색 실행 파일의 절대 경로를 지정하세요.",
        ));
    }
    if executable.contains('\0') || executable.chars().any(|c| c.is_control()) {
        return Err(msg(
            "外部搜索可执行文件路径包含非法控制字符。",
            "The external search executable path contains invalid control characters.",
            "外部検索実行ファイルのパスに無効な制御文字が含まれています。",
            "외부 검색 실행 파일 경로에 잘못된 제어 문자가 포함되어 있습니다.",
        ));
    }
    let path = PathBuf::from(&executable);
    if !path.is_absolute() {
        return Err(msg(
            "外部搜索可执行文件必须使用绝对路径。",
            "The external search executable must be an absolute path.",
            "外部検索実行ファイルは絶対パスで指定する必要があります。",
            "외부 검색 실행 파일은 절대 경로여야 합니다.",
        ));
    }
    if is_network_path(&path) {
        return Err(msg(
            "出于安全考虑，不允许使用网络共享路径作为外部搜索程序。",
            "Network share paths are not allowed for the external search executable.",
            "セキュリティ上の理由から、ネットワーク共有パスは外部検索プログラムに使用できません。",
            "보안상 네트워크 공유 경로는 외부 검색 프로그램으로 사용할 수 없습니다.",
        ));
    }
    super::access::reject_reparse_ancestors(&path).map_err(|_| {
        msg(
            "出于安全考虑，外部搜索可执行文件及上级目录不能包含符号链接或重解析点，请指定真实文件绝对路径。",
            "For security, the external search executable and its ancestor folders cannot contain symlinks or reparse points; specify the real path.",
            "セキュリティ上の理由から、外部検索実行ファイルおよびその親フォルダーにシンボリックリンクやリパースポイントを含めることはできません。実パスを指定してください。",
            "보안상 외부 검색 실행 파일 및 상위 폴더에는 심볼릭 링크나 리파스 포인트가 포함될 수 없습니다. 실제 경로를 지정하세요.",
        )
    })?;
    let meta = std::fs::symlink_metadata(&path).map_err(|_| {
        msg(
            "找不到指定的外部搜索可执行文件，请检查路径是否正确。",
            "Could not find the external search executable; check that the path exists.",
            "指定された外部検索実行ファイルが見つかりません。パスを確認してください。",
            "지정한 외부 검색 실행 파일을 찾을 수 없습니다. 경로를 확인하세요.",
        )
    })?;
    if is_symlink_or_reparse(&meta) {
        return Err(msg(
            "出于安全考虑，外部搜索可执行文件不能直接指向符号链接或重解析点，请指定真实文件绝对路径。",
            "For security, the external search executable cannot be a symlink or reparse point; specify the real file path.",
            "セキュリティ上の理由から、外部検索実行ファイルにシンボリックリンクやリパースポイントは指定できません。実ファイルの絶対パスを指定してください。",
            "보안상 외부 검색 실행 파일은 심볼릭 링크나 리파스 포인트일 수 없습니다. 실제 파일의 절대 경로를 지정하세요.",
        ));
    }
    if !meta.is_file() {
        return Err(msg(
            "外部搜索路径必须指向单个可执行文件，不能是目录。",
            "The external search path must point to a file, not a directory.",
            "外部検索パスはディレクトリではなく実行ファイルを指定してください。",
            "외부 검색 경로는 디렉터리가 아니라 실행 파일을 가리켜야 합니다.",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(msg(
                "指定的外部搜索文件没有可执行权限（请先赋予 +x 权限）。",
                "The selected external search file is not executable (grant +x permission first).",
                "指定された外部検索ファイルに実行権限がありません（先に +x 権限を付与してください）。",
                "선택한 외부 검색 파일에 실행 권한이 없습니다(먼저 +x 권한을 부여하세요).",
            ));
        }
    }
    if raw.args.len() > MAX_EXTERNAL_ARGS {
        return Err(msgf(
            "外部搜索启动参数不能超过 {} 项。",
            "External search arguments cannot exceed {} entries.",
            "外部検索の起動引数は {} 個以下にしてください。",
            "외부 검색 인수는 {}개를 초과할 수 없습니다.",
            &[&MAX_EXTERNAL_ARGS],
        ));
    }
    let mut args = Vec::with_capacity(raw.args.len());
    for arg in &raw.args {
        if arg.contains('\0') {
            return Err(msg(
                "外部搜索启动参数包含非法空字符。",
                "External search arguments cannot contain NUL characters.",
                "外部検索の起動引数に NUL 文字は含められません。",
                "외부 검색 인수에는 NUL 문자를 포함할 수 없습니다.",
            ));
        }
        if arg.len() > MAX_EXTERNAL_ARG_BYTES {
            return Err(msgf(
                "单个外部搜索启动参数长度不能超过 {} 字节。",
                "Each external search argument must be at most {} bytes.",
                "外部検索の起動引数は 1 つあたり {} バイト以下にしてください。",
                "외부 검색 인수는 항목당 최대 {}바이트를 초과할 수 없습니다.",
                &[&MAX_EXTERNAL_ARG_BYTES],
            ));
        }
        args.push(arg.clone());
    }
    Ok(ExternalSearchConfig {
        executable,
        args,
        fallback_to_built_in: raw.fallback_to_built_in,
    })
}

/// 收集外部搜索配置中必须动态纳入写保护的本地路径：
/// 1. 外部可执行文件本身（原始路径与规范真实路径）；
/// 2. 参数列表中指向已存在本地文件的绝对路径（例如 `python.exe C:\tools\arke-adapter.py` 中的脚本）。
pub(crate) fn protected_write_paths(config: &ExternalSearchConfig) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let exe = config.executable.trim();
    if !exe.is_empty() {
        let exe_path = PathBuf::from(exe);
        if exe_path.is_absolute() && !is_network_path(&exe_path) {
            push_protected_variants(&mut out, &exe_path);
        }
    }
    for arg in &config.args {
        let trimmed = arg.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            continue;
        }
        let candidate = PathBuf::from(trimmed);
        if candidate.is_absolute()
            && !is_network_path(&candidate)
            && std::fs::symlink_metadata(&candidate).is_ok_and(|m| m.is_file())
        {
            push_protected_variants(&mut out, &candidate);
        }
        // 兼容 `--script=/path/to/helper.py` 等 flag=path 写法
        if let Some((_, rhs)) = trimmed.split_once('=') {
            let rhs_path = PathBuf::from(rhs.trim());
            if rhs_path.is_absolute()
                && !is_network_path(&rhs_path)
                && std::fs::symlink_metadata(&rhs_path).is_ok_and(|m| m.is_file())
            {
                push_protected_variants(&mut out, &rhs_path);
            }
        }
    }
    out
}

fn push_protected_variants(out: &mut Vec<PathBuf>, path: &Path) {
    let normalized = normalize_protection_path(path);
    if !out.contains(&normalized) {
        out.push(normalized);
    }
    if let Some(canonical) = canonicalize_direct(path) {
        let canonical = normalize_protection_path(&canonical);
        if !out.contains(&canonical) {
            out.push(canonical);
        }
    }
}

fn normalize_protection_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let raw = path.to_string_lossy();
        let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
        PathBuf::from(stripped)
    }
    #[cfg(not(windows))]
    {
        path.to_path_buf()
    }
}

fn is_symlink_or_reparse(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

/// 过滤环境变量：仅保留非敏感且非 `MUSE_*` 内部变量。
pub(crate) fn scrubbed_env_pairs() -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    std::env::vars_os()
        .filter(|(k, _)| {
            let name = k.to_string_lossy();
            let upper = name.to_ascii_uppercase();
            !upper.starts_with("MUSE_") && !is_sensitive_env_name(&name)
        })
        .collect()
}

/// 同步执行一次受控外部搜索查询。
pub(crate) fn query(
    config: &ExternalSearchConfig,
    roots: &[PathBuf],
    query_text: &str,
    extensions: &[String],
    limit: usize,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<ExternalCandidates, String> {
    if cancel.load(Ordering::Acquire) {
        return Err(msg(
            "搜索已取消",
            "Search cancelled",
            "検索がキャンセルされました",
            "검색이 취소되었습니다",
        ));
    }
    // 规范化查询：trimmed 字面量，空串交由后续匹配/校验处理。
    let validated = normalize_and_validate_config(config)?;
    let root_strings: Vec<String> = roots
        .iter()
        .map(|p| normalize_protection_path(p).to_string_lossy().into_owned())
        .collect();
    let payload = serde_json::to_vec(&ExternalQueryRequest {
        version: PROTOCOL_VERSION,
        query: query_text,
        regex: false,
        case_sensitive: false,
        extensions,
        limit: limit.clamp(1, MAX_EXTERNAL_CANDIDATES),
        roots: &root_strings,
    })
    .map_err(|_| {
        msg(
            "无法序列化外部搜索请求。",
            "Could not serialize external search request.",
            "外部検索リクエストをシリアライズできませんでした。",
            "외부 검색 요청을 직렬화할 수 없습니다.",
        )
    })?;

    let started = Instant::now();
    let mut cmd = Command::new(&validated.executable);
    if let Some(parent) = Path::new(&validated.executable).parent()
        && parent.is_dir()
    {
        cmd.current_dir(parent);
    }
    cmd.args(&validated.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear()
        .envs(scrubbed_env_pairs());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: pre_exec 仅调用 async-signal-safe 的 setsid()，创建独立进程组。
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    let mut child = cmd.spawn().map_err(|err| {
        msgf(
            "无法启动外部搜索程序：{}",
            "Failed to launch external search command: {}",
            "外部検索プログラムを起動できませんでした：{}",
            "외부 검색 프로그램을 실행하지 못했습니다: {}",
            &[&err.kind()],
        )
    })?;

    #[cfg(windows)]
    let job = super::job::ChildJob::attach_std(&child).ok();
    #[cfg(unix)]
    let pgid = i32::try_from(child.id()).unwrap_or(0);

    let terminate_tree = |child: &mut std::process::Child| {
        #[cfg(windows)]
        {
            if let Some(job) = &job {
                job.terminate();
            }
            let _ = child.kill();
        }
        #[cfg(unix)]
        {
            if pgid > 0 {
                // SAFETY: pgid 为本进程经 setsid() 创建的子进程组 ID。
                unsafe {
                    let _ = libc::killpg(pgid, libc::SIGTERM);
                }
                std::thread::sleep(Duration::from_millis(30));
                unsafe {
                    let _ = libc::killpg(pgid, libc::SIGKILL);
                }
            }
            let _ = child.kill();
        }
        let _ = child.wait();
    };

    // 并发读取 stdout / stderr，避免写 stdin 或等待退出时发生管道死锁。
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let stdout_exceeded = Arc::new(AtomicBool::new(false));
    let stdout_exceeded_flag = stdout_exceeded.clone();

    let stdout_thread = std::thread::spawn(move || {
        read_bounded(
            &mut stdout,
            MAX_EXTERNAL_STDOUT_BYTES,
            &stdout_exceeded_flag,
        )
    });
    let stderr_exceeded = Arc::new(AtomicBool::new(false));
    let stderr_exceeded_flag = stderr_exceeded.clone();
    let stderr_thread = std::thread::spawn(move || {
        read_bounded(
            &mut stderr,
            MAX_EXTERNAL_STDERR_BYTES,
            &stderr_exceeded_flag,
        )
    });

    // 必须关闭 stdin 以通知子进程输入结束（例如 `cat` 或读取 EOF 的适配脚本）。
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(&payload);
        let _ = stdin.write_all(b"\n");
        let _ = stdin.flush();
    }

    let deadline = started + timeout;
    let status = loop {
        if cancel.load(Ordering::Acquire) {
            terminate_tree(&mut child);
            let _ = stdout_thread.join();
            let _ = stderr_thread.join();
            return Err(msg(
                "搜索已取消",
                "Search cancelled",
                "検索がキャンセルされました",
                "검색이 취소되었습니다",
            ));
        }
        if stdout_exceeded.load(Ordering::Acquire) {
            terminate_tree(&mut child);
            let _ = stdout_thread.join();
            let _ = stderr_thread.join();
            return Err(msg(
                "外部搜索输出超出 8 MiB 上限，已中止本次查询。",
                "External search output exceeded the 8 MiB limit and was aborted.",
                "外部検索の出力が上限（8 MiB）を超えたため中止しました。",
                "외부 검색 출력이 8 MiB 한도를 초과해 중단되었습니다.",
            ));
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_tree(&mut child);
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    return Err(msgf(
                        "外部搜索执行超时（超过 {} 毫秒），已终止子进程。",
                        "External search timed out after {} ms and was terminated.",
                        "外部検索がタイムアウト（{} ミリ秒）したため終了しました。",
                        "외부 검색이 시간 초과({} ms)되어 종료되었습니다.",
                        &[&timeout.as_millis()],
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                terminate_tree(&mut child);
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err(msgf(
                    "等待外部搜索进程失败：{}",
                    "Failed waiting for external search process: {}",
                    "外部検索プロセスの待機に失敗しました：{}",
                    "외부 검색 프로세스 대기에 실패했습니다: {}",
                    &[&err.kind()],
                ));
            }
        }
    };

    // 确保主进程退出后释放整个进程组/Job，防止后台孙进程占住管道写端。
    #[cfg(windows)]
    drop(job);
    #[cfg(unix)]
    if pgid > 0 {
        unsafe {
            let _ = libc::killpg(pgid, libc::SIGKILL);
        }
    }

    let stdout_bytes = stdout_thread.join().unwrap_or_default();
    let stderr_bytes = stderr_thread.join().unwrap_or_default();

    if stdout_exceeded.load(Ordering::Acquire) {
        return Err(msg(
            "外部搜索输出超出 8 MiB 上限，已中止本次查询。",
            "External search output exceeded the 8 MiB limit and was aborted.",
            "外部検索の出力が上限（8 MiB）を超えたため中止しました。",
            "외부 검색 출력이 8 MiB 한도를 초과해 중단되었습니다.",
        ));
    }

    if !status.success() {
        if let Some(structured) = extract_structured_error(&stdout_bytes) {
            return Err(structured);
        }
        let stderr_preview = String::from_utf8_lossy(&stderr_bytes);
        let (clean_err, _) = sanitize_diagnostic_text(stderr_preview.trim(), true, 160);
        let code = status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".into());
        return Err(if clean_err.is_empty() {
            msgf(
                "外部搜索程序退出异常（退出码 {}）。",
                "External search command exited with status {}.",
                "外部検索プログラムが異常終了しました（終了コード {}）。",
                "외부 검색 프로그램이 비정상 종료되었습니다(종료 코드 {}).",
                &[&code],
            )
        } else {
            msgf(
                "外部搜索程序退出异常（退出码 {}）：{}",
                "External search command exited with status {}: {}",
                "外部検索プログラムが異常終了しました（終了コード {}）：{}",
                "외부 검색 프로그램이 비정상 종료되었습니다(종료 코드 {}): {}",
                &[&code, &clean_err],
            )
        });
    }

    let parsed = parse_response_bytes(&stdout_bytes)?;
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    Ok(ExternalCandidates {
        paths: parsed.0,
        complete: parsed.1,
        duration_ms,
    })
}

fn format_structured_error(error: &ExternalErrorField) -> String {
    let raw = match error {
        ExternalErrorField::Text(text) => text.trim().to_string(),
        ExternalErrorField::Structured { code, message } => {
            let code = code.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let message = message.as_deref().map(str::trim).filter(|s| !s.is_empty());
            match (code, message) {
                (Some(c), Some(m)) => format!("[{c}] {m}"),
                (Some(c), None) => format!("[{c}]"),
                (None, Some(m)) => m.to_string(),
                (None, None) => String::new(),
            }
        }
    };
    let (clean, _) = sanitize_diagnostic_text(&raw, true, 160);
    if clean.is_empty() {
        msg(
            "外部搜索返回了错误响应。",
            "External search reported an error response.",
            "外部検索がエラー応答を返しました。",
            "외부 검색이 오류 응답을 반환했습니다.",
        )
    } else {
        msgf(
            "外部搜索返回错误：{}",
            "External search reported an error: {}",
            "外部検索がエラーを返しました：{}",
            "외부 검색 오류 응답: {}",
            &[&clean],
        )
    }
}

fn extract_structured_error(bytes: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(bytes)
        .ok()?
        .trim_start_matches('\u{feff}')
        .trim();
    if text.is_empty() {
        return None;
    }
    match serde_json::from_str::<ExternalQueryPayload>(text).ok()? {
        ExternalQueryPayload::Object {
            error: Some(err), ..
        } => Some(format_structured_error(&err)),
        _ => None,
    }
}

fn read_bounded(reader: &mut impl Read, max_bytes: usize, exceeded: &AtomicBool) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len().saturating_add(n) > max_bytes {
                    exceeded.store(true, Ordering::Release);
                    break;
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(_) => break,
        }
    }
    out
}

pub(crate) fn parse_response_bytes(bytes: &[u8]) -> Result<(Vec<PathBuf>, bool), String> {
    let trimmed = std::str::from_utf8(bytes)
        .map_err(|_| {
            msg(
                "外部搜索输出不是有效的 UTF-8 JSON。",
                "External search output is not valid UTF-8 JSON.",
                "外部検索の出力が有効な UTF-8 JSON ではありません。",
                "외부 검색 출력이 올바른 UTF-8 JSON이 아닙니다.",
            )
        })?
        .trim_start_matches('\u{feff}')
        .trim();

    if trimmed.is_empty() {
        return Err(msg(
            "外部搜索输出为空，期望 JSON 对象或路径数组。",
            "External search produced empty output; expected a JSON object or path array.",
            "外部検索の出力が空です。JSON オブジェクトまたはパス配列を返してください。",
            "외부 검색 출력이 비어 있습니다. JSON 객체 또는 경로 배열을 반환해야 합니다.",
        ));
    }

    let payload: ExternalQueryPayload = serde_json::from_str(trimmed).map_err(|_| {
        msg(
            "外部搜索输出无法解析为 JSON（期望 {\"paths\": [...]}、{\"entries\": [{\"path\": \"...\"}]}、路径数组或 {\"error\": ...}）。",
            "Could not parse external search output as JSON (expected {\"paths\": [...]}, {\"entries\": [{\"path\": \"...\"}]}, a path array, or {\"error\": ...}).",
            "外部検索の出力を JSON として解析できませんでした（{\"paths\": [...]}、{\"entries\": [{\"path\": \"...\"}]}、パス配列、または {\"error\": ...} が必要です）。",
            "외부 검색 출력을 JSON으로 구문 분석할 수 없습니다({\"paths\": [...]}, {\"entries\": [{\"path\": \"...\"}]}, 경로 배열 또는 {\"error\": ...} 필요).",
        )
    })?;

    let (raw_paths, complete) = match payload {
        ExternalQueryPayload::Object {
            error: Some(err), ..
        } => return Err(format_structured_error(&err)),
        ExternalQueryPayload::Object {
            error: None,
            paths,
            entries,
            complete,
        } => {
            if paths.is_none() && entries.is_none() {
                return Err(msg(
                    "外部搜索 JSON 响应缺少 paths、entries 或 error 字段。",
                    "External search JSON response is missing paths, entries, or error.",
                    "外部検索の JSON 応答に paths・entries・error のいずれも含まれていません。",
                    "외부 검색 JSON 응답에 paths, entries 또는 error 필드가 없습니다.",
                ));
            }
            let mut combined = Vec::new();
            if let Some(items) = paths {
                combined.extend(items);
            }
            if let Some(items) = entries {
                combined.extend(items.into_iter().map(|entry| entry.path));
            }
            (combined, complete.unwrap_or(true))
        }
        ExternalQueryPayload::Array(paths) => (paths, true),
    };

    let mut seen = HashSet::new();
    let mut paths = Vec::with_capacity(raw_paths.len().min(MAX_EXTERNAL_CANDIDATES));
    for raw in raw_paths {
        if paths.len() >= MAX_EXTERNAL_CANDIDATES {
            break;
        }
        let cleaned = raw.trim();
        if cleaned.is_empty() || cleaned.contains('\0') {
            continue;
        }
        let pb = PathBuf::from(cleaned);
        if pb.is_absolute() && !is_network_path(&pb) && seen.insert(pb.clone()) {
            paths.push(pb);
        }
    }

    Ok((paths, complete))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "muse-ext-search-{label}-{}",
            crate::core::token::generate()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(windows)]
    fn write_test_script(dir: &Path, name: &str, body_cmd: &str) -> ExternalSearchConfig {
        let script = dir.join(format!("{name}.cmd"));
        std::fs::write(&script, format!("@echo off\r\n{body_cmd}\r\n")).unwrap();
        let cmd = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("cmd.exe");
        ExternalSearchConfig {
            executable: cmd.to_string_lossy().into_owned(),
            args: vec![
                "/d".into(),
                "/c".into(),
                script.to_string_lossy().into_owned(),
            ],
            fallback_to_built_in: true,
        }
    }

    #[cfg(unix)]
    fn write_test_script(dir: &Path, name: &str, body_sh: &str) -> ExternalSearchConfig {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join(format!("{name}.sh"));
        std::fs::write(&script, format!("#!/bin/sh\n{body_sh}\n")).unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();
        ExternalSearchConfig {
            executable: script.to_string_lossy().into_owned(),
            args: vec![],
            fallback_to_built_in: true,
        }
    }

    #[test]
    fn parses_object_array_and_ignores_unknown_fields() {
        let sample_root = std::env::temp_dir();
        let a = sample_root.join("alpha.txt");
        let b = sample_root.join("beta.txt");
        let json_obj = serde_json::json!({
            "version": 1,
            "paths": [a, b, a, "relative/ignored.txt", ""],
            "complete": false,
            "future_field": { "ignored": true }
        });
        let (paths, complete) = parse_response_bytes(json_obj.to_string().as_bytes()).unwrap();
        assert_eq!(paths, vec![a.clone(), b.clone()]);
        assert!(!complete);

        let json_arr = serde_json::json!([a]);
        let (paths, complete) = parse_response_bytes(json_arr.to_string().as_bytes()).unwrap();
        assert_eq!(paths, vec![a.clone()]);
        assert!(complete);

        let json_entries = serde_json::json!({
            "entries": [
                { "path": a, "isDir": false, "size": 123, "mtime": 1700000000 },
                { "path": b, "isDir": true }
            ],
            "complete": true
        });
        let (paths, complete) = parse_response_bytes(json_entries.to_string().as_bytes()).unwrap();
        assert_eq!(paths, vec![a, b]);
        assert!(complete);

        let json_err = serde_json::json!({
            "error": { "code": "index_not_ready", "message": "daemon warming up" }
        });
        let err = parse_response_bytes(json_err.to_string().as_bytes()).unwrap_err();
        assert!(err.contains("index_not_ready"));
        assert!(err.contains("daemon warming up"));

        assert!(parse_response_bytes(br#"{"unknown": 1}"#).is_err());
    }

    #[test]
    fn validates_executable_path_and_extracts_protected_script_paths() {
        let dir = test_temp_dir("validate");
        assert!(
            normalize_and_validate_config(&ExternalSearchConfig {
                executable: "relative/tool".into(),
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            normalize_and_validate_config(&ExternalSearchConfig {
                executable: dir.to_string_lossy().into_owned(),
                ..Default::default()
            })
            .is_err()
        );

        let cfg = write_test_script(&dir, "helper", "exit 0");
        assert!(normalize_and_validate_config(&cfg).is_ok());
        let protected = protected_write_paths(&cfg);
        assert!(
            protected
                .iter()
                .any(|p| p.to_string_lossy().contains("helper")),
            "script path must be included in dynamic write protection: {protected:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn executes_json_v1_protocol_and_scrubs_sensitive_env() {
        let dir = test_temp_dir("exec");
        let hit = dir.join("match.txt");
        std::fs::write(&hit, "ok").unwrap();

        #[cfg(windows)]
        let captured_stdin = dir.join("captured-stdin.json");
        #[cfg(windows)]
        let cfg = {
            let response_file = dir.join("echo-response.json");
            let response_json = serde_json::json!({
                "entries": [{ "path": hit, "isDir": false, "size": 2 }],
                "complete": true
            });
            std::fs::write(&response_file, response_json.to_string()).unwrap();
            write_test_script(
                &dir,
                "echo_json",
                &format!(
                    "findstr \"^\" > \"{}\"\r\n\
                     if defined GITHUB_TOKEN exit /b 3\r\n\
                     type \"{}\"",
                    captured_stdin.display(),
                    response_file.display(),
                ),
            )
        };
        #[cfg(unix)]
        let cfg = write_test_script(
            &dir,
            "echo_json",
            &format!(
                "body=$(cat)\n\
                 echo \"$body\" | grep -q '\"regex\":false' || exit 2\n\
                 echo \"$body\" | grep -q '\"case_sensitive\":false' || exit 2\n\
                 echo \"$body\" | grep -q '\"extensions\":\\[\"txt\"\\]' || exit 4\n\
                 if [ -n \"$GITHUB_TOKEN\" ]; then exit 3; fi\n\
                 printf '{{\"entries\":[{{\"path\":\"%s\",\"isDir\":false,\"size\":2}}],\"complete\":true}}\\n' '{}'",
                hit.to_string_lossy().replace('\'', "'\\''")
            ),
        );

        let result = query(
            &cfg,
            std::slice::from_ref(&dir),
            "match",
            &["txt".into()],
            64,
            Duration::from_secs(5),
            &AtomicBool::new(false),
        )
        .unwrap();
        #[cfg(windows)]
        {
            let payload: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&captured_stdin).unwrap()).unwrap();
            assert_eq!(payload["version"], 1);
            assert_eq!(payload["query"], "match");
            assert_eq!(payload["regex"], false);
            assert_eq!(payload["case_sensitive"], false);
            assert_eq!(payload["extensions"], serde_json::json!(["txt"]));
        }
        assert!(result.complete);
        assert_eq!(result.paths, vec![hit]);

        // Structured JSON error on exit status 0 must still fail cleanly.
        #[cfg(windows)]
        let err_cfg = {
            let err_file = dir.join("err-response.json");
            std::fs::write(
                &err_file,
                r#"{"error":{"code":"daemon_offline","message":"arke not running"}}"#,
            )
            .unwrap();
            write_test_script(
                &dir,
                "json_error",
                &format!("type \"{}\"", err_file.display()),
            )
        };
        #[cfg(unix)]
        let err_cfg = write_test_script(
            &dir,
            "json_error",
            "cat >/dev/null\nprintf '{\"error\":{\"code\":\"daemon_offline\",\"message\":\"arke not running\"}}\\n'",
        );
        let err = query(
            &err_cfg,
            std::slice::from_ref(&dir),
            "match",
            &[],
            64,
            Duration::from_secs(5),
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert!(err.contains("daemon_offline"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_timeout_and_terminates_slow_command() {
        let dir = test_temp_dir("timeout");
        #[cfg(windows)]
        let cfg = write_test_script(&dir, "slow", "ping -n 11 127.0.0.1 >nul");
        #[cfg(unix)]
        let cfg = write_test_script(&dir, "slow", "sleep 10");

        let started = Instant::now();
        let err = query(
            &cfg,
            std::slice::from_ref(&dir),
            "anything",
            &[],
            10,
            Duration::from_millis(250),
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert!(
            err.contains("timed out")
                || err.contains("超时")
                || err.contains("タイムアウト")
                || err.contains("시간이 초과"),
            "expected timeout error, got: {err}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "slow external command was not terminated promptly"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
