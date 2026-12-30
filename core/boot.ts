// 入口：先恢复 store（各模块 import 时会读 localStorage），再加载主程序。
// 给恢复加超时：卡 IO / 大文件时不再把顶栏「开始/导入」拖成假死。
import { hydrateFromFile } from './store-sync.js';

try {
  window.__spStoreAction = await hydrateFromFile();
} catch (err) {
  console.warn('[boot] 数据恢复跳过，使用本地缓存', err);
  window.__spStoreAction = 'failed';
  const { enterStoreProtection } = await import('./store-sync.js');
  enterStoreProtection();
}

const { initWorkspace } = await import('./workspace.js');
await initWorkspace();
const { restoreStage } = await import('./stage-bus.js');
await restoreStage();
await import('./main.js');
