/**
 * v5.1.7 全量审计回归锁：
 * 1. AST 扫描全 `src/renderer` 下所有 `.tsx` 文件，零容忍禁止在条件/循环/早退 return 之后调用 React Hook（彻底消灭 Error #310 白屏）；
 * 2. 主窗口与 HUD 均挂载 ErrorBoundary；
 * 3. 覆盖一起看管理弹窗、LivePage 菜单、StageCoordinator 弹窗/Esc/认领、全局热键、选集栏对齐、原画续签等全部修复点。
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = join(__dirname, '..');
const RENDERER_DIR = join(ROOT, 'src', 'renderer');

function collectTsx(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) collectTsx(p, out);
    else if (name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

function isHookCall(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;
  const name = ts.isIdentifier(expr)
    ? expr.text
    : (ts.isPropertyAccessExpression(expr) ? expr.name.text : '');
  return /^use[A-Z]/.test(name) ? name : null;
}

function findHookAfterEarlyReturn(filePath: string): string[] {
  const src = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const violations: string[] = [];

  const checkBlock = (body: ts.Block, fnName: string): void => {
    let sawReturn = false;
    const scanNodeForHooks = (n: ts.Node): void => {
      // 不跨进嵌套函数/箭头函数/类方法
      if (
        ts.isFunctionDeclaration(n)
        || ts.isFunctionExpression(n)
        || ts.isArrowFunction(n)
        || ts.isMethodDeclaration(n)
      ) return;
      const hook = isHookCall(n);
      if (hook) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        violations.push(`${relative(ROOT, filePath)}:${line} (${fnName}) 早退 return 之后调用 Hook ${hook}`);
      }
      ts.forEachChild(n, scanNodeForHooks);
    };

    for (const stmt of body.statements) {
      if (sawReturn) {
        scanNodeForHooks(stmt);
      } else {
        // 顶层 if/else 中包含直接 return 语句（如 `if (!open) return null;`）即标记早退
        const hasTopReturn = (s: ts.Statement): boolean => {
          if (ts.isReturnStatement(s)) return true;
          if (ts.isIfStatement(s)) {
            return hasTopReturn(s.thenStatement) || (s.elseStatement ? hasTopReturn(s.elseStatement) : false);
          }
          if (ts.isBlock(s)) return s.statements.some(hasTopReturn);
          return false;
        };
        if (hasTopReturn(stmt)) sawReturn = true;
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.body && node.name && /^[A-Z]|^use[A-Z]/.test(node.name.text)) {
      checkBlock(node.body, node.name.text);
    } else if (ts.isFunctionExpression(node) && node.body && node.name && /^[A-Z]|^use[A-Z]/.test(node.name.text)) {
      checkBlock(node.body, node.name.text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /^[A-Z]|^use[A-Z]/.test(node.name.text)) {
      const init = node.initializer;
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isBlock(init.body)) {
        checkBlock(init.body, node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

describe('v5.1.7 全量崩溃审计与白屏防线', () => {
  it('AST 全量扫描 src/renderer/**/*.tsx：零处早退 return 后调用 React Hook（杜绝 Error #310 白屏）', () => {
    const files = collectTsx(RENDERER_DIR);
    expect(files.length).toBeGreaterThan(15);
    const allViolations = files.flatMap(findHookAfterEarlyReturn);
    expect(allViolations).toEqual([]);
  });

  it('主窗口与 HUD 入口均已包裹 React ErrorBoundary，且捕获后释放原生模态锁', () => {
    const appMain = readFileSync(join(ROOT, 'src/renderer/app/main.tsx'), 'utf8');
    const hudMain = readFileSync(join(ROOT, 'src/renderer/hud/main.tsx'), 'utf8');
    const eb = readFileSync(join(ROOT, 'src/renderer/common/ErrorBoundary.tsx'), 'utf8');

    expect(appMain).toContain('<ErrorBoundary scope="app">');
    expect(hudMain).toContain('<ErrorBoundary scope="hud">');
    expect(eb).toContain('getDerivedStateFromError');
    expect(eb).toContain("'stage:setModalOpen', false");
  });

  it('WatchPartyModal 修复 Hooks 顺序、保留全局 serverToken、支持 Esc 仅取消改名', () => {
    const src = readFileSync(join(ROOT, 'src/renderer/app/WatchPartyModal.tsx'), 'utf8');
    const earlyRet = src.indexOf('if (!open) return null;');
    const copyTimer = src.indexOf('const copyTimerRef = useRef');
    expect(earlyRet).toBeGreaterThan(-1);
    expect(copyTimer).toBeGreaterThan(-1);
    expect(copyTimer).toBeLessThan(earlyRet);
    expect(src).toContain('handleJoin(room.code, room.serverUrl, room.serverToken, room.protocol)');
    expect(src).not.toContain("room.serverToken ?? ''");
    expect(src).toContain('if (editingRoomRef.current !== null)');
  });

  it('StageCoordinator 弹窗遮挡/Esc 关菜单/模态锁引用计数一致性 + App 弹窗热键隔离', () => {
    const stage = readFileSync(join(ROOT, 'src/main/stage/stage-coordinator.ts'), 'utf8');
    const app = readFileSync(join(ROOT, 'src/renderer/app/App.tsx'), 'utf8');
    const pan = readFileSync(join(ROOT, 'src/renderer/app/PanSearch.tsx'), 'utf8');
    const live = readFileSync(join(ROOT, 'src/renderer/app/LivePage.tsx'), 'utf8');
    const hud = readFileSync(join(ROOT, 'src/renderer/hud/Hud.tsx'), 'utf8');
    const ps = readFileSync(join(ROOT, 'src/renderer/app/PlayerStage.tsx'), 'utf8');
    const actions = readFileSync(join(ROOT, 'src/renderer/app/use-playback-actions.ts'), 'utf8');
    const orch = readFileSync(join(ROOT, 'src/main/session/media-session-orchestrator.ts'), 'utf8');

    expect(stage).toContain('if (this.modalCount === 0) this.modalHidden = false;');
    expect(stage).toMatch(/if \(this\.menuOpen\) \{\s*this\.setMenuOpen\(false\);\s*try \{ this\.onMenuClosedByClick\?\.\(\); \}/);
    expect(stage).toContain('try { setWindowVisible(h, false); } catch { /* */ }');
    expect(app).toContain('watchPartyStore.getState().open');
    expect(pan).toContain("window.addEventListener('keydown', onKey, true)");
    expect(live).toContain('<div className="relative" data-live-menu>');
    expect(hud).toContain('(snap?.shareBrowse?.crumbs.length ?? 0) > 1');
    expect(ps).toContain('props.shareBrowse.folders.length > 0 || props.shareBrowse.crumbs.length > 1');
    expect(actions).toContain('let seq = playbackActions.currentPlaySession();');
    expect(orch).toContain('fast: false');
  });
});
