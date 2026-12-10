/**
 * **画面增强设置的持久化**（`userData/fx-settings.json`）。
 *
 * 设计取舍（与 `LibraryStore` 同一套思路，但更简单）：
 *  · 懒加载：第一次访问才读盘，构造不开 IO；
 *  · 坏文件不删：改名 `fx-settings.json.bad` 保留证据，回落默认值；
 *  · 写盘**原子替换**（tmp → rename），断电不会留下半个 JSON；
 *  · 每次 set 都立刻落盘（配置项很小，不做批量攒写）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FxSettings } from '../../shared/types';
import { DEFAULT_FX_SETTINGS } from '../../shared/types';
import { normalizeFx, patchFx } from '../../shared/fx-settings';

export interface FxStoreOptions {
  readonly userDataDir: string;
  readonly log?: (line: string) => void;
}

export class FxStore {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private loaded = false;
  private cur: FxSettings = DEFAULT_FX_SETTINGS;

  constructor(opts: FxStoreOptions) {
    this.file = join(opts.userDataDir, 'fx-settings.json');
    this.log = opts.log ?? (() => { /* 静默 */ });
  }

  get path(): string { return this.file; }

  /** 读当前配置（首次调用读盘） */
  get(): FxSettings {
    this.ensure();
    return this.cur;
  }

  /**
   * 局部更新并落盘。
   *
   * 返回**落盘后的真实值**（而不是入参）—— 界面用返回值刷新 UI，
   * 这样"非法值被规整"这件事对用户是可见的（不会显示一个假档位）。
   */
  set(patch: Partial<FxSettings>): FxSettings {
    this.ensure();
    this.cur = patchFx(this.cur, patch);
    this.save();
    return this.cur;
  }

  /** 一键恢复默认 */
  reset(): FxSettings {
    this.cur = DEFAULT_FX_SETTINGS;
    this.loaded = true;
    this.save();
    return this.cur;
  }

  private ensure(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!existsSync(this.file)) { this.cur = DEFAULT_FX_SETTINGS; return; }
      const txt = readFileSync(this.file, 'utf8');
      if (!txt.trim()) { this.cur = DEFAULT_FX_SETTINGS; return; }
      this.cur = normalizeFx(JSON.parse(txt) as unknown);
    } catch (e) {
      this.quarantine((e as Error).message);
      this.cur = DEFAULT_FX_SETTINGS;
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify(this.cur, null, 2), 'utf8');
      if (existsSync(this.file)) { try { renameSync(this.file, this.file + '.old'); } catch { /* */ } }
      renameSync(tmp, this.file);
      try { if (existsSync(this.file + '.old')) renameSync(this.file + '.old', this.file + '.discard'); } catch { /* */ }
    } catch (e) {
      this.log('[fx] 保存失败：' + (e as Error).message);
    }
  }

  /** 坏配置不删，改名保留（用户可能想人工抢救） */
  private quarantine(why: string): void {
    this.log('[fx] 配置文件损坏（' + why + '），回落默认设置');
    try { renameSync(this.file, this.file + '.bad'); } catch { /* 改名失败就算了 */ }
  }
}
