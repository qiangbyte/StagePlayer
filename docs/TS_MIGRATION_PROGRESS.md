# StagePlayer 前端 TypeScript 迁移

2026-12-18 · 基线 `6b47a7bc` · v0.2.0 · 第八批子批 A（起点 `d976d9e`）

## 范围

基线的 `src/js/` 有 119 个 JS 模块，第一批迁移 7 个，第二批迁移 6 个，第三批迁移 4 个，第四批迁移 26 个，第五批迁移 31 个，第六批迁移 15 个，第七批迁移 30 个。**累计 119/119（按文件数 100%），剩余 0 个。**这个比例不等于全仓语言占比或按行计算的类型覆盖率。原有 `ui/` 单独检查。没有启用全局 JS 检查。

### 第一批

| 新源码 | 已覆盖接口 | 主要回归脚本（scripts/） |
|---|---|---|
| core/sp-bus.ts | 事件名、负载、监听、取消、一次性订阅 | test-stage-dispatch.mjs、test-stage-buses.mjs |
| core/stage-rehearsal.ts | 浏览器 PVW/PGM、视频编辑和输出消息 | test-stage-dispatch.mjs |
| core/stage-bus.ts | Mixer、版本队列、IPC 请求与回执、控制面板绑定 | test-stage-dispatch.mjs、test-stage-buses.mjs |
| core/audio-dispatch.ts | 命令参数、总线、音频会话、来源和结束事件 | test-stage-media.mjs |
| core/notice-plugins.ts | 插件列表、加载授权、应用草稿、卸载及控件 | test-stage-plugins.mjs |
| core/program-store.ts | 旧条目、正文引用、场次和规范化结果 | test-service-plan.mjs |
| core/program-persistence.ts | 场次缓存组与重试接口 | test-store-recovery.mjs、test-stage-buses.mjs |

### 第二批

| 新源码 | 已覆盖接口 | 主要回归脚本（scripts/） |
|---|---|---|
| core/util.ts | 已迁移模块的 Tauri 命令和事件、选文件、提示、缓存与写钩子 | test-core-types.ts、test-store-recovery.mjs、test-stage-plugins.mjs |
| core/store-sync.ts | 旧版 JSON、数据库快照与补丁、启动恢复、缓存组回滚、重试和串行写盘 | test-store-recovery.mjs、test-stage-buses.mjs |
| core/service-plan.ts | 聚会环节元组、模板、同日场次、继承、旧草稿合并、筹备检查 | test-service-plan.mjs、test-lyrics-ui.py |
| core/service-prayer.ts | 默认主祷文节目行、图像与预览对话框 | test-service-plan.mjs、test-lyrics-ui.py |
| core/native-video.ts | 原生视频源、二进制拉帧、JPEG 前的 JSON 头、时钟回报与失败回报、呈现回调 | test-stage-media.mjs |
| core/screens.ts | 提词文本与定向消息、显示器选择、分辨率和运行统计 | test-stage-screens.mjs |

四份同名 JS 边界声明已由前四个实现替换。`core/program-store.ts` 补齐场次流程、经文、文稿页码、回应诗歌和空白页字段。`Frame` 按画面种类区分视频、文稿、歌词、经文、音频、图片、空白页、倒计时、开场页与黑屏/清屏。第二批保留扩展字段，PPT 内部结构、样式和叠加层在第三批细化。演练模块只收紧视频补丁类型。

### 第三批

| 新源码 | 已覆盖接口 | 主要回归脚本（scripts/） |
|---|---|---|
| core/output-core.ts | 按画面类型渲染与原地更新、PPT 位图及图文合成、PDF 和图片叠字、歌词背景与样式、视频切换与时钟 | test-stage-buses.mjs、test-stage-media.mjs、test-document-grid.py |
| core/output.ts | 输出窗完整画面与仅控制消息、版本和帧号回执、首帧呈现、多屏统计、配置、通知及字幕 | test-stage-buses.mjs、test-stage-screens.mjs |
| core/output-main.ts | 预览和直播、推屏确认、冻结与黑屏、原生与 WebView 视频回报、控制动作与参数 | test-stage-dispatch.mjs、test-stage-media.mjs、test-lyrics-ui.py |
| core/program-io.ts | 单场 JSON、整场包、.pect、素材引用、找回后的歌词背景和单页覆盖合并 | test-recent-features.mjs、test-program-relink.mjs、test-lyrics-ui.py |

`core/render.d.ts` 定义渲染选项、文稿、叠字、歌词样式和输出事件。输出端复用 `NativeReport`、原生呈现回调与 `ScreenStats`，区分 Rust 发给输出窗的精简视频控制与主控提交的完整指令。当时为渲染器和导入工具提供的过渡声明已由实现替换。

导入沿用旧格式检查，允许 `StoredEvent` 和 `StoredItem` 缺少字段，保留扩展数据、旧正文引用恢复、逐条规范化和重新生成 ID。导入成功返回带 ID 的 `ProgramEvent`，失败或取消返回 null。未增加文件格式限制或修改真实存档。

`core/stage.d.ts` 对应 Rust 的 stage.rs 和 audio.rs，`core/events.d.ts` 定义总线负载。`core/environment.d.ts` 描述窗口桥接接口。严格模式、声明文件检查已开启，迁移源码无显式 any。扩展字段和模拟调用的未知返回值使用 unknown。声明不会在运行时验证外部数据，旧 JS 调用方仍可能传入错误值。静音预监续播和插播返回画面识别保留现状。

### 第四批

下表均为 `core/<模块名>.ts`，按编译后的运行时模块计数。声明文件不计入迁移数量。

| 范围 | 模块 | 类型覆盖 |
|---|---|---|
| 节目单与走台 | program、program-activate、program-bridge、program-start | 子模块宿主回调、导入和插入结果、选中与批量操作、激活序号、取消、过期判定和输出确认 |
| 检查与导入 | program-audit、show-warmup、import-progress | 素材引用、缺失项与预检结果、异步进度、确认框返回值 |
| 音视频 | audio-transport、audio-wave、video-mix | 推子与渐变、原生波形二进制缓冲区、WebAudio 回退、WebGL2 视频和字幕纹理 |
| 遥控与 LAN | remote-preview、chroma-format | 预览采集与版本、JPEG 发布、歌词分段和经文字幕 |
| 文稿 | document-thumbs、slide-render、page-overrides | 缩略图任务取消、PPT 位图与合成页、单页覆盖读写和叠字 |
| 歌词和歌谱 | pect-import、song-order、score-cache | 诗歌演示文稿解析、段落顺序、歌谱缓存 |
| 多屏与提词 | screen-runtime、prompt | 分辨率、帧率和丢帧采样、提词消息 |
| 聚会、转写和媒体库 | service-drafts、transcribe-ui、media-vault | 聚会草稿、转写列表和总结视图、复制、库统计与清理命令 |
| 通用 UI | theme、undo、ctx-menu | 主题选择、撤销栈、菜单项与键盘及指针事件 |

原有 6 份同名声明由实现替换。该阶段用同名声明衔接尚未迁移的调用。节目单子模块使用 `Pick<Host, …>` 约束各自接收的回调。旧场次字段和外部缓存仍按原逻辑读取，DOM 与存储边界的类型断言不提供运行时校验。

### 第五批子批

本次完成音视频控制、Pad 遥控、LAN、节目单子模块与预检，以及这些模块直接使用的歌词读取、媒体库、索引和场地方案。表中每项对应 `core/<模块名>.ts`，编译后仍从 `src/js/<模块名>.js` 加载。

| 范围 | 模块 |
|---|---|
| 音视频控制、遥控与 LAN（10） | audio、video、audio-list-actions、audio-list-ui、audio-meters、audio-stem-ui、audio-wave-ui、remote-main、lan-sync、lan-caption |
| 节目单子模块及预检（17） | program-audio-dock、program-bible、program-blank、program-card-actions、program-cue、program-live-preview、program-lobby、program-outline、program-relink、program-search、program-seek-ui、program-standby、program-thumbs、program-tick、show-plan、preshow-check、list-drag |
| 文稿、空白页、歌词与圣经（1） | lyrics |
| 媒体库与搜索（2） | media-index、media-library |
| 其余界面与启动（1） | venue |

- `audio-types.d.ts` 描述曲目、起播与渐变、波形缓存、伴奏进度和音频包设置。列表和电平表通过宿主接口接收数据与回调。
- `remote-main.ts` 按动作区分 Pad 命令，`lan-sync.ts` 按消息类型区分主从机通信，`lan-caption.ts` 区分从机上报和主控显示的状态。`util.ts` 补齐调用参数、返回值和事件负载。
- 节目单子模块复用 `Host`、`ProgramEvent` 和 `ProgramItem`，覆盖音频栏、预选、搜索、走台、定时、缩略图和找回素材。该阶段通过声明文件衔接其他模块。
- 严格检查未放宽，迁移源码无显式 `any`。DOM、旧存档和外部消息的类型断言不提供运行时校验。静音预监续播、插播返回画面识别维持原逻辑。

### 第六批子批

| 范围 | 新源码（core/ 下的 .ts 文件） |
|---|---|
| 文稿与空白页（5） | ppt、pdf、pdf-text、page-edit、blank-page |
| 歌词导入、排版、渲染与伴奏（6） | ppt-lyrics-import、lyrics-io、lyrics-layout、lyrics-show-render、jianpu、karaoke |
| 圣经（3） | bible-data、bible-page、bible-quick |
| 媒体库与搜索（1） | score-lyrics-format |

- 文稿模块共享 PPTX 解析结果、PDF.js 文档、页面与渲染任务类型，覆盖页图缓存、OCR 进度、编辑保存结果和输出序号。
- 歌词模块共享分段、简谱、时间、原稿行号与读经分页类型。排版依赖的 `score-lyrics-format` 随本次迁移。歌词库主模块的过渡声明在第七批由 `lyrics-show.ts` 替换。
- 圣经模块覆盖译本、书卷、经节、主题、分页与快插输出。补齐 Tauri 命令和伴奏导出进度事件。DOM、旧存档及外部数据仍沿用原有运行时处理，类型断言不提供额外校验。
- 静音预监续播、插播返回画面识别维持原逻辑。版本仍为 0.2.0。

### 第七批（最后一批）

| 范围 | 新源码（core/ 下的 .ts 文件） |
|---|---|
| 歌词库（1） | lyrics-show |
| 倒计时、聚会与现场（12） | countdown-render、timers、service-batch、service-flow、service-songlist、service-templates-ui、stage-notes、stage-room、stage-song、talk-notes、captions、notice |
| 转写与 AI（7） | transcribe、transcribe-ai、transcribe-feedback、transcribe-jobs、ai-settings、markdown、prompt-templates |
| 媒体库与搜索（3） | media-bg-picker、score-search-ui、song-db-ui |
| 其余界面与启动（7） | features、spl、ui-dialog、updater、workspace、main、boot |

- 歌词库复用歌词分段、编排、读经分页和节目单快照类型。聚会模块共享环节、批量分配、校对页与草稿数据。倒计时和现场插播复用输出画面类型。
- `transcribe-types.d.ts` 定义转写索引、旧记录、总结历史、校对区间和任务回调。媒体库与搜索覆盖离线诗歌、谱图、背景选择和导出。补齐 Tauri 命令及事件接口。
- `workspace.ts`、`main.ts`、`boot.ts` 覆盖原生回退、Vue 挂载、快捷键、输出控制和启动恢复。移除最后 6 份同名过渡声明。DOM、旧数据和外部事件仍沿用原有的运行时处理，类型断言不增加运行时校验。
- 版本维持 0.2.0。静音预监续播和插播返回画面识别保留原逻辑。

### 第八批子批 A

- 核对 4 个受 Git 跟踪的 HTML。主控的 `initial-theme.ts` 在 head 同步执行，`boot-fallback.ts` 在 `boot.js` 之前执行，保留主题、错误提示、秒表接管与导入兜底。输出窗与提词窗原本已使用外部模块。
- `core/remote-page.ts` 复用主控的 RemoteState 和命令名。Pad 缩略图用捕获阶段的错误监听器重试一次并回退到文字。Rust 在编译时嵌入生成的 JS，由同源 `/remote-page.js` 返回。首次直接跑 Cargo 前需先生成核心 JS。三个新增脚本均为经典脚本，另计于原有 119 个模块之外。
- `scripts/*.mjs` 原有 37 个，子批 A 迁移 18 个。12 个构建、发布与辅助脚本全部迁入同名 `.mts`，另迁移 test-lyrics-layout、test-ppt-lyrics-algo、test-program-relink、test-release-files、test-service-songlist 和 test-show-plan。原 .mjs 仅作 tsx 入口，保留 npm 命令和直接 node 调用。

### 第八批子批 B（收尾）

- 迁完 9 个 CDP 脚本及 10 个回归测试。**scripts 37/37，剩余 0 个**。所有原 `.mjs` 入口均由 tsx 加载同名 `.mts`，npm 命令和直接 Node 调用保持不变。
- 脚本严格检查覆盖 CDP 目标、回包与待处理请求，模拟 DOM、Tauri IPC、旧场次和存档样本。浏览器内的 `/js/*` 导入复用核心声明。查询串继续隔离单例状态。Playwright 序列化函数时不携带 tsx 的命名助手，在模拟页面内提供该助手。
- 类型声明和断言不做运行时校验。旧数据和模拟控件可以缺少正式接口的字段，测试保留原样本。
- 未改静音预监下 live 音频自然结束续播规则，未改插播返回画面识别与引用比较。保留第三方 PDF.js 及 GitHub 语言统计配置。

## 构建与开发

- 根项目锁定 npm latest 的 TypeScript 7.1.2。Volar 2 依赖 TypeScript <7，vue-tsc 3.4.3 需要旧版 JS 编译器 API。仅把 Vue 模板检查放在 scripts/vue-check 工作区，使用 5.9.3。保留锁文件中的工作区依赖布局，升级后检查 `npm ls typescript`。
- `npm ci` 的 prepare 自动生成核心 JS。跳过安装脚本时先执行 `npm run core:build`。更改 core 后可运行 `npm run core:watch`，Vue 继续使用 `npm run ui:watch`。
- `npm run typecheck` 运行根目录 `tsc --noEmit`、`npm run check:scripts` 和独立的 Vue 检查。脚本检查在 .tmp-test/types 生成并补齐核心声明，隔离 Node 和 DOM 定时器类型。测试中的 `#core/*` 在运行时指向 src/js 的编译产物。根检查通过 shim 识别 .vue 入口，Vue 检查使用真实组件类型。scripts/test-core-types.ts 只检查类型，包含错误参数应被拒绝的用例。
- `npm run ui:build` 依次检查、编译核心、执行 Vite。Tauri 已有开发与构建钩子继续使用该命令。核心编译为原路径的浏览器 ES 模块，Vue 仍输出到 src/generated/。不要编辑生成的 JS。
- 119 个运行时模块均以 `core/*.ts` 为源码。保留 import 的 `.js` 后缀，编译到原 `src/js/*.js` 路径。生成文件按文件名逐个列入 `.gitignore`，不纳入 Git 跟踪。

## 第八批子批 A 验证

- 根目录与脚本严格检查、Vue 模板检查和 `npm run ui:build` 通过。在临时目录执行 `npm ci --offline` 后重新构建也通过。用模拟发布文件执行 DRY_RUN，仅验证本地哈希与文件清单，未连接发布服务。
- 对照 `d976d9e` 主控内联脚本，5 种主题存储输入下的主题属性、启动超时、秒表暂停与接管、导入提示和错误提示一致。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项。
- 16 个 `scripts/test-*.mjs` 和 3 个 Python UI 脚本通过。新增 Pad 缩略图重试次数与文字回退检查。浏览器使用临时 Chrome、模拟 Tauri 和隔离页面。未验证 Windows 实机多屏、声卡、安装包或真实发布。

## 第七批验证

- TypeScript 7.1.2 严格模式 `tsc --noEmit` 零错误，Vue 独立检查与 `npm run ui:build` 通过。新增类型用例覆盖歌词、倒计时、聚会自检、转写事件、校对、背景选择、歌库查询及 Vue 挂载接口。本批 30 个源码和临时生成的声明均无显式 `any`。
- 用 Babel 解析 `6b461ad` 与新生成的 30 个 JS。忽略注释、位置、格式和冗余括号后，30 份语法树全部一致。119 个 TS 源文件、JS 产物和精确忽略条目按模块名逐一对应。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项。
- 16 个 JS 测试脚本和 3 个 Python UI 测试脚本全部通过，包括启动、Vue 与原生回退。使用临时 Chrome、模拟 Tauri 和隔离数据，两个 recent 脚本只连接端口 9223 上的临时 `stage.test` 页面。未使用真实存档，未验证 Windows 实机多屏、声卡或双机联动。

## 第六批子批验证

- TypeScript 7.1.2 严格模式 `tsc --noEmit` 零错误，独立 Vue 检查及 `npm run ui:build` 通过。编译期用例覆盖文稿输出序号、OCR 字节、读经布局、歌词顺序与简谱判别字段。15 个模块生成的类型声明均无 `any`。
- 临时脚本解析 `9d5fdcd` 与本次生成的 15 个 JS，忽略注释、格式和冗余括号后语法树全部一致。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项。
- 16 个前端 JS 脚本和 3 个 Python UI 脚本全部通过。使用临时 Chrome 和模拟 Tauri，两个 recent 脚本连接临时 9223 端口的 stage.test 页面。未加载真实存档，未验证 Windows 实机多屏、声卡和双机联动。

## 第五批子批验证

- TypeScript 7.1.2 `tsc --noEmit` 零错误，Vue 独立检查和 `npm run ui:build` 通过。新增编译期用例覆盖 Pad 预选与跳转、LAN 字幕状态、音视频播放参数、列表拖拽和缩略图注册。
- 临时脚本对照 `0571c60`，本次 31 个生成 JS 忽略注释、格式与冗余括号后语法树全部一致。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项。
- 16 个前端 JS 脚本和 3 个 Python UI 脚本全部通过。浏览器测试使用临时 Chrome 用户目录和模拟 Tauri，两个 recent 脚本连接临时 9223 端口的 `stage.test` 页面。未使用真实存档，未验证 Windows 实机多屏、声卡及双机联动。

## 第四批验证

- TypeScript 7.1.2 `tsc --noEmit` 零错误，独立 Vue 检查（TypeScript 5.9.3）和 `npm run ui:build` 通过。类型用例覆盖激活回调、缓存失败结果、文件类型、波形、渐变、屏幕角色、叠字和 Pad 发布参数。
- 用临时脚本解析本批 26 个生成 JS 和 `f82aeb1` 对应文件，忽略注释、格式和冗余括号后语法树全部一致。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项。
- 16 个前端 JS 脚本和 3 个 Python UI 脚本全部通过。`test-stage-buses.mjs` 新增旧场次外置正文、连续前进与倒序完成图片解码的回归，验证只有最后一条提交。已有测试覆盖缓存失败、内存保留、重试及异步输出拒绝和确认。
- 浏览器测试使用临时 Chrome、模拟 Tauri 和隔离的 stage.test 页面。两个 recent 脚本连接临时 9223 端口。未使用真实存档，未验证 Windows 实机多屏、声卡或安装包。

## 第三批验证

- TypeScript 7.1.2 `tsc --noEmit` 零错误，Vue 模板检查（TypeScript 5.9.3）和 `npm run ui:build` 通过。类型用例新增合成页、叠字、歌词背景、视频控制、画面消息、回执和解包结果。
- 临时脚本对比 `5cde8cd` 和生成 JS，忽略格式、注释与冗余括号后，output、output-main、program-io 的语法树一致。output-core 仅将画面判别字段直接取为 `payload?.kind`，便于类型收窄。原先的默认值 clear 和缺省值都进入末尾空闲分支。用模拟 DOM 对照 12 种前序画面和 5 种清屏或缺省输入，60 组均与基线一致。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项。
- 16 个前端 JS 脚本和 3 个 Python UI 脚本全部通过。recent 两个脚本仅连接临时 Chrome 的 9223 端口和模拟 Tauri 的 stage.test 页面。未加载真实存档，未验证 Windows 实机多屏、声卡或安装包。

## 第二批验证

- 根目录 TypeScript 7.1.2 `tsc --noEmit` 零错误，独立 Vue 检查及 `npm run ui:build` 通过。新增类型用例覆盖缓存值、补丁版本、视频路径和总线、失败回报及 PDF 页图。
- 用临时脚本解析六个生成文件与 `519deb9` 的对应 JS，忽略格式、注释及冗余括号后语法树一致。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项。
- 16 个 JS 脚本及 3 个 Python UI 脚本全部通过。两个 recent 脚本仅在临时 Chrome 的 9223 端口连接模拟 Tauri 的 stage.test 页面。未加载真实存档，未验证 Windows 实机多屏、声卡或安装包。

## 第一批验证

- 临时目录 `npm ci --offline`、`npm ls typescript`、`tsc --noEmit`（0 错误）、Vue 检查和 `npm run ui:build` 通过。
- `cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过 91 项，失败 0 项，按原配置忽略 4 项（在线摘要、跟词回放、本地敬拜样本、真实转写文件）。
- scripts/test-*.mjs 共 16 个脚本全部通过。两个 recent 脚本连接临时 Chrome 的 9223 端口及模拟 Tauri 页面。它们会写入页面缓存，只能对隔离页面运行。
- Python UI 三个脚本均通过。本机使用临时 Playwright 环境及 SP_BROWSER=chrome，默认仍使用 Edge。文稿测试曾在基线和迁移版发生首帧光标竞争，改为等待编辑框获得焦点，再填充并验证原断言，两版复测通过。
- 未启动真实桌面存档，未验证 Windows 实机投影、声卡或制作发行安装包。
