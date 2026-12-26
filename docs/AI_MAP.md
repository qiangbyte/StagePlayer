# AI 文件地图

文件 → 一句话职责。拆分路线与总线事件详见 [MODULE_SPLIT.md](MODULE_SPLIT.md)。入口约定见根目录 [AGENTS.md](../AGENTS.md)。

## 依赖示意

```mermaid
flowchart LR
  boot[boot.js] --> workspace[workspace.js + Vue / Pinia] --> main[main.js]
  main --> modules[program_audio_ppt_pdf]
  modules --> output[output-main.js]
  output --> bus[stage-bus.js] --> mixer[stage.rs] --> outWin[output.html]
  main --> storeSync[store-sync.js]
  storeSync --> storeRs[store.rs]
  modules --> invoke[Tauri_invoke]
  invoke --> rust[src-tauri]
```

## 数据落盘（压缩）

| 内容 | 位置 |
|------|------|
| 主数据 | 安装旁 `data/stage.db`（不可写则 `%APPDATA%\com.stageplayer.app\stage.db`） |
| 本地歌谱库 | `data/score-library/`：`songs.db`、`scores.db`、`images/`（不进 git） |
| 备份 | `data/backups/`（约 10 分钟轮转） |
| AI Key | `%APPDATA%\com.stageplayer.app\ai.json`（不进导出） |
| 转写正文 | `data/transcribe/<id>.txt`（store 只存索引） |
| 日志 | `data/logs/app-YYYY-MM-DD.log` |

运行时先写 localStorage，约 0.8s 合并落盘（`store-sync.js` → `store.rs`）。

## 前后端通信（要点）

- 前端：`util.js` 的 `invoke` / `listen`  
- 主控启动订阅 `stage:state` 再用 `stage_read` 恢复。桌面端由 Rust 独占 PVW、PGM、冻结、黑屏和切出状态。
- `stage_apply` 检查指令编号、期望版本和发起时间（最多 3 秒，允许时钟超前 500 毫秒）。切出、撤回和视频操作还需匹配预监版本。冲突返回快照，取消依赖该指令的队列，不自动重放。
- 单独的 `preview` 只更新 PVW。默认模式换页或解冻附带 `take: "auto"`，手动模式只接受 `none`（直切）和 `smooth`（转场）。视频控制指定 `pvw` 或 `pgm`。换源和撤回更新 `selection_revision`，预监视频编辑也会推进 `preview_revision`，旧切出不可重用。
- `sp:output-changed` 供主控预监使用，局域网只监听直播帧 `sp:output-pushed` 和黑屏变化。重连与补发从 PGM 取内容。
- `output:set` 只向输出窗发送 PGM、遮罩和视频控制。输出窗用 `stage:applied` 回报版本和帧号，原生视频用 `video_frame` 按总线拉取最新帧和时钟，WebView 兼容路径用 `output:video-time`。
- 前端总线：`sp-bus.js`（事件表见 MODULE_SPLIT）  
- 新 command：改 `lib.rs` `generate_handler!` + `permissions/app.toml`（见 AI_CHANGELOG_HINTS）

---

## 前端 `src/js/`

下表保留运行时路径。已迁移模块以根目录 `core/` 下的同名 `.ts` 文件为源码，包括总线、节目单存储、util、store-sync、service-plan、service-prayer、native-video 和 screens 等。修改后运行 `npm run core:build`，详见 [TS_MIGRATION_PROGRESS.md](TS_MIGRATION_PROGRESS.md)。

### 启动 / 壳

| 文件 | 职责 |
|------|------|
| `boot.js` | 先 hydrate 存档再加载 main |
| `main.js` | 快捷键、各模块 init、输出控制 |
| `workspace.js` | 挂载 Vue、页签、分栏、原生回退、`sp:module-change` |
| 仓库根目录 `ui/` | Vue 主控导航、布局面板、输出按钮、Pinia 状态，Vite 编译到 `src/generated/` |
| `ui/actions.ts`、`ui/QuickFind.vue` | 主控操作接口、Ctrl+K 跨模块查找。定位只调用 revealProgramItem |
| `program-start.js`、`ui/ProgramStart.vue` | 节目单空白页及原生回退，使用无 Shadow DOM 的 Vue 自定义元素 |
| `util.js` | invoke/listen、LS、toast、选文件等工具 |
| `sp-bus.js` | 轻量事件总线 |
| `store-sync.js` | LS ⇄ SQLite 增量补丁及恢复 |
| `features.js` | 模块/按钮按需隐藏（不删数据） |
| `theme.js` | 界面主题 |
| `undo.js` | 撤销条 |
| `ui-dialog.js` | 确认框等 |
| `timers.js` | 定时器 |
| `updater.js` | 在线更新 UI |
| `venue.js` | 场地方案（显示器/适配/声卡等） |
| `ctx-menu.js` | 右键菜单 |
| `list-drag.js` | 列表拖拽排序 |
| `notice.js` | 大屏临时通知条 |
| `notice-plugins.js` | 通知草稿插件加载、授权、应用和卸载，见 [STAGE7](STAGE7.md) |
| `stage-notes.js` | 演出备忘 |
| `ai-settings.js` | AI 设置面板 |
| `prompt-templates.js` | 提示词模板 |
| `markdown.js` | 总结安全 Markdown 渲染 |

### 节目单

| 文件 | 职责 |
|------|------|
| `program.js` | 宿主：列表、导入加入、筛选、多选 |
| `program-activate.js` | activate / go / step / 播放按钮 |
| `program-card-actions.js`, `../css/program-card-actions.css` | 节目卡片操作菜单、防连点、移动和播放反馈 |
| `program-outline.js` | 左侧整组目录、播放页码跟随、预选、整组操作与调序 |
| `program-store.js` | 条目规范化、旧正文引用恢复 |
| `program-persistence.js` | 场次与正文一起写入缓存，失败重试 |
| `program-io.js` | 单场导出/导入 `.json`；整场包桥接 |
| `program-thumbs.js` | 网格缩略图 LRU |
| `program-tick.js` | 剩余时间 LED、走台计时 |
| `program-seek-ui.js` | 顶栏/卡片进度条 |
| `program-audio-dock.js` | 背景音乐坞、音画分离 |
| `program-live-preview.js` | 网格视频静音跟播 |
| `program-cue.js` | 定时开播 |
| `program-lobby.js` | 开场倒计时页 |
| `program-standby.js` | 预选（不改当前播放） |
| `program-search.js` | 节目单筛选、定位、预选 |
| `program-bible.js` | 经文加入面板 |
| `program-blank.js` | 空白歌词页加入 |
| `program-bridge.js` | 他模块→节目单桥（防循环 import） |
| `program-audit.js` | 歌词卡快照核对 |
| `program-relink.js` | 找回素材（只改本场路径） |
| `service-plan.js` | 每周聚会环节定义与复用算法 |
| `service-flow.js` | 聚会筹备 UI / 流程 |
| `service-batch.js`, `service-drafts.js` | 批量识别、敬拜校对、筹备草稿 |
| `stage-room.js`, `../css/service-console.css` | 节目单操作模式、现场预选定位、插播翻页与应急回退 |
| `stage-song.js` | 临时诗歌搜索、异步读取与分段预览，确认后交给现场模式插播 |
| `program-document-review.js` / `program-picture-review.js` / `program-custom-pages.js` | 文稿换版核对、穿插页对照、PDF 唯一画面匹配 |
| `show-desk.js` / `show-records.js` | 演出管理、版本、走台记录与响度设置 |
| `show-readiness.js` | 预读队列、异常退出后恢复预选 |
| `settings-search.js` | 设置搜索与定位 |
| `show-warmup.js` | 全场离屏素材检查与预加载 |
| `show-plan.js` | 演出时间轴相关 |
| `preshow-check.js` | 演前自检 |

### 音频 / 视频

| 文件 | 职责 |
|------|------|
| `audio.js` | 音频模块宿主 |
| `audio-dispatch.js` | 独立音频经 stage_apply 串行调度，按会话过滤结束事件 |
| `native-video.js` | 主控与输出窗按需读取原生帧，输出窗仅可读取 PGM |
| `audio-transport.js` | 音量、渐起渐弱 |
| `audio-list-ui.js` | 卡片列表渲染 |
| `audio-list-actions.js` | 高亮、右键、拖拽、单击 |
| `audio-wave.js` / `audio-wave-ui.js` | 波形数据 / 绘制 |
| `audio-meters.js` | 电平 |
| `audio-stem-ui.js` | 人声分离 UI |
| `karaoke.js` | 消除人声导出 UI |
| `video.js` | 视频页选片预览 |
| `media-library.js` | 左目录·中列表共用壳 |
| `media-vault.js` | 导入文件复制进应用数据目录 |
| `media-index.js` | path 索引（hash/时长/存在性） |
| `media-bg-picker.js` | 背景素材选择 |

### 文稿 / 页编辑

| 文件 | 职责 |
|------|------|
| `ppt.js` | PPT 模块 |
| `pdf.js` | PDF 模块（pdf.js） |
| `pdf-text.js` | PDF 文字层 |
| `document-thumbs.js` | 文稿网格视口挂载 |
| `slide-render.js` | PPT slide → HTML |
| `page-edit.js` | 单页叠字/字段编辑 |
| `page-overrides.js` | 按 path#page 覆盖（不改源文件） |
| `ppt-lyrics-import.js` | 敬拜 PPT → 歌词库 |
| `pect-import.js` | `.pect` → 歌词库 |

### 歌词 / 圣经 / 歌谱

| 文件 | 职责 |
|------|------|
| `lyrics.js` | 同名 lrc/txt 解析 |
| `lyrics-show.js` | 歌词库 + 投屏控制 |
| `lyrics-show-render.js` | 段落解析 + 扩展屏渲染 |
| `lyrics-layout.js` | 主控歌词排版 |
| `lyrics-io.js` | 歌词库导入导出 |
| `chroma-format.js` | 绿幕字幕行格式化 |
| `jianpu.js` | 简谱对齐与渲染 |
| `bible-page.js` | 经文投屏分页 |
| `bible-quick.js` | 全局圣经快插 |
| `bible-data.js` | 经文数据加载 |
| `blank-page.js` | 空白歌曲页渲染 |
| `song-db-ui.js` | 离线诗歌库检索/导入 |
| `song-order.js` | 曲序相关 |
| `score-search-ui.js` | 搜歌谱 + AI 识词 |
| `score-cache.js` | 识谱本地缓存 |
| `score-lyrics-format.js` | 歌谱歌词格式 |

### 输出 / 遥控 / 联动

| 文件 | 职责 |
|------|------|
| `stage-bus.js` | 串行提交画面指令、订阅 Rust 快照、预监切出控件、输出回执 |
| `stage-rehearsal.js` | 无 Tauri 的浏览器演练模拟，桌面端不加载 |
| `output-main.js` | 推屏、预览、冻结/黑屏、`sp:output-pushed` |
| `output-core.js` | 载荷渲染核心 |
| `output.js` | 输出窗口入口 |
| `video-mix.js`、`screen-runtime.js` | WebGL2 视频字幕混合、每窗尺寸与性能降级，见 [STAGE6](STAGE6.md) |
| `screens.js`、`prompt.js`、`../prompt.html` | 主控多屏设置、定向文字提词与独立提词窗 |
| `captions.js` | 听写实时字幕覆盖 |
| `countdown-render.js` | 倒计时画面 |
| `remote-main.js` | Pad 遥控主控侧 |
| `remote-preview.js` | 输出舞台 JPEG 监看 |
| `lan-sync.js` | 双机联动 / 绿幕跟随 |
| `lan-caption.js` | 从机字幕回传 / 主控预览 / 就绪数 |

### 转写 / 讲话 / 声压

| 文件 | 职责 |
|------|------|
| `transcribe.js` | 转写宿主 / 记录持久化 |
| `transcribe-jobs.js` | 转写流水线 |
| `transcribe-ai.js` | 总结/精修/校对 |
| `transcribe-ui.js` | 列表与总结视图 |
| `transcribe-feedback.js` | AI 流式进度条 |
| `talk-notes.js` | 讲话记录 |
| `spl.js` | 声压计 UI |

### 页面

| 文件 | 职责 |
|------|------|
| `src/index.html` | 主控 |
| `src/output.html` | 输出窗 |
| `src/css/app.css` | 样式（勿整文件塞上下文） |

---

## 后端 `src-tauri/src/`

### 壳 / 存档 / 日志

| 文件 | 职责 |
|------|------|
| `lib.rs` | 模块挂载 + `generate_handler!` |
| `main.rs` | 进程入口 |
| `worker.rs`、`worker_ipc.rs` | 独立波形分析和插件宿主、管道协议、超时与重启 |
| `plugins.rs` | 插件清单、权限、主控命令与通知操作 |
| `store.rs` | 存档命令、迁移、恢复、转写正文文件 |
| `stage.rs` | Rust 画面状态与输出窗口定向事件 |
| `store/db.rs` | stage.db 表、迁移、版本校验、备份与导出 |
| `store/disk.rs` | 原子写入、快照、备份轮转 |
| `main_window.rs`、`main_window/geometry.rs` | 主窗口尺寸与多屏定位 |
| `logger.rs` | 日志落盘 |
| `dialog.rs` | 文件选择对话框 |
| `updater.rs` | 在线更新 |

### 输出 / 媒体 IO

| 文件 | 职责 |
|------|------|
| `output.rs` | 主输出与提词窗创建/独立定位/全屏/显示器 |
| `fileio.rs` | 导入、缩略图、路径、读写演出文件 |
| `media_server.rs` | 本机 HTTP Range 流媒体 |
| `media_compare.rs` | 媒体指纹比对（找回/去重辅助） |
| `native_video.rs` | 独立 PVW、PGM 解码线程，FFmpeg 图像和 PCM 管道，rodio 输出视频声音 |
| `video_compat.rs` | ffmpeg 转可播缓存 |
| `show_pack.rs` | 整场 `.spshow` 打包 |

### 音频

| 文件 | 职责 |
|------|------|
| `audio.rs` | rodio 直播音频、静音预监时钟、音频编辑和单曲循环 |
| `audio_decode.rs` | Symphonia 解码 |
| `audio_pack.rs` | `.spaudio` 曲库包 |
| `wave.rs` | 波形/频谱 |
| `karaoke.rs` | 人声消除导出 |
| `stem.rs` | HTDemucs 伴奏分离 |
| `sysvol.rs` | 软件当前输出设备的系统音量 |
| `spl.rs` | 声压级采集 |

### PPT / 歌谱 / 文稿

| 文件 | 职责 |
|------|------|
| `pptx.rs` | PPTX 解析 |
| `ppt_legacy_text.rs` | 老版 PPT 内嵌 Unicode 文本 |
| `pptx_export.rs` | 生成敬拜 PPTX |
| `pect.rs` | `.pect` 导入 |
| `ebook.rs` | TXT/EPUB/MOBI → 纯文本 |
| `ocr.rs` | Windows OCR |
| `score_search.rs` | 搜歌谱 API + 识词 |
| `score_library.rs` | 本地歌谱库（优先于在线搜谱） |
| `song_bible_db.rs` | songs.db / 圣经 db（内存检索歌名歌词） |

### ASR / LLM / 遥控

| 文件 | 职责 |
|------|------|
| `transcribe.rs` | SenseVoice 转写 |
| `lyric_follow.rs` | 语音跟词 |
| `lyric_engine.rs` | 歌词模糊匹配翻行 |
| `lyric_follow_replay.rs` | 跟词回放测试 |
| `dictation_polish.rs` | 讲话定稿精修 |
| `llm.rs` | DeepSeek/千问等总结精修 |
| `remote.rs` | Pad HTTP/WebSocket |
| `lan_sync.rs` | 局域网双机同步 / 字幕回传 |
