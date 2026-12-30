# 模块拆分路线（program / audio / transcribe）

目标：把上帝模块拆成「状态 + 渲染 + 副作用」三层，通过 `sp-bus.js` 解耦。

原则：每抽一层保持行为不变；用 `sp-bus` / `bind*Host` 替代深层互相 import。  
软上限：`program.js` / `audio.js` / `transcribe.js` 单文件不宜再往里堆功能——新能力优先落子模块。

## 已落地

- `src/js/sp-bus.js`：轻量事件总线（`on` / `emitBus`；`emitBus` 同步桥到 DOM `CustomEvent`）
- `workspace.js` 模块切换发出 `sp:module-change`
- `program.js` 激活条目发出 `sp:program-activate`
- `media-index.js`：媒体存在性独立索引（减轻 LS 全能快照）
- `output-main.js` 推屏发出 `sp:output-pushed`（经 `emitBus`）

### program

| 文件 | 职责 |
|------|------|
| `program-tick.js` | 剩余时间 LED、走台计时落账 / 清除 |
| `program-live-preview.js` | 网格视频静音跟播（可视区才解码） |
| `program-activate.js` | activate / programGo / programStep / 播放按钮 |
| `program-cue.js` / `program-lobby.js` / … | 既有子模块（bindHost 注入） |
| `program-seek-ui.js` | 顶栏 + 卡片进度条（seek 状态 / 拖动 / 同步） |
| `program-audio-dock.js` | 背景音乐坞、漂浮播控、音画分离、播完策略 |
| `program-search.js` | 节目单筛选、结果定位与预选 |

### audio

| 文件 | 职责 |
|------|------|
| `audio-transport.js` | 引擎音量、渐起渐弱 |
| `audio-wave-ui.js` | 波形双层绘制 |
| `audio-wave.js` / `audio-meters.js` / `audio-stem-ui.js` | 既有解码 / 电平 / 人声分离 UI |
| `audio-list-ui.js` | 音频卡片列表 DOM 渲染 |
| `audio-list-actions.js` | 卡片高亮刷新、右键 / 拖拽 / 单击交互 |

### transcribe

| 文件 | 职责 |
|------|------|
| `transcribe-jobs.js` | 音频 / PDF / 文稿转写流水线 + 进度事件 |
| `transcribe-feedback.js` | AI 流式进度条（含 `fbIsActive` / `fbPeek`） |
| `transcribe-ui.js` | 记录列表与总结视图 DOM 渲染 |
| `transcribe-ai.js` | 总结 / 精修 / 校对引擎（`bindAiHost`） |

## 总线事件（`sp-bus`）

| 事件 | 发出方 | 用途 |
|------|--------|------|
| `sp:module-change` | `workspace.js` | 切模块 |
| `sp:program-activate` | `program.js` | 激活节目条目 |
| `sp:program-transport` | `program.js` | 现场插播优先处理翻页和播放。同步设置 `handled` 后不再执行节目单默认动作 |
| `sp:program-locate` | `program.js` | 现场模式按节目 ID 定位当前或预选卡片，不触发播放 |
| `sp:media-index-saved` | `media-index.js` | 媒体索引落盘 |
| `sp:media-note-changed` | `audio.js` | 音频备注变更（节目单同步） |
| `sp:screen-change` | `stage-bus.js` | 快照更新后刷新提词屏文字及黑幕 |
| `sp:stage-recovered` | `stage-bus.js` | 同步异常重试成功后重推当前直播画面 |
| `sp:audio-preview-closed` | `stage-bus.js` | 音频切出或撤回后恢复直播声道状态 |
| `sp:audio-list-invalidate` | `audio.js`（soft） | 列表 soft 高亮 / 全量重渲 |
| `sp:output-changed` | `output-main.js` | 主控预监内容，手动模式下不直接送到大屏或从机 |
| `sp:output-pushed` | `output-main.js` | 直播画面切出意图（LAN 等订阅），输出窗处理后另发 stage:applied 回执 |
| `sp:transcribe-job-progress` | `transcribe-jobs.js` | 转写任务进度 |
| `sp:transcribe-job-finished` | `transcribe-jobs.js` | 转写任务结束 |
| `sp:transcribe-ai-progress` | `transcribe-ai.js` | 总结 / 精修 / 校对进度 |
| `sp:transcribe-ai-busy` | `transcribe-ai.js` | AI 忙态 |
| `sp:transcribe-records-changed` | `transcribe.js` | 记录持久化 / 删除 |

## 下一步（建议 PR 粒度）

1. **transcribe**
   - `transcribe-proofread-ui.js`：校对 DOM / 试听播放器（引擎已在 `transcribe-ai.js`）
   - 阅读视图 / 章节导航继续外提
2. **audio**
   - 目录侧栏 / 过滤与库 CRUD 边界再收一刀
3. **program**
   - `syncAudioBar` 顶栏可并入 seek 或独立 transport-bar
   - 大纲拖拽 / 批量编排若继续膨胀再拆文件
4. **lyrics-show（当前全仓最大，~3,648 行）**
   - `lyrics-editor-ui.ts`：歌词编辑弹窗 / 段落编排 / 简谱编辑器 UI
   - `lyrics-follow-ui.ts`：语音跟词控制条与实时命中渲染
5. **总线**
   - 更多列表刷新改为只发 `sp:*-invalidate`，宿主单点订阅，继续瘦 `bind*Host` 袋子
6. **后端（按需减重）**
   - `llm.rs`（~2,694 行）：拆出 provider 客户端、提示词构造与流式解析子模块

原则不变：行为先稳住，再搬家。
