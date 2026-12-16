# AGENTS — StagePlayer

演出 / 晚会现场播放器：主控操作，输出窗口投到投影仪或副屏。  
技术栈：**Tauri 2 + Rust**，前端 **原生 HTML/CSS/JS**（无框架、无打包）。主平台 Windows。

用户手册见 [README.md](README.md)。模块拆分进度见 [docs/MODULE_SPLIT.md](docs/MODULE_SPLIT.md)。

## 读码顺序（省 token）

1. 本文件  
2. [docs/AI_MAP.md](docs/AI_MAP.md)（文件 → 职责）  
3. 改相关文件时再看 [docs/AI_CHANGELOG_HINTS.md](docs/AI_CHANGELOG_HINTS.md)  
4. **只打开任务相关源码**；需要拆分细节时再读 `MODULE_SPLIT.md`

**禁止默认通读**：整份 README 功能详解、`src/css/app.css`、`src/data/bible-*.json`、整目录无目的 Glob。

## 改码约定

- UI 文案用中文；注释可中英混排，与邻近文件一致  
- 不随意加 npm / Cargo 依赖；前端保持无框架  
- `program.js` / `audio.js` / `transcribe.js` 不宜再堆功能 → 新能力落子模块（见 MODULE_SPLIT）  
- 跨模块解耦用 `sp-bus.js`（`emitBus` / `on`），避免循环 import  
- 未经用户明确要求：**不要 commit / push**  
- 大改后按需跑：相关 `scripts/test-*.mjs|py`、`cargo test --manifest-path src-tauri/Cargo.toml`

## 高频入口（先开这些）

| 文件 | 何时开 |
|------|--------|
| `src/js/boot.js` | 启动、存档恢复时机 |
| `src/js/main.js` | 页签、快捷键、模块 init |
| `src/js/program.js` | 节目单宿主 / 列表 / 导入加入 |
| `src/js/program-activate.js` | 激活、下一条、播放按钮 |
| `src/js/output-main.js` | 推屏、冻结、黑屏、预览 |
| `src/js/output-core.js` | 载荷渲染（主控预览与输出窗共用） |
| `src/js/store-sync.js` | localStorage ⇄ `store.json` |
| `src/js/sp-bus.js` | 前端事件总线 |
| `src-tauri/src/lib.rs` | 注册 Tauri commands |
| `src-tauri/src/store.rs` | 磁盘持久化 |

## 按任务跳转

| 任务 | 先看 |
|------|------|
| 节目单走台 / 激活 | `program-activate.js`, `program.js` |
| 节目单搜索 / 定位 | `program-search.js`, `program.js` |
| 定时开播 / 开场页 | `program-cue.js`, `program-lobby.js` |
| 每周聚会筹备 | `service-plan.js`, `service-flow.js` |
| 投屏 / 输出窗 | `output-main.js`, `output-core.js`, `output.js`, `output.rs` |
| 存档 / 丢数据 | `store-sync.js`, `store.rs` |
| 音频播放 / 曲库 | `audio.js` + `audio-*.js`, `audio.rs`, `audio_pack.rs` |
| 视频 | `video.js`, `media_server.rs`, `video_compat.rs` |
| PPT / PDF 文稿 | `ppt.js`, `pdf.js`, `document-thumbs.js`, `pptx.rs` |
| 敬拜 PPT → 歌词 | `ppt-lyrics-import.js`, `pptx.rs`, `ppt_legacy_text.rs` |
| 歌词投屏 / 跟词 | `lyrics-show.js`, `lyrics-layout.js`, `lyric_follow.rs` |
| 圣经 | `bible-page.js`, `bible-quick.js`, `program-bible.js`, `song_bible_db.rs` |
| 转写 / AI 总结 | `transcribe*.js`, `transcribe.rs`, `llm.rs` |
| Pad 遥控 | `remote-main.js`, `remote-preview.js`, `remote.rs` |
| 双机 LAN / 绿幕字幕 | `lan-sync.js`, `lan-caption.js`, `chroma-format.js`, `lan_sync.rs` |
| 本地诗歌库 / 歌谱库 | `song_bible_db.rs`, `score_library.rs`, `score-search-ui.js` |
| 演前自检 / 找回素材 | `preshow-check.js`, `program-relink.js` |
| 功能开关 / 精简界面 | `features.js` |
| 版本号 / 发布 | `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` |

## 不要塞进上下文

- 整份 README「功能详解」与 FAQ（用人读；AI 用本目录地图）  
- 整份 `app.css` / 主题生成大文件  
- 圣经全文 JSON、大型测试夹具、`node_modules`、`target/`  
- 无任务相关的整模块通读（例如改转写时不要读完所有 `program-*.js`）
