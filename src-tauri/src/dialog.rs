use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, FilePath};

/// 打开文件选择对话框（在 blocking 线程执行，避免 async 命令死锁）
#[tauri::command]
pub async fn pick_files(
    app: AppHandle,
    title: String,
    extensions: Vec<String>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file().set_title(&title);
        if !extensions.is_empty() {
            let exts: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
            builder = builder.add_filter("文件", &exts);
        }
        let files = builder.blocking_pick_files();
        Ok(files
            .unwrap_or_default()
            .into_iter()
            .filter_map(file_path_to_string)
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn file_path_to_string(f: FilePath) -> Option<String> {
    match f.into_path() {
        Ok(p) => Some(p.to_string_lossy().into_owned()),
        Err(_) => None,
    }
}

#[derive(serde::Serialize)]
pub struct ProgramFolder {
    root: String,
    files: Vec<String>,
    versions: Vec<String>,
    skipped: usize,
}

fn scan_program_folder(root: std::path::PathBuf, recursive: bool) -> Result<ProgramFolder, String> {
    let mut result = ProgramFolder {
        root: root.to_string_lossy().into_owned(),
        files: Vec::new(),
        versions: Vec::new(),
        skipped: 0,
    };
    let mut stack = vec![root.clone()];
    let mut visited = 0;
    while let Some(dir) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if dir == root => return Err(format!("无法读取目录：{e}")),
            Err(_) => {
                result.skipped += 1;
                continue;
            }
        };
        for entry in entries {
            visited += 1;
            if visited > 20000 {
                return Err("目录过大，请选择更具体的素材目录".into());
            }
            let Ok(entry) = entry else {
                result.skipped += 1;
                continue;
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') || name.starts_with("~$") {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                result.skipped += 1;
                continue;
            };
            if meta.is_symlink() {
                continue;
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                // 不进入隐藏、系统或重解析目录（如联接点）。
                if meta.file_attributes() & 0x406 != 0 {
                    continue;
                }
            }
            if meta.is_dir() && recursive {
                stack.push(entry.path());
            } else if meta.is_file() {
                let modified = meta.modified().ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos()).unwrap_or_default();
                result.versions.push(format!("{}-{modified}", meta.len()));
                result
                    .files
                    .push(entry.path().to_string_lossy().into_owned());
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn refresh_program_folder(root: String, recursive: bool) -> Result<ProgramFolder, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = std::path::PathBuf::from(root);
        if !root.is_absolute() {
            return Err("请选择完整的素材目录".into());
        }
        scan_program_folder(root, recursive)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_program_folder(
    app: AppHandle,
    recursive: bool,
) -> Result<Option<ProgramFolder>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let folder = app
            .dialog()
            .file()
            .set_title("选择聚会或活动素材文件夹")
            .blocking_pick_folder();
        let Some(folder) = folder else {
            return Ok(None);
        };
        let root = folder.into_path().map_err(|e| e.to_string())?;
        scan_program_folder(root, recursive).map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod folder_tests {
    use super::*;
    #[test]
    fn folder_scope_and_office_temporary_files() {
        let root = std::env::temp_dir().join(format!("sp-folder-test-{}", std::process::id()));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        for file in ["intro.pdf", "~$draft.pptx", "sub/01.mp3"] {
            std::fs::write(root.join(file), []).unwrap();
        }
        assert_eq!(
            scan_program_folder(root.clone(), false)
                .unwrap()
                .files
                .len(),
            1
        );
        let before = scan_program_folder(root.clone(), true).unwrap();
        assert_eq!(before.files.len(), 2);
        assert_eq!(before.versions.len(), 2);
        std::fs::write(root.join("intro.pdf"), b"updated").unwrap();
        let after = scan_program_folder(root.clone(), true).unwrap();
        let version = |folder: &ProgramFolder| {
            let i = folder.files.iter().position(|p| p.ends_with("intro.pdf")).unwrap();
            folder.versions[i].clone()
        };
        assert_ne!(version(&before), version(&after));
        std::fs::remove_dir_all(root).unwrap();
    }
}
