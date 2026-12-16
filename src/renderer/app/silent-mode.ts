/** v4.2.7：静默验收标记（STARBASE_HIDE_WINDOWS=1），供隐藏窗降低无效重绘 */
import { bridge } from './bridge';

let silent = false;
try {
  void bridge().invoke('app:silent').then((v) => { silent = v === true; }).catch(() => { /* */ });
} catch { /* 桥未注入 */ }

export function isSilentMode(): boolean {
  return silent;
}
