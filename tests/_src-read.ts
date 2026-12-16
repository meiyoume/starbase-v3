/**
 * 重构后模块化源码读取辅助（供跨模块回归守卫单测使用）。
 *
 * 将原本单一大文件（`ipc.ts` / `main.ts` / `App.tsx` / `DiscoverPage.tsx` / `Hud.tsx`）
 * 拆分为独立领域模块后，各行为不变量仍须在对应的逻辑集群内严格成立。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');

function readIfExists(rel: string): string {
  const full = join(ROOT, rel);
  return existsSync(full) ? readFileSync(full, 'utf8') : '';
}

export function readSourceCluster(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (norm === 'src/main/ipc.ts') {
    return [
      readIfExists('src/main/ipc.ts'),
      readIfExists('src/main/fx/fx-controller.ts'),
      readIfExists('src/main/fx/rife-runtime.ts'),
      readIfExists('src/main/playback/playback-controller.ts'),
    ].join('\n');
  }
  if (norm === 'src/main/main.ts') {
    return [
      readIfExists('src/main/main.ts'),
      readIfExists('src/main/fx/rife-runtime.ts'),
    ].join('\n');
  }
  return readIfExists(norm);
}
