/**
 * 播放器双窗口（主窗口抽屉 / 透明 HUD 浮窗）统一桥接适配层（Phase 4）。
 *
 * 屏蔽 `window.star.invoke(...)` 与 `window.hud.*()` 两种 preload API 差异，
 * 让 `SharedEnhancePanel` / `SharedSubtitleMenu` 等组件只维护一套源码。
 */
import type { FxSettings } from '../../shared/types';
import type { FxFpsInfo, FxHardwareInfo } from '../../shared/ipc-contract';
import { bridge } from '../app/bridge';

export interface FxPanelBridge {
  fxGet(): Promise<FxSettings>;
  fxSet(patch: Partial<FxSettings>): Promise<{
    settings: FxSettings;
    applied: string[];
    failed: { name: string; error: string }[];
  }>;
  fxReset(): Promise<{ settings: FxSettings; applied: string[] }>;
  fxFps(): Promise<FxFpsInfo>;
  fxHardware(): Promise<FxHardwareInfo>;
  onFx(cb: (s: FxSettings) => void): () => void;
}

export function createMainFxBridge(): FxPanelBridge {
  return {
    fxGet: () => bridge().invoke('fx:get'),
    fxSet: (patch) => bridge().invoke('fx:set', patch),
    fxReset: () => bridge().invoke('fx:reset'),
    fxFps: () => bridge().invoke('fx:fps'),
    fxHardware: () => bridge().invoke('fx:hardware'),
    onFx: (cb) => bridge().on('evt:fx', cb),
  };
}

export function createHudFxBridge(): FxPanelBridge {
  return {
    fxGet: () => window.hud.fxGet(),
    fxSet: (patch) => window.hud.fxSet(patch),
    fxReset: () => window.hud.fxReset(),
    fxFps: () => window.hud.fxFps(),
    fxHardware: () => window.hud.fxHardware(),
    onFx: (cb) => window.hud.onFx(cb),
  };
}
