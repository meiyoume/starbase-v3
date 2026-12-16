/**
 * **`fx-settings.json` 备份 / 还原守卫**（v4.2.1，铁律红线第 2 条）。
 *
 * 背景：上一轮的 `verify:silent` / `verify:real` 会调 `fx:set` 打开
 * 锐化 / 补帧 / 超分来断言"热应用真的生效"，但**没有还原**用户的
 * `%APPDATA%\starbase-v3\fx-settings.json`。结果用户真机上软件一启动
 * 就是"锐化 + 60 帧补帧 + 极致超分"，而他从来没开过 —— 这正是 v4.2.1
 * 要把 `FX_SCHEMA_VERSION` 从 4 升到 5 的原因（一次性重置回全关）。
 *
 * 从此以后，**任何**改 `fx:set` 的验收脚本都必须：
 *
 * ```js
 * const guard = require('./_fx-settings-guard.cjs');
 * const g = guard.begin();          // 备份
 * try {
 *   await doTheTest();              // 想怎么改 fx 都行
 * } finally {
 *   g.restore();                    // 无条件还原（文件不存在就删掉我们建的）
 * }
 * ```
 *
 * 设计要点：
 *  · 备份用内存快照（Buffer），不落临时文件 —— 不会留下垃圾，
 *    也不会因为临时目录被杀毒软件锁住而失败；
 *  · 原文件不存在时记 `existed: false`，还原时把测试写出来的那个**删掉**，
 *    恢复成"用户从没改过增强"的初始态；
 *  · `restore()` 可重复调用（幂等），`finally` 里多写一次也无害；
 *  · 全程同步 IO（`readFileSync` / `writeFileSync` / `unlinkSync`）——
 *    它只在进程退出前跑一次，几 KB 的文件，不需要异步复杂度。
 *
 * @module tools/_fx-settings-guard
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** 用户真实配置路径（与 `FxStore` 落盘位置一致） */
function fxSettingsPath() {
  const appdata = process.env.APPDATA
    || path.join(process.env.USERPROFILE || 'C:\\Users\\Default', 'AppData', 'Roaming');
  return path.join(appdata, 'starbase-v3', 'fx-settings.json');
}

/**
 * 开始一次受保护的写入。
 *
 * @param {object} [opts]
 * @param {(line: string) => void} [opts.log] 日志出口（默认静默）
 * @returns {{ path: string, existed: boolean, restore: () => void }}
 */
function begin(opts = {}) {
  const file = fxSettingsPath();
  const log = typeof opts.log === 'function' ? opts.log : () => { /* silent */ };
  let snapshot = null;
  let existed = false;
  try {
    snapshot = fs.readFileSync(file);
    existed = true;
    log(`[fx-guard] 已备份 ${file}（${snapshot.length} 字节）`);
  } catch {
    existed = false;
    log(`[fx-guard] ${file} 不存在 —— 测试结束后会删掉它（保持"从未改过增强"）`);
  }

  let restored = false;
  const writeBack = () => {
    try {
      if (existed && snapshot) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, snapshot);
        return true;
      }
      /** 原来没有 → 删掉测试写出来的那份 */
      try { fs.unlinkSync(file); } catch { /* 本来就没生成 */ }
      return true;
    } catch (e) {
      /** 还原失败必须吼出来：用户配置被污染是红线 */
      log(`[fx-guard] ⚠ 还原失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  const restore = () => {
    if (restored) return;
    restored = true;
    if (writeBack()) log(existed ? `[fx-guard] 已还原 ${file}` : `[fx-guard] 已清除测试生成的 ${file}`);
  };

  /**
   * 进程退出前**再校验一次**。
   *
   * 实测踩过：应用退出时 `FxStore` 会再落一次盘，如果它比 `restore()` 晚一点点，
   * 用户配置就被改成了验收用的全关（`smoothMotion: adaptive → off`）。
   * 所以这里不信任"已经 restore 过"，而是**按内容比对**：文件被改过就再写回快照。
   */
  process.once('exit', () => {
    try {
      const now = fs.existsSync(file) ? fs.readFileSync(file) : null;
      const same = existed && snapshot && now && Buffer.compare(now, snapshot) === 0;
      if (same) return;
      if (!existed && now === null) return;
      if (writeBack()) log('[fx-guard] 退出前发现配置被改写，已再次还原');
    } catch { /* 退出阶段尽力而为 */ }
  });

  return { path: file, existed, restore };
}

module.exports = { begin, fxSettingsPath };
