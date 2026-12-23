# 改 X 常连带 Y

减少漏改。详细文件职责见 [AI_MAP.md](AI_MAP.md)。

## 版本号

三处保持一致：

- `package.json`
- `src-tauri/tauri.conf.json`
- `src-tauri/Cargo.toml`

可用 `npm run version:bump`（若脚本适用当前流程）。

## 新 Tauri command

1. 在对应 `src-tauri/src/*.rs` 实现  
2. `src-tauri/src/lib.rs` 的 `generate_handler![...]` 登记  
3. `src-tauri/permissions/app.toml` 的 `commands.allow` 增加同名  
4. 前端 `invoke('command_name', …)`（通常经 `util.js`）
5. 运行 `npm run check:contracts`（已挂入 `npm run typecheck`）验证命令、权限、事件边界与版本号一致

## 新 `sp-bus` 事件

1. 发方：`emitBus('sp:…', payload)`  
2. 订方：`on('sp:…', …)` 或 DOM `CustomEvent`  
3. 在 [MODULE_SPLIT.md](MODULE_SPLIT.md)「总线事件」表补一行（避免后人扫全仓）

## 新节目单条目类型

通常要动：

| 层 | 文件 |
|----|------|
| 构造/列表 | `program.js`, `program-store.js` |
| 激活播放 | `program-activate.js` |
| 缩略图 | `program-thumbs.js` |
| 导出导入 | `program-io.js`（及整场 `show_pack.rs` 若含素材） |
| 大屏渲染 | `output-core.js`（必要时 `output-main.js`） |
| 遥控列表 | `program.js` 的 remote 列表字段 + `remote-main.js` |

## 节目单搜索 / 从机字幕

- 节目单筛选：`program-search.js`，宿主仍是 `program.js`
- 从机字幕回传：`lan-caption.js` + `lan-sync.js` + `lan_sync.rs`
- 本地搜谱：`score_library.rs` 优先，未命中再 `score_search.rs`

## 新主控页签 / 模块

- `main.js`：`MODULES` / `SIDEBAR_MAP` / init  
- `src/index.html`：侧栏与面板 DOM  
- `features.js`：若需可关闭  
- CSS：只改相关选择器，勿整文件重写 `app.css`

## 新推屏载荷字段

- 写入：`output-main.js`（组 payload）  
- 渲染：`output-core.js`（主控预览与输出窗共用）  
- 从机/绿幕若相关：`lan-sync.js`, `chroma-format.js`

## 存档键 / LS 结构

- 读写：业务模块 + `store-sync.js` 合并策略  
- 磁盘：`store.rs`（若新增独立正文文件，仿转写 `transcribe_*_text`）  
- 迁移：启动 hydrate 路径要兼容旧键，禁止静默清空

## 权限与签名

- 新 command 权限：`permissions/app.toml`  
- 代码签名说明：[CODE_SIGNING.md](CODE_SIGNING.md)（打包发布时）
