# 模块拆分路线（program / audio / transcribe）

目标：把上帝模块拆成「状态 + 渲染 + 副作用」三层，通过 `sp-bus.js` 解耦。

## 已落地

- `src/js/sp-bus.js`：轻量事件总线（`on` / `emitBus`）
- `main.js` 模块切换发出 `sp:module-change`
- `program.js` 激活条目发出 `sp:program-activate`
- `media-index.js`：媒体存在性独立索引（减轻 LS 全能快照）

### program

| 文件 | 职责 |
|------|------|
| `program-tick.js` | 剩余时间 LED、走台计时落账 / 清除 |
| `program-live-preview.js` | 网格视频静音跟播（可视区才解码） |
| `program-activate.js` | activate / programGo / programStep / 播放按钮 |
| `program-cue.js` / `program-lobby.js` / … | 既有子模块（bindHost 注入） |

### audio

| 文件 | 职责 |
|------|------|
| `audio-transport.js` | 引擎音量、渐起渐弱 |
| `audio-wave-ui.js` | 波形双层绘制 |
| `audio-wave.js` / `audio-meters.js` / `audio-stem-ui.js` | 既有解码 / 电平 / 人声分离 UI |

### transcribe

| 文件 | 职责 |
|------|------|
| `transcribe-jobs.js` | 音频 / PDF / 文稿转写流水线 + 进度事件 |
| `transcribe-feedback.js` | AI 流式进度条 |

## 下一步（建议 PR 粒度）

1. **audio**
   - `audio-list-ui.js`：卡片列表 / 高亮 / 目录过滤
2. **transcribe**
   - `transcribe-ui.js`：列表 / 编辑器 / 阅读视图
   - `transcribe-ai.js`：总结 / 精修 / 校对
3. **program**
   - 继续把 seek 条、背景音乐坞迁到独立文件

原则：每抽一层保持行为不变；用 `sp-bus` / `bind*Host` 替代深层互相 import。
