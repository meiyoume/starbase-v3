/**
 * **HTML 实体解码**（v4.2.1）。
 *
 * 豆瓣的 `subject_suggest` / `subject_abstract` 返回值里带着转义过的实体：
 *  · `J&#39;écris`   —— 法语片名里的单引号
 *  · `&amp;` / `&quot;` / `&lt;` / `&gt;`
 *  · `&#x6253;`      —— 十六进制写法
 *
 * 不解码的后果（真机实测）：字幕搜索框里预填的是 `J&#39;écris ton nom`，
 * 拿去检索 0 条；界面上也直接显示成一坨 `&#39;`。
 *
 * ⚠ **只处理 HTML 实体，不做 URL 解码** —— 两个层面分开，避免
 * `%26` 这类字符被误当实体处理。
 */

/** 常见命名实体（覆盖豆瓣/豆瓣图床会出现的全部） */
const NAMED: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  middot: '\u00b7',
  times: '\u00d7',
  divide: '\u00f7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  deg: '\u00b0',
  plusmn: '\u00b1',
  frac12: '\u00bd',
  bull: '\u2022',
  prime: '\u2032',
  Prime: '\u2033',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  sect: '\u00a7',
  para: '\u00b6',
  laquo: '\u00ab',
  raquo: '\u00bb',
  iexcl: '\u00a1',
  iquest: '\u00bf',
};

/**
 * 解码 HTML 实体。
 *
 * 处理顺序：
 *  ① 数字实体 `&#39;` / `&#x27;`（含十六进制）；
 *  ② 命名实体（查表，大小写敏感 —— `&Amp;` 不是合法实体）；
 *  ③ **二次解码**：豆瓣偶尔会双重转义（`&amp;#39;` → `&#39;` → `'`），
 *     最多解两轮，防止无限递归。
 */
export function decodeHtmlEntities(input: string): string {
  let s = String(input ?? '');
  if (!s || s.indexOf('&') < 0) return s;

  const once = (x: string): string => x.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g,
    (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (dec !== undefined) {
        const cp = Number(dec);
        /** 排除 0 / 代理区 / 越界（防止解出非法码位） */
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return whole;
        if (cp >= 0xd800 && cp <= 0xdfff) return whole;
        try { return String.fromCodePoint(cp); } catch { return whole; }
      }
      if (hex !== undefined) {
        const cp = parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return whole;
        if (cp >= 0xd800 && cp <= 0xdfff) return whole;
        try { return String.fromCodePoint(cp); } catch { return whole; }
      }
      if (name !== undefined) {
        const hit = NAMED[name];
        return hit !== undefined ? hit : whole;
      }
      return whole;
    },
  );

  s = once(s);
  /** 第二轮：处理 `&amp;#39;` 这种双层转义（第一轮把 `&amp;` 变成 `&`） */
  if (s.indexOf('&') >= 0) s = once(s);
  return s;
}
