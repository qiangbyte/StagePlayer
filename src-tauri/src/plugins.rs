// 仅允许数据描述的文本操作。清单不含可执行路径、脚本或 Tauri 命令。
use crate::worker::Job;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    id: String,
    name: String,
    version: String,
    api: u32,
    capabilities: Vec<String>,
    permissions: Vec<String>,
    steps: Vec<Step>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Step {
    Draft {},
    Trim {},
    Prefix { text: String },
    Suffix { text: String },
    Replace { from: String, to: String },
}

#[derive(Serialize)]
pub struct Info {
    id: String,
    name: String,
    version: String,
    reads: bool,
}

fn check_text(text: &str) -> Result<(), String> {
    if text.encode_utf16().count() > 120 || text.chars().any(char::is_control) {
        return Err("通知应为单行，最多 120 字符".into());
    }
    Ok(())
}

impl Manifest {
    fn info(&self) -> Info {
        Info {
            id: self.id.clone(),
            name: self.name.clone(),
            version: self.version.clone(),
            reads: !self.permissions.is_empty(),
        }
    }

    fn validate(&self) -> Result<(), String> {
        if self.api != 1 {
            return Err("插件 API 版本不兼容，仅支持 1".into());
        }
        if self.id.is_empty()
            || self.id.len() > 64
            || !self
                .id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            || self.name.trim().is_empty()
            || self.name.chars().count() > 40
            || self.name.chars().any(char::is_control)
            || self.version.split('.').count() != 3
            || !self
                .version
                .split('.')
                .all(|s| s.parse::<u32>().is_ok_and(|n| n.to_string() == s))
        {
            return Err("插件标识、名称或版本格式错误".into());
        }
        if self.capabilities != ["notice.format"] {
            return Err("仅支持通知格式化能力".into());
        }
        let reads = matches!(self.steps.first(), Some(Step::Draft {}));
        if (reads && self.permissions != ["notice.read"])
            || (!reads && !self.permissions.is_empty())
        {
            return Err("权限与插件操作不匹配".into());
        }
        if !(1..=16).contains(&self.steps.len()) {
            return Err("插件应有 1 至 16 个步骤".into());
        }
        for (i, step) in self.steps.iter().enumerate() {
            match step {
                Step::Draft {} if i != 0 => return Err("读取草稿只能作为第一步".into()),
                Step::Replace { from, to } => {
                    if from.is_empty() {
                        return Err("替换目标不能为空".into());
                    }
                    check_text(from)?;
                    check_text(to)?;
                }
                Step::Prefix { text } | Step::Suffix { text } => check_text(text)?,
                _ => {}
            }
        }
        Ok(())
    }

    pub fn render(&self, draft: Option<String>) -> Result<String, String> {
        self.validate()?;
        if self.permissions.is_empty() != draft.is_none() {
            return Err("草稿授权不匹配".into());
        }
        let mut text = draft.unwrap_or_default();
        check_text(&text)?;
        for step in &self.steps {
            match step {
                Step::Draft {} => {}
                Step::Trim {} => text = text.trim().to_owned(),
                Step::Prefix { text: s } => text.insert_str(0, s),
                Step::Suffix { text: s } => text.push_str(s),
                Step::Replace { from, to } => text = text.replace(from, to),
            }
            check_text(&text)?;
        }
        if text.trim().is_empty() {
            return Err("插件未生成通知".into());
        }
        Ok(text)
    }
}

#[derive(Default)]
pub struct Registry(Mutex<BTreeMap<String, Arc<Manifest>>>);

impl Registry {
    fn load(&self, source: &str, allow_read: bool) -> Result<Info, String> {
        if source.len() > 16384 {
            return Err("清单超过 16 KiB".into());
        }
        let plugin: Manifest =
            serde_json::from_str(source).map_err(|e| format!("插件清单无效：{e}"))?;
        plugin.validate()?;
        let info = plugin.info();
        if info.reads && !allow_read {
            return Err("请先授权读取通知草稿".into());
        }
        let mut plugins = self.0.lock();
        if plugins.contains_key(&plugin.id) {
            return Err("同名插件已加载，请先卸载".into());
        }
        if plugins.len() >= 16 {
            return Err("已加载 16 个插件".into());
        }
        plugins.insert(plugin.id.clone(), Arc::new(plugin));
        Ok(info)
    }
    fn unload(&self, id: &str) -> Result<(), String> {
        self.0
            .lock()
            .remove(id)
            .map(|_| ())
            .ok_or_else(|| "插件未加载".into())
    }
    fn get(&self, id: &str) -> Result<Arc<Manifest>, String> {
        self.0
            .lock()
            .get(id)
            .cloned()
            .ok_or_else(|| "插件未加载".into())
    }
}

fn main_only(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主控可管理插件".into());
    }
    Ok(())
}

#[tauri::command]
pub fn plugin_load(
    window: tauri::WebviewWindow,
    state: tauri::State<Registry>,
    source: String,
    allow_read: bool,
) -> Result<Info, String> {
    main_only(&window)?;
    state.load(&source, allow_read)
}
#[tauri::command]
pub fn plugin_list(
    window: tauri::WebviewWindow,
    state: tauri::State<Registry>,
) -> Result<Vec<Info>, String> {
    main_only(&window)?;
    Ok(state.0.lock().values().map(|p| p.info()).collect())
}
#[tauri::command]
pub fn plugin_unload(
    window: tauri::WebviewWindow,
    state: tauri::State<Registry>,
    id: String,
) -> Result<(), String> {
    main_only(&window)?;
    state.unload(&id)
}
#[tauri::command]
pub async fn plugin_apply(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Registry>,
    id: String,
    draft: Option<String>,
) -> Result<String, String> {
    main_only(&window)?;
    let plugin = state.get(&id)?;
    if plugin.permissions.is_empty() != draft.is_none() {
        return Err("草稿授权不匹配".into());
    }
    if let Some(s) = &draft {
        check_text(s)?;
    }
    let job = Job::Notice {
        plugin: (*plugin).clone(),
        draft,
    };
    let bytes = tauri::async_runtime::spawn_blocking(move || job.run())
        .await
        .map_err(|e| e.to_string())??;
    if !Arc::ptr_eq(&plugin, &state.get(&id)?) {
        return Err("插件已更换".into());
    }
    let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
    check_text(&text)?;
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    const SAMPLE: &str = include_str!("../../examples/plugins/notice.json");

    #[test]
    fn lifecycle_and_grants() {
        let reg = Registry::default();
        assert!(reg.load(SAMPLE, false).is_err());
        let info = reg.load(SAMPLE, true).unwrap();
        assert!(reg.load(SAMPLE, true).is_err());
        let old = reg.get(&info.id).unwrap();
        assert!(old.render(None).is_err());
        assert!(old.render(Some("😀".repeat(60))).is_err());
        reg.unload(&info.id).unwrap();
        assert!(reg.get(&info.id).is_err());
        reg.load(SAMPLE, true).unwrap();
        assert!(!Arc::ptr_eq(&old, &reg.get(&info.id).unwrap()));
    }

    #[test]
    fn incompatible_and_unknown_fields_denied() {
        for (key, value) in [
            ("api", json!(2)),
            ("version", json!("1.0")),
            ("permissions", json!(["disk"])),
            ("capabilities", json!(["stage.take"])),
            ("entry", json!("run")),
            ("steps", json!([{"op":"draft","extra":true}])),
            ("steps", json!([{"op":"exec"}])),
        ] {
            let mut p: Value = serde_json::from_str(SAMPLE).unwrap();
            p[key] = value;
            assert!(
                Registry::default().load(&p.to_string(), true).is_err(),
                "{key}"
            );
        }
    }

    #[test]
    fn preset_never_receives_draft() {
        let mut p: Value = serde_json::from_str(SAMPLE).unwrap();
        p["permissions"] = json!([]);
        p["steps"] = json!([{"op":"suffix","text":"欢迎"}]);
        let reg = Registry::default();
        let info = reg.load(&p.to_string(), false).unwrap();
        let plugin = reg.get(&info.id).unwrap();
        assert!(plugin.render(Some("私密".into())).is_err());
        assert_eq!(plugin.render(None).unwrap(), "欢迎");
    }
}
