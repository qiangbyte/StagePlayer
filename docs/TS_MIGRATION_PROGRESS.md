# StagePlayer 前端 TypeScript 迁移

2026-12-18 · 基线 `6b47a7bc` · v0.2.0 · 第二批（起点 `519deb9`）

## 范围

基线的 `src/js/` 有 119 个 JS 模块，第一批迁移 7 个，第二批迁移 6 个，累计 13/119（按文件数 10.9%），剩余 106 个。这个比例不等于全仓语言占比或按行计算的类型覆盖率。原有 `ui/` 单独检查。没有启用全局 JS 检查。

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

四份同名 JS 边界声明已由前四个实现替换。`core/program-store.ts` 补齐场次流程、经文、文稿页码、回应诗歌和空白页字段。`Frame` 按画面种类区分视频、文稿、歌词、经文、音频、图片、空白页、倒计时、开场页与黑屏/清屏。仍允许扩展字段，PPT 内部结构、样式和叠加层待细化。演练模块只收紧视频补丁类型。

`core/stage.d.ts` 对应 Rust 的 stage.rs 和 audio.rs，`core/events.d.ts` 定义总线负载。`core/environment.d.ts` 描述窗口桥接接口。严格模式、声明文件检查已开启，迁移源码无显式 any。扩展字段和模拟调用的未知返回值使用 unknown。声明不会在运行时验证外部数据，旧 JS 调用方仍可能传入错误值。静音预监续播和插播返回画面识别保留现状。

## 构建与开发

- 根项目锁定 npm latest 的 TypeScript 7.1.2。Volar 2 依赖 TypeScript <7，vue-tsc 3.4.3 需要旧版 JS 编译器 API。仅把 Vue 模板检查放在 scripts/vue-check 工作区，使用 5.9.3。保留锁文件中的工作区依赖布局，升级后检查 `npm ls typescript`。
- `npm ci` 的 prepare 自动生成核心 JS。跳过安装脚本时先执行 `npm run core:build`。更改 core 后可运行 `npm run core:watch`，Vue 继续使用 `npm run ui:watch`。
- `npm run typecheck` 运行根目录 `tsc --noEmit` 和独立的 Vue 检查。根检查通过 shim 识别 .vue 入口，Vue 检查使用真实组件类型。scripts/test-core-types.ts 只检查类型，包含错误参数应被拒绝的用例。
- `npm run ui:build` 依次检查、编译核心、执行 Vite。Tauri 已有开发与构建钩子继续使用该命令。核心编译为原路径的浏览器 ES 模块，Vue 仍输出到 src/generated/。不要编辑生成的 JS。
- 后续逐个迁移时先确认同名 JS 没有独立变更，再将其移入 core、更新精确的 .gitignore 条目并停止跟踪旧 JS。保留 import 的 .js 后缀。每次重新生成后执行相应测试。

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

1. 继续迁移 `output-core`、`output`、`output-main`。细化各画面的渲染参数、文稿与叠加层、输出事件和呈现回执，接入本批的原生视频回报和多屏类型。静音预监续播、插播返回画面识别仍待设计决定。
2. 继续覆盖 `program-io`、`program`、`program-activate` 等导入导出、宿主和激活调用方。区分外部数据与规范化结果，保留旧场次兼容、缓存失败及重试验证。
3. 迁移音视频控制、遥控和 LAN 等调用方，收紧命令与事件的组合约束。
4. 按模块推进 PPT/PDF、歌词、圣经、聚会 UI、转写、媒体库及其余 UI。最后检查启动入口、原生回退和 Windows 多屏。
