'use strict';
/**
 * **CDP 极简客户端**（零依赖，Node 24 自带 WebSocket）。
 *
 * 只做验收需要的事：连上渲染进程 → Runtime.evaluate 执行表达式 / Input.dispatch* 真实输入。
 * 走 DevTools 协议而不是注入内部钩子，量到的就是**用户真点到的那个渲染进程**。
 */
const http = require('node:http');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('JSON 解析失败: ' + body.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => { req.destroy(new Error('HTTP 超时')); });
  });
}

/** 等 DevTools 端口可用，返回 target 列表 */
async function waitTargets(port, timeoutMs = 30000) {
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await httpGetJson(`http://127.0.0.1:${port}/json/list`);
      if (Array.isArray(list) && list.length) return list;
    } catch (e) { lastErr = e; }
    await sleep(300);
  }
  throw new Error('等不到 DevTools 端口 ' + port + '：' + (lastErr ? lastErr.message : ''));
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    /** CDP 事件订阅（`Runtime.exceptionThrown` 等）：排查渲染层静默崩掉用 */
    this.listeners = new Map();
    /** 已超时/作废的请求 id：迟到的响应必须丢弃，不能串到新请求上 */
    this.abandoned = new Set();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); }
      catch { return; }
      if (!msg.id) {
        const arr = this.listeners.get(msg.method);
        if (arr) for (const fn of arr) { try { fn(msg.params, msg); } catch { /* */ } }
        return;
      }
      if (this.abandoned.has(msg.id)) { this.abandoned.delete(msg.id); return; }
      if (this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message + ' ' + JSON.stringify(msg.error.data || '')));
        else p.resolve(msg.result);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket 连接超时')), 10000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error('WebSocket 连接失败: ' + (e.message || ''))); }, { once: true });
    });
    return new Cdp(ws);
  }

  /** 订阅 CDP 事件（返回退订函数） */
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
    return () => {
      const arr = this.listeners.get(method) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    };
  }

  send(method, params = {}, timeoutMs = 20000) {
    const id = this.id++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        /**
         * ⚠ **超时后必须把迟到的响应丢掉**（v3.3.1）。
         *
         * 旧实现只 `pending.delete(id)`，但 CDP 的响应**仍会回来**。
         * 如果之后有新请求复用了同一个解析槽位（或上层重试时页面恰好
         * 还在跑旧表达式），迟到的 `result` 就会被当成新请求的答案
         * —— 真机表现是"双击成功了、日志也有 `sb-click`，
         * 但 `mpv:state` 读出 `null`"，整条门禁因此假失败。
         *
         * 现在超时后保留一个"墓碑"标记：迟到的响应被静默丢弃，
         * 绝不会串到别的请求上。
         */
        this.pending.delete(id);
        this.abandoned.add(id);
        reject(new Error('CDP 超时: ' + method));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * 在页面里跑表达式，返回 JSON 值。
   *
   * **CDP 超时自动重试一次**（v3.3.1）。真机踩到：主进程在 `mpv:stop` /
   * 4K 起播 / 流代理灌缓存期间忙住，渲染进程的 `Runtime.evaluate` 会
   * 排队 20 秒不返回 —— 旧实现直接 `reject`，整份门禁在那一点 FATAL 退出，
   * 后面所有断言全部作废（`verify:pan` 就这么废过一轮）。
   * 超时属于"页面忙"，不是"页面坏了"：重发一次即可（表达式都是幂等查询）。
   * 页面表达式**自己**抛错仍然照常抛（那是真的 bug，不能吞）。
   */
  async eval(expression, awaitPromise = false, timeoutMs = 20000) {
    let lastErr = null;
    /**
     * 超时重试最多 2 次，但**整体预算封顶**：主进程真卡住时（上游请求挂死），
     * 单次调用最多等 `timeoutMs`，重试再等一轮就返回；否则 60 次轮询 × 40 秒
     * 会把门禁拖成十几分钟，看起来像"卡死"。
     */
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await this.send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise,
          userGesture: true,
        }, timeoutMs);
        if (r.exceptionDetails) {
          throw new Error('页面表达式抛错: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
        }
        return r.result?.value;
      } catch (e) {
        lastErr = e;
        /** 只有"超时"重试；页面抛错与其他协议错误立即上抛 */
        if (!/CDP 超时/.test(String(e && e.message))) throw e;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw lastErr;
  }

  /** 真实鼠标点击页面元素中心（走 Input.dispatchMouseEvent，和真人点一样） */
  async clickSelector(selector, opts = {}) {
    const box = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, text: (el.textContent || '').trim().slice(0, 40) };
    })()`);
    if (!box) throw new Error('找不到元素: ' + selector);
    const x = Math.round(box.x), y = Math.round(box.y);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(opts.holdMs || 40);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return { x, y, ...box };
  }

  /** 真实键盘按一下（含 keyDown/keyUp） */
  async pressKey(key, opts = {}) {
    const map = {
      ' ': { code: 'Space', key: ' ', text: ' ' },
      Escape: { code: 'Escape', key: 'Escape' },
      f: { code: 'KeyF', key: 'f', text: 'f' },
      m: { code: 'KeyM', key: 'm', text: 'm' },
      ArrowLeft: { code: 'ArrowLeft', key: 'ArrowLeft' },
      ArrowRight: { code: 'ArrowRight', key: 'ArrowRight' },
      ArrowUp: { code: 'ArrowUp', key: 'ArrowUp' },
      ArrowDown: { code: 'ArrowDown', key: 'ArrowDown' },
    };
    const d = map[key];
    if (!d) throw new Error('未支持的按键: ' + key);
    const base = {
      key: d.key, code: d.code, windowsVirtualKeyCode: vkOf(key),
      nativeVirtualKeyCode: vkOf(key),
    };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (d.text) await this.send('Input.dispatchKeyEvent', { type: 'char', ...base, text: d.text, unmodifiedText: d.text });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(opts.waitMs || 60);
  }

  close() { try { this.ws.close(); } catch { /* */ } }
}

function vkOf(key) {
  switch (key) {
    case ' ': return 32;
    case 'Escape': return 27;
    case 'f': return 70;
    case 'm': return 77;
    case 'ArrowLeft': return 37;
    case 'ArrowRight': return 39;
    case 'ArrowUp': return 38;
    case 'ArrowDown': return 40;
    default: return 0;
  }
}

module.exports = { Cdp, waitTargets, sleep };
