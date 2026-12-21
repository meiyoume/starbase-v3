/**
 * **夸克分享链接的规整工具**（纯函数，Main / Renderer 共用）。
 *
 * v3.3.1 修复「首页继续观看 100% 播不了」：v3.3.0 把 `res.shareId` 这个裸 id
 * 当成 `shareKey` 落盘，而 `parseShareText` 只认 `pan.quark.cn/s/<id>`，
 * 于是历史记录点进去必然解析失败。现在两条口径统一在本文件：
 *  · 落盘一律存完整链接（`buildShareLink`）；
 *  · 读旧数据时自动补前缀（`normalizeShareKey`）。
 *
 * 放在 `shared` 而不是 `main/quark` 是因为渲染层 `App.tsx` 也要用，
 * 而 renderer 的 tsconfig 不包含 `src/main`。
 */

/**
 * **裸 shareId 判定**。
 *
 * 判据要收紧，避免把真实链接/整段分享文案误判：
 *  · 纯字母数字、6~32 位（夸克 pwd_id 的长度区间）；
 *  · 不含任何 URL 特征字符（`/ : ? & .` 空格 中文）。
 */
export function isBareShareId(s: string): boolean {
  return typeof s === 'string' && /^[0-9a-zA-Z]{6,32}$/.test(s.trim());
}

/**
 * **shareId（可选提取码）→ 可直接解析的分享链接**。
 *
 * 权威口径：`shareKey` 落盘时一律存完整链接，
 * `https://pan.quark.cn/s/<id>`（有提取码再拼 `?pwd=<code>`）。
 */
export function buildShareLink(shareId: string, passcode?: string): string {
  const id = String(shareId ?? '').trim();
  if (!id) return '';
  const base = `https://pan.quark.cn/s/${id}`;
  const code = String(passcode ?? '').trim();
  return code ? `${base}?pwd=${code}` : base;
}

/**
 * 拆出多集分享历史键里的 `#ep=<N>` 后缀（纯函数）。
 * 单集或旧数据没有后缀时 `episodeIndex` 为 `undefined`，行为 100% 兼容。
 */
export function splitShareKeyEpisode(key: string): { cleanKey: string; episodeIndex: number | undefined } {
  const raw = String(key ?? '').trim();
  const m = raw.match(/^(.*?)#ep=(\d+)$/);
  if (!m) return { cleanKey: raw, episodeIndex: undefined };
  return { cleanKey: m[1]!.trim(), episodeIndex: Number(m[2]) };
}

/**
 * **把任意历史的 `shareKey` 规整成可解析的分享链接**。
 *
 *  ① 新格式完整链接 → 原样返回；
 *  ② 旧格式裸 shareId → 补成 `https://pan.quark.cn/s/<id>`；
 *  ③ 带 `#ep=N` 的多集历史键 → 先剥后缀规整再还回（不污染链接解析）；
 *  ④ 其他形态 → 原样返回，交给解析器报错。
 */
export function normalizeShareKey(key: string, passcode?: string): string {
  const { cleanKey, episodeIndex } = splitShareKeyEpisode(key);
  if (!cleanKey) return '';
  const base = isBareShareId(cleanKey) ? buildShareLink(cleanKey, passcode) : cleanKey;
  return episodeIndex !== undefined ? `${base}#ep=${episodeIndex}` : base;
}

/** 判断一个 shareKey 是不是已经是夸克分享链接（而不是裸 id） */
export function isShareLink(key: string): boolean {
  return /pan\.quark\.cn\/s\/[0-9a-zA-Z]{6,32}/.test(String(key ?? ''));
}

/**
 * **从 shareKey 里取出提取码**（没有返回空串）。续播走单目录快路时要带上它。
 */
export function passcodeOf(key: string): string {
  const { cleanKey } = splitShareKeyEpisode(key);
  const m = cleanKey.match(/[?&]pwd=([0-9A-Za-z]{3,8})/i);
  return m && m[1] ? m[1] : '';
}

/**
 * **从任意 shareKey 里取出裸 shareId**（取不到返回空串）。
 *
 * ⚠ 这是「续播去重键」的**规范化口径**。`historyId()` 用 `shareKey` 做业务键，
 * 如果 v3.3.1 把落盘值从裸 id 改成完整链接却不做归一会怎样：
 * 老记录键是 `quark-share|0123abcd`，新记录键是 `quark-share|https://pan.quark.cn/s/0123abcd`
 * —— 同一条视频变成两条记录，**老记录的续播进度直接读不到**（用户看到"续播失效"）。
 * 所以键一律用裸 id，落盘展示值才用完整链接。
 */
export function shareIdOf(key: string): string {
  const { cleanKey } = splitShareKeyEpisode(key);
  if (!cleanKey) return '';
  if (isBareShareId(cleanKey)) return cleanKey;
  const m = cleanKey.match(/pan\.quark\.cn\/s\/([0-9a-zA-Z]{6,32})/);
  return m && m[1] ? m[1] : '';
}

/**
 * **续播去重用的稳定键**：能取出裸 id 就用裸 id，否则退回原串。
 *
 * ⚠ **v4.6.7：不再拼接 `#ep=N`**。
 *
 * 旧实现把集号并进主键，结果同一部剧每看一集就多一条历史记录
 * （真机账单：`凡人修仙传` 37 条）。现在主键只认分享维度，
 * 集号作为 `HistoryEntry.episodeIndex` / `episodeLabel` 存在同一条记录里，
 * 切集即覆盖更新该条 —— 这才符合"一部剧一条记录"的直觉。
 */
export function shareKeyId(key: string): string {
  const { cleanKey } = splitShareKeyEpisode(key);
  return shareIdOf(cleanKey) || cleanKey;
}
