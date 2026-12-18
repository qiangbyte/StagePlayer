# StagePlayer 1–7 阶段复查

基线为 v0.1.101（af0d9a6），检查至 e6f87a5。按首次引入行为的提交归属，后续提交沿用的缺陷不重复计数。阶段 1–2 同属 40537d3。独立阶段说明为 STAGE6.md、STAGE7.md，早期行为对照 AI_MAP、MODULE_SPLIT、手册相关段落及提交源码。

## 问题清单

| 严重度 | 引入阶段 | 触发条件和影响 | 处理和验证 |
|---|---|---|---|
| 高 | 1–2 · 40537d3 | 首次升级时，旧缓存只剩比磁盘更新的保存时间，没有业务键、脏标记或数据库版本。原逻辑选择本机缓存，下一次补丁会删除数据库全部业务键。旧 JSON 和备份仍可用于恢复。 | 已修复。无业务数据的干净缓存从数据库恢复。test-store-recovery.mjs 新例修复前返回 local，修复后返回 restore，随后刷新没有写盘。 |
| 高 | 1–2 · 40537d3，延续至阶段 4 | pushToOutput 改为异步提交后，节目单仍把入队当作成功。延迟时当前条目可能绑定到上一画面，冲突或超时时高亮、走台计时和插播返回状态可能错误前进。 | 已修复。按推屏序号等待 Rust 采纳，再核对当前请求。无需等待物理输出窗。test-stage-buses.mjs 模拟延迟、拒绝及下一次成功，拒绝前后均未激活，成功只激活一次。 |
| 高 | 5 · 710f07b | 音频线程重启后会话号归零。Rust 拒绝旧会话并返回同版本快照，前端原先丢弃它，连续手动重试仍可能失败。 | 已修复。只在相同舞台版本的音频拒绝回执中更新直播音频状态，取消依赖队列，不自动重试。test-stage-media.mjs 验证下一次显式操作使用新会话。 |
| 中 | 5 · 710f07b | 预监停轨后调整音量，切出空轨只发送停止指令，查询返回旧音量，推子回跳。 | 已修复。停轨后提交音量再查询。Rust stopped_preview_commits_volume_before_snapshot 验证命令顺序及返回音量。 |
| 中 | 5 · 710f07b | 静音预监期间直播音轨自然结束，audio-dispatch.js 的 acceptAudioEnd 忽略事件。撤回后没有补发，节目单或曲库可能停在原处。 | 已采用延后处理。静音预监期间只记直播会话的自然结束，不推进节目单或曲库。撤回后仍是原会话时，用结束路径和原来源按既有策略处理一次，保留播完即停及手动模式的预监路由。切出新会话、旧回报或重复回报不补播。见 test-stage-media.mjs。 |
| 中 | 5 · 710f07b | 手册仍沿用早期独立音频说明，容易误以为手动预监时调音量或暂停会立刻改变现场声音。 | 已修正文档。对照 audio_preview_take_discard_and_stale_session 和前端音频调度测试，均通过。 |
| 低 | 1–2 · 40537d3 | 无标题歌词和清字载荷使用 lyricshow，双总线标签仍查找 lyrics，显示内部类型名。 | 已修复。test-stage-dispatch.mjs 验证显示“歌词”。 |
| 低 | 1–2 · 40537d3 | stage-room.js 的 record 仍用 out === pinned.out 判断回到插播前画面。跨 structuredClone 和 IPC 的副本不保留引用，正常恢复还依赖 restore 显式清理。 | 已采用画面选择标识 selectionId。新画面生成标识，撤回、克隆和显式恢复保留标识。仅标识相同才认作原画面，恢复原节目与歌词位置关联。独立推送相同内容不合并，缺少标识不推断相等。见 test-stage-buses.mjs。 |
| 低 | 6 · 0687324 | 提词屏使用 sp:screen-change，事件表漏记。 | 已补 MODULE_SPLIT。test-stage-screens.mjs 和 test-stage-buses.mjs 通过。 |

## 存档验证

- v0.1.101 主存档是 version 1 的 store.json，主库 stage.db 从 40537d3 开始。新增 Rust 用例 upgrade_v01_then_reopen_first_stage_schema 使用两个独立临时目录。通过启动实际使用的 load_from 导入旧 JSON，核对重复节目 ID、中文正文、空曲库和视频列表、原文件内容及二次加载版本。
- 用 40537d3 的建表语句独立构造 user_version 1 的 stage.db，含拆行场次和子节目。读取版本 7，追加设置后重开为版本 8，节目内容保持不变。阶段 3 和 e6f87a5 涉及的事务回滚、异地迁移、旧写入者冲突、孤立 WAL、损坏元数据及备份失败测试通过。
- 旧歌库、歌谱库读取模块相对基线无源码变化，既有临时 SQLite 诗歌搜索及歌谱匹配用例通过。未穷举第三方数据库变体。

## 回归范围与限制

- Rust 执行 `cargo test --offline --manifest-path src-tauri/Cargo.toml`，83 个单元测试和 8 个集成测试通过，0 失败。项目默认忽略 4 项，分别依赖在线模型、跟词回放、敬拜 PPT 样本和真实转写文件。
- 前端 16 个 test-*.mjs 脚本全部通过。两个 CDP 脚本用临时 Chrome 配置和专属端口，注入仓库工作区测试的 Tauri 替身，等待主控初始化。覆盖 LAN 乱序和冻结补发、输出重连、黑幕、经文主题、歌词排版、媒体、GPU 混合与降级、提词隔离、通知插件授权和过期响应。阶段 7 另由 Rust 真实子进程测试验证管道、崩溃重试和授权复核。
- Python UI 的 test-console-layout.py、test-document-grid.py、test-lyrics-ui.py 全部通过。临时运行器将浏览器通道从 Edge 替换为 Chrome，未改原测试断言。覆盖节目单、文稿、插播返回、歌词、经文、通知、媒体与从机。
- 新增 JS 和 Rust 代码中未检出 TODO、FIXME、todo! 或 unimplemented! 标记。已核对舞台、视频、提词和插件命令登记及权限。未发现可确认的其他悬空开关。
- 运行环境为 macOS。未验证 Windows WebView2 多屏 DPI、物理声卡切换、HDMI 热插拔、真实双机网络和 Windows 子进程窗口行为。自动化结果不代表这些硬件路径已验收。
