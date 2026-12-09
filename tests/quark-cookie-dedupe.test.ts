/**
 * L1 单测：**夸克 Cookie 头合成（去重 + 优先级 + 脏字符清理）**。
 *
 * 这是用户实测「夸克网盘 HTTP 400、账号栏卡在状态刷新中、目录永远空」
 * 的第二个根因：`session.cookies.get({ domain: 'quark.cn' })` 会同时返回
 * `.quark.cn` / `pan.quark.cn` / `drive-pc.quark.cn` 的记录，**同名多条**。
 *
 * 旧实现用 `Map.set(name, value)`，看似去重，但：
 *   · 留下谁取决于 Chromium 返回顺序（不保证）→ 可能留下父域的老值；
 *   · 完全没过滤非法字符 → 值里带换行就让整个 Cookie 头非法 → 网关 400。
 */
import { describe, it, expect } from 'vitest';
import { buildCookieHeader, type RawCookie } from '../src/main/quark/auth';

describe('Cookie 头合成：同名去重', () => {
  it('.quark.cn 与 pan.quark.cn 同名 → 只输出一个 key（取子域较新值）', () => {
    const list: RawCookie[] = [
      { name: '__pus', value: 'OLD_FROM_PARENT', domain: '.quark.cn', expirationDate: 1000 },
      { name: '__pus', value: 'NEW_FROM_PAN', domain: 'pan.quark.cn', expirationDate: 2000 },
    ];
    const header = buildCookieHeader(list);
    expect(header).toBe('__pus=NEW_FROM_PAN');
    // 不得出现重复 key
    const names = header.split(';').map((s) => s.trim().split('=')[0]);
    expect(names.filter((n) => n === '__pus')).toHaveLength(1);
  });

  it('drive-pc 优先于 pan（PC 端接口用自己的那份）', () => {
    const list: RawCookie[] = [
      { name: 'ctoken', value: 'PAN_VALUE', domain: 'pan.quark.cn', expirationDate: 9e12 },
      { name: 'ctoken', value: 'DRIVEPC_VALUE', domain: 'drive-pc.quark.cn', expirationDate: 1e12 },
    ];
    expect(buildCookieHeader(list)).toBe('ctoken=DRIVEPC_VALUE');
  });

  it('同域名时取 expirationDate 更晚的那条（更新鲜）', () => {
    const list: RawCookie[] = [
      { name: '__puus', value: 'STALE', domain: 'pan.quark.cn', expirationDate: 1000 },
      { name: '__puus', value: 'FRESH', domain: 'pan.quark.cn', expirationDate: 5000 },
    ];
    expect(buildCookieHeader(list)).toBe('__puus=FRESH');
  });

  it('16 条混杂 Cookie（真机形态）→ key 集合唯一且稳定排序', () => {
    const list: RawCookie[] = [
      { name: '__pus', value: 'a1', domain: '.quark.cn', expirationDate: 100 },
      { name: '__pus', value: 'a2', domain: 'pan.quark.cn', expirationDate: 200 },
      { name: '__pus', value: 'a3', domain: 'drive-pc.quark.cn', expirationDate: 50 },
      { name: '__puus', value: 'b1', domain: '.quark.cn', expirationDate: 100 },
      { name: '__puus', value: 'b2', domain: 'drive-pc.quark.cn', expirationDate: 300 },
      { name: '_UP_A', value: 'c1', domain: 'pan.quark.cn', expirationDate: 400 },
      { name: '_UP_A', value: 'c2', domain: '.quark.cn', expirationDate: 500 },
      { name: 'b-user-id', value: 'u1', domain: '.quark.cn', expirationDate: 600 },
      { name: 'b-user-id', value: 'u2', domain: 'pan.quark.cn', expirationDate: 700 },
      { name: 'ctoken', value: 't1', domain: '.quark.cn', expirationDate: 800 },
      { name: '__uid', value: 'x1', domain: '.quark.cn', expirationDate: 900 },
      { name: '__uid', value: 'x2', domain: 'pan.quark.cn', expirationDate: 950 },
      { name: 'sid', value: 's1', domain: 'pan.quark.cn', expirationDate: 960 },
      { name: 'isg', value: 'i1', domain: 'pan.quark.cn', expirationDate: 970 },
      { name: 'puus', value: 'p1', domain: '.quark.cn', expirationDate: 980 },
      { name: 'puus', value: 'p2', domain: 'drive-pc.quark.cn', expirationDate: 990 },
    ];
    const header = buildCookieHeader(list);
    const pairs = header.split('; ').map((s) => s.split('='));
    const names = pairs.map((p) => p[0]!);
    // 唯一
    expect(new Set(names).size).toBe(names.length);
    // 稳定排序（字典序）
    expect(names).toEqual([...names].sort());
    // 优先级生效：drive-pc > pan > 父域
    const get = (n: string): string => pairs.find((p) => p[0] === n)![1]!;
    expect(get('__pus')).toBe('a3');
    expect(get('__puus')).toBe('b2');
    expect(get('_UP_A')).toBe('c1');
    expect(get('b-user-id')).toBe('u2');
    expect(get('puus')).toBe('p2');
  });

  it('同样的输入永远得到同样的头（便于排障比对）', () => {
    const list: RawCookie[] = [
      { name: 'b', value: '2', domain: 'pan.quark.cn' },
      { name: 'a', value: '1', domain: 'pan.quark.cn' },
    ];
    expect(buildCookieHeader(list)).toBe(buildCookieHeader([...list].reverse()));
    expect(buildCookieHeader(list)).toBe('a=1; b=2');
  });
});

describe('Cookie 头合成：脏数据清理', () => {
  it('值里带分号 / 逗号 / 空白 / 控制字符 → 整条丢弃（否则整个头非法 → 400）', () => {
    const list: RawCookie[] = [
      { name: 'bad1', value: 'a;b', domain: 'pan.quark.cn' },
      { name: 'bad2', value: 'a,b', domain: 'pan.quark.cn' },
      { name: 'bad3', value: 'a b', domain: 'pan.quark.cn' },
      { name: 'bad4', value: 'a\nb', domain: 'pan.quark.cn' },
      { name: 'bad5', value: 'a\u0000b', domain: 'pan.quark.cn' },
      { name: 'good', value: 'ok', domain: 'pan.quark.cn' },
    ];
    expect(buildCookieHeader(list)).toBe('good=ok');
  });

  it('值里的 = 必须保留（__pus 这类 Base64 值天然带填充）', () => {
    const list: RawCookie[] = [
      { name: '__pus', value: 'QUJDREVGR0g=', domain: 'pan.quark.cn' },
      { name: '__puus', value: 'aGVsbG8=', domain: 'drive-pc.quark.cn' },
    ];
    const header = buildCookieHeader(list);
    expect(header).toContain('__pus=QUJDREVGR0g=');
    expect(header).toContain('__puus=aGVsbG8=');
  });

  it('名字里带分隔符 → 丢弃', () => {
    const list: RawCookie[] = [
      { name: 'bad;name', value: 'v', domain: 'pan.quark.cn' },
      { name: 'bad name', value: 'v', domain: 'pan.quark.cn' },
      { name: 'ok', value: 'v', domain: 'pan.quark.cn' },
    ];
    expect(buildCookieHeader(list)).toBe('ok=v');
  });

  it('空 name / 空 value 一律跳过', () => {
    const list: RawCookie[] = [
      { name: '', value: 'v', domain: 'pan.quark.cn' },
      { name: 'n', value: '', domain: 'pan.quark.cn' },
      { name: 'ok', value: 'v', domain: 'pan.quark.cn' },
    ];
    expect(buildCookieHeader(list)).toBe('ok=v');
  });

  it('空列表 → 空串（不是 "undefined" 或 ";"）', () => {
    expect(buildCookieHeader([])).toBe('');
  });
});

describe('请求 URL 前缀（HTTP 400/404 的第一个根因）', () => {
  it('api.ts 里所有 drive-pc 接口都带 /1/clouddrive 前缀', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(
      join(__dirname, '..', 'src', 'main', 'quark', 'api.ts'), 'utf8',
    );
    const lines = src.split('\n').filter((l) => l.includes('this.endpoint.apiBase}'));
    expect(lines.length).toBeGreaterThanOrEqual(5);
    for (const l of lines) {
      expect(l, `这行缺 /1/clouddrive 前缀：${l.trim()}`).toContain('QUARK_API_PREFIX');
    }
  });

  it('前缀常量本身是 /1/clouddrive（不是 /clouddrive 或 /1）', async () => {
    const mod = await import('../src/main/quark/api');
    expect(mod.QUARK_API_PREFIX).toBe('/1/clouddrive');
  });

  it('网盘接口带必需参数 pr=ucpro&fr=pc&uc_param_str=', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const raw = readFileSync(
      join(__dirname, '..', 'src', 'main', 'quark', 'api.ts'), 'utf8',
    );
    /** 只查**代码行**：文件头部的说明注释里也写着接口路径，整文件搜会误判。 */
    const code = raw.split('\n')
      .filter((l) => { const t = l.trim(); return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
      .join('\n');
    // file/sort、file/search、file、file/delete 四条都要带
    const need = ['file/sort?', 'file/search?', '/file?pr=', 'file/delete?'];
    for (const n of need) {
      const at = code.indexOf(n);
      expect(at, `找不到 ${n}`).toBeGreaterThan(-1);
      const around = code.slice(Math.max(0, at - 120), at + 220);
      expect(around, `${n} 缺 pr=ucpro&fr=pc&uc_param_str=`).toMatch(/pr=ucpro&fr=pc&uc_param_str=/);
    }
  });

  it('请求头带 Origin / Referer / Accept（夸克风控要求整套一致）', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(
      join(__dirname, '..', 'src', 'main', 'quark', 'api.ts'), 'utf8',
    );
    /**
     * `headers()` 现在接收可选的 UA 覆写参数（`file/download` / `v2/play`
     * 要用夸克客户端 UA），所以不能再按 `private headers()` 这个精确串定位。
     */
    const at = src.indexOf('private headers(');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 500);
    expect(body).toMatch(/Referer: 'https:\/\/pan\.quark\.cn\/'/);
    expect(body).toMatch(/Origin: 'https:\/\/pan\.quark\.cn'/);
    expect(body).toMatch(/Accept: 'application\/json, text\/plain, \*\/\*'/);
    expect(body).toMatch(/'User-Agent'/);
  });
});
