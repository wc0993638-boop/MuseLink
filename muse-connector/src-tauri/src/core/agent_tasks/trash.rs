//! 跨平台安全移入操作系统回收站（零新增依赖）：
//! - 校验路径无重解析点（防符号链接/联接逃逸）；
//! - 移入前在同父目录重命名为人类可读名称（如 `MuseLink任务-<标题>-<task_id>`），方便在系统回收站辨认与还原；
//! - Windows 使用原生 `SHFileOperationW(FO_DELETE, FOF_ALLOWUNDO)`；
//! - macOS 移入 `~/.Trash`；Linux 遵循 FreeDesktop Trash 规范写入 `~/.local/share/Trash`。

use std::path::{Path, PathBuf};

use super::super::access::reject_reparse_ancestors;

/// 将受控任务目录安全移入操作系统回收站，返回在回收站中的可读名称。
pub(crate) fn move_task_dir_to_trash(
    task_dir: &Path,
    title: &str,
    task_id: &str,
) -> Result<String, String> {
    if !task_dir.exists() {
        return Ok(String::new());
    }
    reject_reparse_ancestors(task_dir).map_err(|e| format!("unsafe task directory: {e}"))?;
    let meta = std::fs::symlink_metadata(task_dir)
        .map_err(|e| format!("failed to inspect task directory: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("refusing to recycle symlink or non-directory".to_owned());
    }

    let parent = task_dir
        .parent()
        .ok_or_else(|| "invalid task directory parent".to_owned())?;
    let readable = build_readable_trash_name(title, task_id);
    let staged_path = unique_sibling_path(parent, &readable);

    std::fs::rename(task_dir, &staged_path)
        .map_err(|e| format!("failed to stage task folder before recycle: {e}"))?;

    if let Err(err) = send_to_os_trash(&staged_path) {
        // Best-effort rollback so the task folder is never stranded in a half-renamed state.
        let _ = std::fs::rename(&staged_path, task_dir);
        return Err(err);
    }

    Ok(staged_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&readable)
        .to_owned())
}

fn build_readable_trash_name(title: &str, task_id: &str) -> String {
    let clean_title: String = title
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .trim_matches('.')
        .chars()
        .take(40)
        .collect();
    if clean_title.is_empty() {
        format!("MuseLink-{task_id}")
    } else {
        format!("MuseLink-{clean_title}-{task_id}")
    }
}

fn unique_sibling_path(parent: &Path, base_name: &str) -> PathBuf {
    let first = parent.join(base_name);
    if !first.exists() {
        return first;
    }
    let stamp = chrono::Utc::now().timestamp_millis();
    parent.join(format!("{base_name}-{stamp}"))
}

#[cfg(windows)]
fn send_to_os_trash(path: &Path) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[repr(C)]
    #[allow(non_snake_case)]
    struct ShFileOpStructW {
        hwnd: *mut core::ffi::c_void,
        wFunc: u32,
        pFrom: *const u16,
        pTo: *const u16,
        fFlags: u16,
        fAnyOperationsAborted: i32,
        hNameMappings: *mut core::ffi::c_void,
        lpszProgressTitle: *const u16,
    }

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHFileOperationW(lpFileOp: *mut ShFileOpStructW) -> i32;
    }

    const FO_DELETE: u32 = 3;
    const FOF_SILENT: u16 = 0x0004;
    const FOF_NOCONFIRMATION: u16 = 0x0010;
    const FOF_ALLOWUNDO: u16 = 0x0040;
    const FOF_NOERRORUI: u16 = 0x0400;

    // SHFileOperationW requires a double-null-terminated UTF-16 string and rejects \\?\ verbatim prefix.
    let display = path.to_string_lossy();
    let trimmed = display.strip_prefix(r"\\?\").unwrap_or(&display);
    let mut wide: Vec<u16> = OsStr::new(trimmed).encode_wide().collect();
    wide.push(0);
    wide.push(0);

    let mut op = ShFileOpStructW {
        hwnd: core::ptr::null_mut(),
        wFunc: FO_DELETE,
        pFrom: wide.as_ptr(),
        pTo: core::ptr::null(),
        fFlags: FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI,
        fAnyOperationsAborted: 0,
        hNameMappings: core::ptr::null_mut(),
        lpszProgressTitle: core::ptr::null(),
    };

    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 || op.fAnyOperationsAborted != 0 {
        return Err(format!(
            "Windows Recycle Bin operation failed (code {code})"
        ));
    }
    if path.exists() {
        return Err("folder still exists after Recycle Bin operation".to_owned());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn send_to_os_trash(path: &Path) -> Result<(), String> {
    let home = dirs::home_dir().ok_or_else(|| "cannot resolve user home directory".to_owned())?;
    let trash_dir = home.join(".Trash");
    std::fs::create_dir_all(&trash_dir).map_err(|e| format!("failed to access ~/.Trash: {e}"))?;
    let base_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("MuseLink-task");
    let dest = unique_sibling_path(&trash_dir, base_name);
    std::fs::rename(path, &dest).map_err(|e| format!("failed to move task to Trash: {e}"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn send_to_os_trash(path: &Path) -> Result<(), String> {
    let data_home = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".local/share")))
        .ok_or_else(|| "cannot resolve XDG data directory".to_owned())?;
    let files_dir = data_home.join("Trash/files");
    let info_dir = data_home.join("Trash/info");
    std::fs::create_dir_all(&files_dir)
        .map_err(|e| format!("failed to prepare Trash/files: {e}"))?;
    std::fs::create_dir_all(&info_dir).map_err(|e| format!("failed to prepare Trash/info: {e}"))?;

    let base_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("MuseLink-task");
    let dest = unique_sibling_path(&files_dir, base_name);
    let final_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(base_name);
    let info_path = info_dir.join(format!("{final_name}.trashinfo"));
    let deletion_date = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S");
    let orig_path = path.to_string_lossy();
    let info_body = format!("[Trash Info]\nPath={orig_path}\nDeletionDate={deletion_date}\n");
    std::fs::write(&info_path, info_body)
        .map_err(|e| format!("failed to write .trashinfo: {e}"))?;
    if let Err(err) = std::fs::rename(path, &dest) {
        let _ = std::fs::remove_file(&info_path);
        return Err(format!("failed to move task to Trash: {err}"));
    }
    Ok(())
}
