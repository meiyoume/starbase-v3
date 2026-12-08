/** 由 Vite 在构建时注入；开发期回落到本地 dev server */
declare const __APP_DEV__: boolean | undefined;

export const IS_DEV = typeof __APP_DEV__ !== 'undefined' && __APP_DEV__ === true;

/** 渲染层入口文件（dist 里相对路径，app:// 协议下可用） */
export const RENDERER_APP_HTML = 'app/index.html';
export const RENDERER_HUD_HTML = 'hud/index.html';

/** 自定义协议：避免 file:// 下 ES module CORS 与相对路径问题 */
export const APP_SCHEME = 'star';
export const APP_ORIGIN = `${APP_SCHEME}://app`;
