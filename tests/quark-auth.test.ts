/**
 * L1 单测：**凭证安全 + Cookie 采集口径 + 登录标志预筛**。
 *
 * 这里不启动 Electron（`safeStorage` 需要 app ready），所以：
 *  · 加密/解密的真实链路在 `tools/verify-stage2.cjs` 里用真 Electron 验；
 *  · 本文件验证**纯逻辑**部分：redact 不泄漏 Cookie、采集范围、预筛条件。
 *
 * 关键的"绝不泄漏"断言：`redact()` 处理过的字符串里不能再出现 Cookie 值。
 */
import { describe, it, expect } from 'vitest';
import { hasLoginMarkers, redact, QUARK_PARTITION, QUARK_LOGIN_URL, defaultCredPath } from '../src/main/quark/auth';

describe('凭证脱敏（防日志泄漏）', () => {
  it('redact 抹掉典型夸克鉴权字段的值', () => {
    const cookie = '__pus=ABCDEF123456; __puus=GHIJKL789; _UP_A=MNOPQR000; b-user-id=1234';
    const out = redact('请求失败 cookie=' + cookie);
    expect(out).not.toContain('ABCDEF123456');
    expect(out).not.toContain('GHIJKL789');
    expect(out).not.toContain('MNOPQR000');
    expect(out).toContain('<redacted>');
    // 字段名要保留（便于排查是哪个字段的问题）
    expect(out).toContain('__pus');
  });

  it('redact 抹掉 shape 像 k=v 的长值', () => {
    const out = redact('token: session=abcdefghijklmnop');
    expect(out).not.toContain('abcdefghijklmnop');
  });

  it('redact 不动普通文本（不误伤日志）', () => {
    const s = '登录窗口已关闭，用时 3200ms';
    expect(redact(s)).toBe(s);
  });

  it('redact 对空串/无 cookie 文本安全', () => {
    expect(redact('')).toBe('');
    expect(redact('nothing here')).toBe('nothing here');
  });
});

describe('登录标志预筛（减少无效请求）', () => {
  it('包含 ≥2 个标志字段才算"可能已登录"', () => {
    expect(hasLoginMarkers('__pus=a; __puus=b')).toBe(true);
    expect(hasLoginMarkers('__pus=a; _UP_A=b')).toBe(true);
    expect(hasLoginMarkers('__pus=a; b-user-id=1')).toBe(true);
  });

  it('只有 1 个标志 → false（半成品 Cookie）', () => {
    expect(hasLoginMarkers('__pus=a')).toBe(false);
    expect(hasLoginMarkers('_UP_A=only-one')).toBe(false);
  });

  it('完全没有标志 → false', () => {
    expect(hasLoginMarkers('other=1; something=2')).toBe(false);
    expect(hasLoginMarkers('')).toBe(false);
  });

  it('标志字段名必须完整（不能是别的字段的一部分）', () => {
    // `x__pus=` 不该被当成 `__pus=`
    expect(hasLoginMarkers('x__pus=a; y__puus=b')).toBe(false);
  });
});

describe('常量口径', () => {
  it('隔离分区名固定（改它会让老用户掉登录）', () => {
    expect(QUARK_PARTITION).toBe('persist:quark-auth');
  });

  it('登录页是 pan.quark.cn（不是别的域名）', () => {
    expect(QUARK_LOGIN_URL).toBe('https://pan.quark.cn/');
  });

  it('凭证文件默认在 userData 下且是 .enc 后缀', () => {
    const p = defaultCredPath('C:/Users/x/AppData/Roaming/starbase-v3');
    expect(p.endsWith('quark-credentials.enc')).toBe(true);
    expect(p).toContain('starbase-v3');
  });
});

describe('源码静态守卫（加密与采集口径）', () => {
  it('凭证必须走 safeStorage.encryptString，禁止明文写盘', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'main', 'quark', 'auth.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    expect(src).toContain('safeStorage.encryptString');
    expect(src).toContain('safeStorage.decryptString');
    expect(src).toContain('isEncryptionAvailable');
    // saveCreds 里必须是 encryptString(JSON.stringify(...))，不能直接把 cookie 写文件
    expect(src).not.toMatch(/writeFileSync\([^)]*creds\.cookie/);
  });

  it('Cookie 采集范围是整个 quark.cn 域（不是只 pan.quark.cn）', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'main', 'quark', 'auth.ts'), 'utf8');
    // 必须是 domain: 'quark.cn'（父域，含所有子域）
    expect(src).toMatch(/cookies\.get\(\{\s*domain:\s*'quark\.cn'\s*\}\)/);
    // 绝不能只按 pan.quark.cn 过滤（会漏 drive-pc 的鉴权字段）
    expect(src).not.toMatch(/cookies\.get\(\{\s*domain:\s*'pan\.quark\.cn'/);
  });

  it('先验证再保存（verify 通过才 saveCreds）', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'main', 'quark', 'auth.ts'), 'utf8');
    // verify 调用必须出现在 saveCreds 之前
    const verifyAt = src.indexOf('await this.opts.verify(');
    const saveAt = src.indexOf('this.saveCreds({');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(saveAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeLessThan(saveAt);
    // 且必须用 st.loggedIn 做闸门
    expect(src).toMatch(/if \(st && st\.loggedIn\)/);
  });

  it('登出会同时清凭证文件与分区 Cookie', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'main', 'quark', 'auth.ts'), 'utf8');
    expect(src).toMatch(/async logout\(\)[\s\S]{0,600}rmSync\(this\.opts\.credPath/);
    expect(src).toMatch(/async logout\(\)[\s\S]{0,900}clearStorageData/);
  });

  it('UA 会去掉 Electron 标识（否则风控识别为客户端伪造）', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'src', 'main', 'quark', 'auth.ts'), 'utf8');
    expect(src).toMatch(/replace\(\/\\sElectron\\\//);
    expect(src).toContain('starbase-v3');
  });
});
