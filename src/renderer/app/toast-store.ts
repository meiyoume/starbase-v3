/**
 * **全局 Toast 管理器（纯函数 + 极简 store，无 React 依赖）**。
 *
 * 为什么单独成模块：用户实测「屏幕中央连续叠加 6 条一模一样的
 * 『夸克接口返回 400，请稍后再试』，切到直播页仍残留遮挡底栏」。
 * 这类问题必须在离线单测里穷举，而不是靠肉眼看。
 *
 * 四条硬规则：
 *  ① **同一句话 5 秒内重复出现** → 不叠新条，只把计数 +1 并重置消失计时；
 *  ② **同时最多 1 条**（新的直接顶掉旧的，绝不让屏幕中央变成日志墙）；
 *  ③ 3.5 秒自动淡出（`TTL_MS`）；
 *  ④ 位置在右上角、顶栏之下；切页（路由变化）时**全部清空**
 *     —— 旧页面的错误对当前页面没有意义。
 */

/** 单条 Toast 的展示时长 */
export const TOAST_TTL_MS = 3500;
/** 同一句话在这段时间内重复出现，只加计数不叠条 */
export const TOAST_DEDUPE_WINDOW_MS = 5000;

export interface ToastItem {
  readonly id: number;
  readonly text: string;
  readonly kind: 'info' | 'error';
  /** 5 秒窗口内重复次数（只刷新计数，不新增条） */
  readonly count: number;
  /**
   * **行内动作**（可选）：一条可点的出口。
   *
   * 用户实测「提示要重新登录，但满界面找不到按钮」——
   * 所以登录失效这类提示必须自带一个「立即扫码登录」，
   * 不能让用户自己去猜该点哪里。
   */
  readonly action?: { readonly label: string; readonly kind: 'quark-login' | 'cctv-login' | 'resume-restart' };
}

export interface ToastState {
  /** 当前可见的 Toast（**长度恒 ≤ 1**） */
  readonly items: readonly ToastItem[];
  /** 自增 id 源 */
  readonly seq: number;
  /** 最近一条：文本 + 时间 + id（去重判定用） */
  readonly seen: { readonly text: string; readonly at: number; readonly id: number } | null;
}

export const EMPTY_TOAST_STATE: ToastState = { items: [], seq: 1, seen: null };

/**
 * 推一条 Toast。
 *
 * @param state 当前状态
 * @param text  文案
 * @param kind  info / error
 * @param now   时间戳（注入以便单测控制时钟）
 * @param action 可选的行内动作（登录失效时挂「立即扫码登录」）
 */
export function pushToast(
  state: ToastState,
  text: string,
  kind: 'info' | 'error',
  now: number,
  action?: ToastItem['action'],
): ToastState {
  const seen = state.seen;

  // ① 5 秒内同一句话：只加计数 + 重置计时（不新增条目）
  if (seen && seen.text === text && now - seen.at < TOAST_DEDUPE_WINDOW_MS) {
    const id = seen.id;
    const items = state.items.map((x) => (x.id === id
      ? { ...x, count: x.count + 1, ...(action ? { action } : {}) }
      : x));
    return {
      items,
      seq: state.seq,
      seen: { text, at: now, id },
    };
  }

  // ② 否则顶掉旧的，只留这一条
  const id = state.seq;
  return {
    items: [{ id, text, kind, count: 1, ...(action ? { action } : {}) }],
    seq: state.seq + 1,
    seen: { text, at: now, id },
  };
}

/** 到期移除（由定时器调用；只移除指定 id，避免误删刚推的新条） */
export function expireToast(state: ToastState, id: number): ToastState {
  const items = state.items.filter((x) => x.id !== id);
  const seen = state.seen && state.seen.id === id ? null : state.seen;
  return { items, seq: state.seq, seen };
}

/** 切页 / 主动清空 */
export function clearToasts(): ToastState {
  return EMPTY_TOAST_STATE;
}
