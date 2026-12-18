# StagePlayer 前端 TypeScript 迁移

2026-12-18 · 基线 `6b47a7bc` · v0.2.0 · 第三批（起点 `5cde8cd`）

## 范围

基线的 `src/js/` 有 119 个 JS 模块，第一批迁移 7 个，第二批迁移 6 个，第三批迁移 4 个，累计 17/119（按文件数 14.3%），剩余 102 个。这个比例不等于全仓语言占比或按行计算的类型覆盖率。原有 `ui/` 单独检查。没有启用全局 JS 检查。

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

`core/render.d.ts` 定义渲染选项、文稿、叠字、歌词样式和输出事件。输出端复用 `NativeReport`、原生呈现回调与 `ScreenStats`，区分 Rust 发给输出窗的精简视频控制与主控提交的完整指令。未迁移渲染器和导入工具的同名声明只描述已接入的接口，后续迁移时用实现替换。

导入沿用旧格式检查，允许 `StoredEvent` 和 `StoredItem` 缺少字段，保留扩展数据、旧正文引用恢复、逐条规范化和重新生成 ID。导入成功返回带 ID 的 `ProgramEvent`，失败或取消返回 null。未增加文件格式限制或修改真实存档。

`core/stage.d.ts` 对应 Rust 的 stage.rs 和 audio.rs，`core/events.d.ts` 定义总线负载。`core/environment.d.ts` 描述窗口桥接接口。严格模式、声明文件检查已开启，迁移源码无显式 any。扩展字段和模拟调用的未知返回值使用 unknown。声明不会在运行时验证外部数据，旧 JS 调用方仍可能传入错误值。静音预监续播和插播返回画面识别保留现状。

## 构建与开发

- 根项目锁定 npm latest 的 TypeScript 7.1.2。Volar 2 依赖 TypeScript <7，vue-tsc 3.4.3 需要旧版 JS 编译器 API。仅把 Vue 模板检查放在 scripts/vue-check 工作区，使用 5.9.3。保留锁文件中的工作区依赖布局，升级后检查 `npm ls typescript`。
- `npm ci` 的 prepare 自动生成核心 JS。跳过安装脚本时先执行 `npm run core:build`。更改 core 后可运行 `npm run core:watch`，Vue 继续使用 `npm run ui:watch`。
- `npm run typecheck` 运行根目录 `tsc --noEmit` 和独立的 Vue 检查。根检查通过 shim 识别 .vue 入口，Vue 检查使用真实组件类型。scripts/test-core-types.ts 只检查类型，包含错误参数应被拒绝的用例。
- `npm run ui:build` 依次检查、编译核心、执行 Vite。Tauri 已有开发与构建钩子继续使用该命令。核心编译为原路径的浏览器 ES 模块，Vue 仍输出到 src/generated/。不要编辑生成的 JS。
- 后续逐个迁移时先确认同名 JS 没有独立变更，再将其移入 core、更新精确的 .gitignore 条目并停止跟踪旧 JS。保留 import 的 .js 后缀。每次重新生成后执行相应测试。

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

## 后续清单

1. 下一批优先迁移 `program` 和 `program-activate`，连接已迁移的存储、导入导出、输出确认和激活宿主。验证旧场次、缓存失败与重试、异步激活过期和连续切换。静音预监续播、插播返回画面识别仍待设计决定。
2. 迁移音视频控制、遥控和 LAN 等调用方，继续收紧命令与事件的组合约束。
3. 按模块推进文稿、单页覆盖、歌词、圣经、倒计时、多屏运行时、聚会 UI、转写、媒体库及其余 UI。最后检查启动入口、原生回退和 Windows 多屏。
