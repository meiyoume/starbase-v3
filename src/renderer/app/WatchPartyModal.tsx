/**
 * **星幕一起看（Watch Party）双人同步房间弹窗**（v4.5.0）。
 *
 * 围绕情侣 / 异地好友高频观影场景设计：
 *  1. **永久记忆房间**：建房或加入一次后自动记住并置顶，下次打开直接点「一键重回」，
 *     或勾选「下次打开软件自动重连上次房间」，再也不用每次复制粘贴分享码；
 *  2. **极简分享码**：6 位无混淆短码（如 `K7M3P9`），支持一键复制口令 `星幕一起看 #K7M3P9`；
 *  3. **双向共控**：默认两人都能点暂停、开始、拖进度、换集、切电视台（可选切为「仅房主可操控」）；
 *  4. **实时互动**：快捷表情/短语气泡直达对方屏幕（含全屏 HUD 提示）。
 */
import { memo, useEffect, useState } from 'react';
import {
  formatWatchPartyInvite,
  type WatchPartyProtocol,
  type WatchPartySavedRoom,
} from '../../shared/watch-party';
import { formatErrorMessage } from '../../shared/format-error';
import { bridge } from './bridge';
import { useStore } from '../store/create-store';
import { uiActions, uiStore } from '../store/ui-store';
import { playbackStore } from '../store/playback-store';
import { watchPartyActions, watchPartyStore } from '../store/watch-party-store';

const QUICK_PHRASES = ['等我一下~', '哈哈哈哈', '这里好好看！', '❤️', '换部片看？'] as const;

function fmtMediaKind(kind: string): string {
  if (kind === 'quark-share') return '夸克剧集';
  if (kind === 'live') return '电视台直播';
  return '本地视频';
}

export const WatchPartyModal = memo(function WatchPartyModal(): JSX.Element | null {
  const open = useStore(watchPartyStore, (s) => s.open);
  const state = useStore(watchPartyStore, (s) => s.state);
  const chatLog = useStore(watchPartyStore, (s) => s.chatLog);
  const localPlaying = useStore(playbackStore, (s) => s.playing);
  const curNav = useStore(uiStore, (s) => s.nav);

  const [nickInput, setNickInput] = useState(state.nick);
  const [codeInput, setCodeInput] = useState('');
  const [serverInput, setServerInput] = useState(state.serverUrl);
  const [tokenInput, setTokenInput] = useState(state.serverToken);
  const [showAdvanced, setShowAdvanced] = useState(!state.serverUrl);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [editingRoom, setEditingRoom] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');

  useEffect(() => {
    if (!open) return;
    setNickInput(state.nick);
    setServerInput(state.serverUrl);
    setTokenInput(state.serverToken);
    setShowAdvanced(!state.serverUrl);
  }, [open, state.nick, state.serverUrl, state.serverToken]);

  useEffect(() => {
    if (!open) return;
    void bridge().invoke('stage:setModalOpen', true).catch(() => { /* */ });
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        watchPartyActions.close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      void bridge().invoke('stage:setModalOpen', false).catch(() => { /* */ });
    };
  }, [open]);

  if (!open) return null;

  const connected = state.status === 'connected' && !!state.roomCode;
  const connecting = state.status === 'connecting' || state.status === 'reconnecting';
  const currentSaved = state.savedRooms.find((r) => r.code === state.roomCode) ?? null;

  const saveNickIfChanged = async (): Promise<void> => {
    const clean = nickInput.trim();
    if (!clean || clean === state.nick) return;
    try {
      const next = await bridge().invoke('party:updateConfig', { nick: clean });
      watchPartyActions.setState(next);
    } catch { /* */ }
  };

  const handleCreate = async (): Promise<void> => {
    if (busy) return;
    const srv = serverInput.trim() || state.serverUrl;
    if (!srv) {
      setShowAdvanced(true);
      uiActions.pushToast('建房需先填写自建同步服务器地址（如 ws://你的服务器:18920）；若加入对方房间，直接粘贴完整口令即可', 'error');
      return;
    }
    setBusy(true);
    try {
      const r = await bridge().invoke('party:connect', {
        create: true,
        nick: nickInput.trim() || state.nick,
        serverUrl: srv,
        serverToken: tokenInput.trim() || state.serverToken,
      });
      if (!r.ok) {
        uiActions.pushToast(r.error.message, 'error');
        return;
      }
      watchPartyActions.setState(r.data);
      uiActions.pushToast(`已创建专属房间 #${r.data.roomCode}，点「复制分享码」私发给对方即可`);
    } catch (e) {
      uiActions.pushToast(formatErrorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleJoin = async (
    rawCode: string,
    customServer?: string,
    customToken?: string,
    customProtocol?: WatchPartyProtocol,
  ): Promise<void> => {
    if (busy) return;
    const trimmed = rawCode.trim();
    if (!trimmed) {
      uiActions.pushToast('请先输入分享码或粘贴手机/电脑端复制的完整口令', 'error');
      return;
    }
    setBusy(true);
    try {
      const r = await bridge().invoke('party:connect', {
        create: false,
        code: trimmed,
        nick: nickInput.trim() || state.nick,
        serverUrl: customServer ?? (serverInput.trim() || state.serverUrl),
        serverToken: customToken ?? (tokenInput.trim() || state.serverToken),
        ...(customProtocol ? { protocol: customProtocol } : {}),
      });
      if (!r.ok) {
        uiActions.pushToast(r.error.message, 'error');
        return;
      }
      watchPartyActions.setState(r.data);
      setCodeInput('');
      uiActions.pushToast(`已进入房间 #${r.data.roomCode}（已永久记住，下次点「一键重回」即可）`);
    } catch (e) {
      uiActions.pushToast(formatErrorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePushCurrent = async (): Promise<void> => {
    try {
      const r = await bridge().invoke('party:pushCurrentMedia');
      if (!r.ok) {
        uiActions.pushToast(r.error.message, 'error');
        return;
      }
      uiActions.pushToast('已把当前正在播放的内容推送给房间');
    } catch (e) {
      uiActions.pushToast(formatErrorMessage(e), 'error');
    }
  };

  const handleLeave = async (): Promise<void> => {
    try {
      const next = await bridge().invoke('party:leave');
      watchPartyActions.setState(next);
      watchPartyActions.clearChat();
      uiActions.pushToast('已退出一起看房间（房号已保存在记忆列表）');
    } catch (e) {
      uiActions.pushToast(formatErrorMessage(e), 'error');
    }
  };

  const handleCopyInvite = async (): Promise<void> => {
    const invite = formatWatchPartyInvite(
      state.roomCode,
      state.serverUrl,
      state.serverToken,
      state.protocol,
      state.nick,
    );
    try {
      await navigator.clipboard.writeText(invite);
      setCopied(true);
      uiActions.pushToast(
        state.protocol === 'starbase-sync'
          ? '已复制手机/电脑通用专属口令（安卓星幕影院与电脑版粘贴一次即永久记住）'
          : '已复制专属邀请口令（内含服务器与通行密钥，请仅私发给对方，粘贴一次即永久记住）',
      );
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      uiActions.pushToast(`分享码：${state.roomCode}（请手动复制）`);
    }
  };

  const toggleAutoReconnect = async (checked: boolean): Promise<void> => {
    try {
      const next = await bridge().invoke('party:updateConfig', { autoReconnect: checked });
      watchPartyActions.setState(next);
    } catch { /* */ }
  };

  const toggleHostOnly = async (hostOnly: boolean): Promise<void> => {
    try {
      const r = await bridge().invoke('party:setHostOnly', hostOnly);
      if (!r.ok) uiActions.pushToast(r.error.message, 'error');
    } catch (e) {
      uiActions.pushToast(formatErrorMessage(e), 'error');
    }
  };

  const togglePin = async (room: WatchPartySavedRoom): Promise<void> => {
    try {
      const next = await bridge().invoke('party:updateSavedRoom', room.code, { pinned: !room.pinned });
      watchPartyActions.setState(next);
    } catch { /* */ }
  };

  const commitRoomLabel = async (code: string): Promise<void> => {
    const clean = editingLabel.trim();
    setEditingRoom(null);
    if (!clean) return;
    try {
      const next = await bridge().invoke('party:updateSavedRoom', code, { label: clean });
      watchPartyActions.setState(next);
    } catch { /* */ }
  };

  const removeSaved = async (code: string): Promise<void> => {
    try {
      const next = await bridge().invoke('party:removeSavedRoom', code);
      watchPartyActions.setState(next);
    } catch { /* */ }
  };

  const sendChatText = async (text: string): Promise<void> => {
    const t = text.trim();
    if (!t) return;
    try {
      const r = await bridge().invoke('party:sendChat', t);
      if (!r.ok) {
        uiActions.pushToast(r.error.message, 'error');
        return;
      }
      watchPartyActions.appendChat(`${state.nick || '我'} (我)`, t, Date.now());
      setChatInput('');
    } catch (e) {
      uiActions.pushToast(formatErrorMessage(e), 'error');
    }
  };

  return (
    <div
      data-role="watch-party-modal"
      className="fixed inset-0 z-[65] flex items-center justify-center p-4"
      style={{ background: 'rgba(6, 8, 14, 0.56)', backdropFilter: 'blur(3px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) watchPartyActions.close();
      }}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl shadow-2xl"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
      >
        {/* 头部 */}
        <div
          className="flex shrink-0 items-center justify-between gap-3 px-5 py-4"
          style={{ borderBottom: '1px solid var(--line)' }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="grid h-9 w-9 shrink-0 place-items-center rounded-xl"
              style={{ background: 'rgba(244, 63, 94, 0.14)', color: '#e11d48' }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
              </svg>
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[15px] font-bold">
                <span>一起看 · 跨端同步影院</span>
                {connected ? (
                  <>
                    <span
                      className="rounded-full px-2 py-0.5 text-[10.5px] font-medium tabular-nums"
                      style={{ background: 'rgba(16, 185, 129, 0.14)', color: '#10b981' }}
                    >
                      已连接{state.rttMs > 0 ? ` · ${state.rttMs}ms` : ''}
                    </span>
                    {state.protocol === 'starbase-sync' ? (
                      <span
                        className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                        style={{ background: 'rgba(59, 130, 246, 0.14)', color: '#3b82f6' }}
                      >
                        手机/电脑互通
                      </span>
                    ) : null}
                  </>
                ) : connecting ? (
                  <span
                    className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={{ background: 'rgba(245, 158, 11, 0.16)', color: '#f59e0b' }}
                  >
                    {state.status === 'reconnecting' ? '正在重连…' : '连接中…'}
                  </span>
                ) : null}
              </div>
              <div className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
                支持手机+电脑最多 8 台设备同房 · 暂停、开始、进度、选集与电视台实时同步 · 自动记住专属房间
              </div>
            </div>
          </div>

          <button
            type="button"
            data-role="watch-party-close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
            style={{ background: 'var(--surface-2)', color: 'var(--ink-soft)' }}
            title="关闭 (Esc)"
            onClick={() => watchPartyActions.close()}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* 主体 */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {state.error && !connected ? (
            <div
              className="rounded-xl px-3.5 py-2.5 text-[12px]"
              style={{ background: 'rgba(239,68,68,.1)', color: '#ef4444', border: '1px solid rgba(239,68,68,.24)' }}
            >
              {state.error}
            </div>
          ) : null}

          {!connected ? (
            <>
              {/* 昵称设置 */}
              <div className="flex items-center gap-2.5">
                <label className="shrink-0 text-[12.5px] font-medium" style={{ color: 'var(--ink-soft)' }}>
                  我的昵称
                </label>
                <input
                  data-role="watch-party-nick"
                  className="min-w-0 flex-1 rounded-xl px-3 py-1.5 text-[13px] outline-none"
                  style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                  maxLength={20}
                  placeholder="例如：小宇 / 宝贝"
                  value={nickInput}
                  onChange={(e) => setNickInput(e.currentTarget.value)}
                  onBlur={() => void saveNickIfChanged()}
                />
              </div>

              {/* 记忆房间列表（无需重复复制分享码） */}
              {state.savedRooms.length > 0 ? (
                <div className="space-y-2" data-role="watch-party-saved-list">
                  <div className="flex items-center justify-between">
                    <span className="text-[12.5px] font-semibold">已记住的专属房间（点一下直接重回）</span>
                    <span className="text-[11px]" style={{ color: 'var(--ink-mute)' }}>
                      不用再复制分享码
                    </span>
                  </div>
                  <div className="space-y-2">
                    {state.savedRooms.map((room) => (
                      <div
                        key={room.code}
                        data-role="watch-party-saved-room"
                        data-room-code={room.code}
                        className="flex items-center gap-2.5 rounded-xl px-3 py-2.5"
                        style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
                      >
                        <button
                          type="button"
                          title={room.pinned ? '取消置顶' : '置顶为专属房'}
                          className="text-[14px] leading-none"
                          style={{ color: room.pinned ? '#f59e0b' : 'var(--ink-mute)' }}
                          onClick={() => void togglePin(room)}
                        >
                          {room.pinned ? '★' : '☆'}
                        </button>

                        <div className="min-w-0 flex-1">
                          {editingRoom === room.code ? (
                            <input
                              autoFocus
                              className="w-full rounded px-1.5 py-0.5 text-[12.5px] outline-none"
                              style={{ background: 'var(--surface)', border: '1px solid var(--accent)', color: 'var(--ink)' }}
                              value={editingLabel}
                              maxLength={24}
                              onChange={(e) => setEditingLabel(e.currentTarget.value)}
                              onBlur={() => void commitRoomLabel(room.code)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void commitRoomLabel(room.code);
                                if (e.key === 'Escape') setEditingRoom(null);
                              }}
                            />
                          ) : (
                            <div
                              className="cursor-pointer truncate text-[13px] font-semibold"
                              title="双击修改房间备注名"
                              onDoubleClick={() => { setEditingRoom(room.code); setEditingLabel(room.label); }}
                            >
                              {room.label}
                            </div>
                          )}
                          <div className="mt-0.5 flex items-center gap-2 text-[11px]" style={{ color: 'var(--ink-mute)' }}>
                            <span className="font-mono font-semibold tracking-wider" style={{ color: 'var(--accent)' }}>
                              #{room.code}
                            </span>
                            <button
                              type="button"
                              className="hover:underline"
                              onClick={() => { setEditingRoom(room.code); setEditingLabel(room.label); }}
                            >
                              改名
                            </button>
                            <button
                              type="button"
                              className="hover:underline"
                              onClick={() => void removeSaved(room.code)}
                            >
                              删除
                            </button>
                          </div>
                        </div>

                        <button
                          type="button"
                          data-role="watch-party-rejoin-btn"
                          disabled={busy || connecting}
                          className="shrink-0 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition-opacity disabled:opacity-60"
                          style={{ background: '#e11d48' }}
                          onClick={() => void handleJoin(room.code, room.serverUrl, room.serverToken, room.protocol)}
                        >
                          一键重回
                        </button>
                      </div>
                    ))}
                  </div>

                  {state.lastRoomCode ? (
                    <label
                      className="flex cursor-pointer items-center gap-2 pt-0.5 text-[12px]"
                      style={{ color: 'var(--ink-soft)' }}
                    >
                      <input
                        type="checkbox"
                        data-role="watch-party-auto-reconnect"
                        checked={state.autoReconnect}
                        onChange={(e) => void toggleAutoReconnect(e.currentTarget.checked)}
                      />
                      <span>下次打开星幕时自动重回房间 #{state.lastRoomCode}</span>
                    </label>
                  ) : null}
                </div>
              ) : null}

              {/* 创建或输入分享码 */}
              <div
                className="space-y-3 rounded-2xl p-4"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold">首次配对 · 跨端专属口令连接</div>
                    <div className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
                      支持手机安卓版与电脑版直接互通：粘贴对方复制的「STARBASE-SYNC://」口令或分享码即可永久记住
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  data-role="watch-party-create-btn"
                  disabled={busy || connecting}
                  className="flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-[13px] font-semibold text-white transition-opacity disabled:opacity-60"
                  style={{ background: 'var(--accent)' }}
                  onClick={() => void handleCreate()}
                >
                  <span>创建专属房间（支持手机+电脑最多 8 台设备同房）</span>
                </button>

                <div className="flex items-center gap-2">
                  <input
                    data-role="watch-party-code-input"
                    className="min-w-0 flex-1 rounded-xl px-3 py-2 text-[13px] outline-none"
                    style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                    placeholder="粘贴手机/电脑口令（STARBASE-SYNC://…）或 6 位分享码"
                    value={codeInput}
                    onChange={(e) => setCodeInput(e.currentTarget.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void handleJoin(codeInput); }}
                  />
                  <button
                    type="button"
                    data-role="watch-party-join-btn"
                    disabled={busy || connecting || !codeInput.trim()}
                    className="shrink-0 rounded-xl px-4 py-2 text-[12.5px] font-semibold transition-opacity disabled:opacity-50"
                    style={{ background: 'var(--surface)', border: '1px solid var(--accent)', color: 'var(--accent)' }}
                    onClick={() => void handleJoin(codeInput)}
                  >
                    加入房间
                  </button>
                </div>
              </div>

              {/* 私有同步服务器设置（默认已配好时自动折叠，首次使用者可填写自建中继或直接粘贴对方口令） */}
              <div>
                <button
                  type="button"
                  className="text-[11.5px] hover:underline"
                  style={{ color: 'var(--ink-mute)' }}
                  onClick={() => setShowAdvanced((v) => !v)}
                >
                  {showAdvanced
                    ? '▾ 收起私有同步服务器设置'
                    : `▸ 同步服务器设置（${state.serverUrl ? '已配置私有中继' : '未配置'}）`}
                </button>
                {showAdvanced ? (
                  <div
                    className="mt-2 space-y-2 rounded-xl p-3"
                    style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
                  >
                    <div className="text-[11px]" style={{ color: 'var(--ink-mute)' }}>
                      如果对方已给你发了完整邀请口令，直接粘贴到上方「加入房间」即可，无需手动填写这里；
                      自己建房请填写自建中继地址（见仓库 <code className="font-mono">server/watch-party/server.py</code>）。
                    </div>
                    <input
                      data-role="watch-party-server-input"
                      className="w-full rounded-lg px-2.5 py-1.5 font-mono text-[12px] outline-none"
                      style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                      placeholder="服务器地址，例如 ws://你的VPS或域名:18920"
                      value={serverInput}
                      onChange={(e) => setServerInput(e.currentTarget.value)}
                    />
                    <div className="flex items-center gap-2">
                      <input
                        data-role="watch-party-token-input"
                        type="password"
                        className="min-w-0 flex-1 rounded-lg px-2.5 py-1.5 font-mono text-[12px] outline-none"
                        style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                        placeholder="访问密钥（WP_TOKEN，仅允许持密钥的人连入你的 VPS）"
                        value={tokenInput}
                        onChange={(e) => setTokenInput(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        className="shrink-0 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium"
                        style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--accent)' }}
                        onClick={() => {
                          void bridge().invoke('party:updateConfig', {
                            serverUrl: serverInput.trim(),
                            serverToken: tokenInput.trim(),
                          }).then((next) => {
                            watchPartyActions.setState(next);
                            uiActions.pushToast('已保存同步服务器配置');
                          });
                        }}
                      >
                        保存
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <>
              {/* 已连接：分享码大卡片 */}
              <div
                className="rounded-2xl p-4"
                style={{
                  background: 'linear-gradient(135deg, rgba(244,63,94,0.10), rgba(59,130,246,0.08))',
                  border: '1px solid rgba(244,63,94,0.26)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
                      {state.protocol === 'starbase-sync'
                        ? '手机/电脑互通专属房间（已永久记住，安卓版和电脑版粘贴同一口令即可入房）'
                        : '专属房间分享码（已自动记忆，下次直接点「一键重回」）'}
                    </div>
                    <div
                      data-role="watch-party-room-code"
                      className={`mt-0.5 select-all font-mono font-bold ${state.roomCode.length > 10 ? 'text-[18px] tracking-[0.06em]' : 'text-[26px] tracking-[0.18em]'}`}
                      style={{ color: 'var(--ink)' }}
                    >
                      {state.roomCode}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-role="watch-party-copy-btn"
                    className="rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white transition-colors"
                    style={{ background: copied ? '#10b981' : '#e11d48' }}
                    onClick={() => void handleCopyInvite()}
                  >
                    {copied ? '已复制 ✓' : (state.protocol === 'starbase-sync' ? '复制跨端口令' : '复制分享码')}
                  </button>
                </div>

                {currentSaved ? (
                  <div className="mt-3 flex items-center gap-2 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
                    <span>房间备注：</span>
                    {editingRoom === currentSaved.code ? (
                      <input
                        autoFocus
                        className="rounded px-2 py-0.5 text-[12px] outline-none"
                        style={{ background: 'var(--surface)', border: '1px solid var(--accent)', color: 'var(--ink)' }}
                        value={editingLabel}
                        maxLength={24}
                        onChange={(e) => setEditingLabel(e.currentTarget.value)}
                        onBlur={() => void commitRoomLabel(currentSaved.code)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitRoomLabel(currentSaved.code);
                          if (e.key === 'Escape') setEditingRoom(null);
                        }}
                      />
                    ) : (
                      <>
                        <b style={{ color: 'var(--ink)' }}>{currentSaved.label}</b>
                        <button
                          type="button"
                          className="text-[11px] hover:underline"
                          style={{ color: 'var(--accent)' }}
                          onClick={() => { setEditingRoom(currentSaved.code); setEditingLabel(currentSaved.label); }}
                        >
                          修改
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
              </div>

              {/* 在线成员 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[12.5px] font-semibold">
                  <span>房间成员（{state.members.length} 台设备在线）</span>
                  <span className="text-[11px] font-normal" style={{ color: 'var(--ink-mute)' }}>
                    {state.members.length >= 2
                      ? '🎉 多设备已连线，点播/直播操作实时同步'
                      : '等待其他设备输入上方口令加入…'}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {state.members.map((m) => (
                    <span
                      key={m.id}
                      data-role="watch-party-member"
                      data-mode={m.mode || 'idle'}
                      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium"
                      style={{
                        background: m.id === state.clientId ? 'var(--accent-soft)' : 'var(--surface-2)',
                        border: '1px solid var(--line)',
                        color: m.id === state.clientId ? 'var(--accent)' : 'var(--ink)',
                      }}
                    >
                      <span
                        className="inline-block h-2 w-2 rounded-full"
                        style={{ background: m.mode === 'watching' ? '#10b981' : '#9ca3af' }}
                      />
                      <span>{m.nick}</span>
                      <span className="text-[10.5px] opacity-80">
                        {m.mode === 'watching' ? '正在观影' : '在线待机'}
                      </span>
                      {m.isHost ? <span className="text-[10.5px] opacity-80">房主</span> : null}
                      {m.id === state.clientId ? <span className="text-[10.5px] opacity-80">(我)</span> : null}
                    </span>
                  ))}
                </div>
              </div>

              {/* 推送当前片源给房间（与安卓端对齐） */}
              <button
                type="button"
                data-role="watch-party-push-current-btn"
                className="w-full rounded-xl py-2 text-[12.5px] font-semibold text-white transition-opacity"
                style={{ background: '#e11d48' }}
                onClick={() => void handlePushCurrent()}
              >
                推送当前正在播放的内容给房间
              </button>

              {/* 当前正在同步的影片/频道 */}
              <div
                className="flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
              >
                <div className="min-w-0">
                  <div className="text-[11px]" style={{ color: 'var(--ink-mute)' }}>
                    {state.media ? `当前房间同步中 · ${fmtMediaKind(state.media.kind)}` : '当前房间尚未开播'}
                  </div>
                  <div className="truncate text-[13px] font-semibold">
                    {state.media ? state.media.title : '任意一方打开电影、剧集或电视台，另一方会自动跟着播'}
                  </div>
                </div>
                {state.media ? (
                  <button
                    type="button"
                    data-role="watch-party-resync-btn"
                    className="shrink-0 rounded-lg px-3 py-1.5 text-[11.5px] font-semibold"
                    style={
                      (state.media.kind === 'live' ? curNav === 'live' : localPlaying && curNav === 'quark')
                        ? { background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--accent)' }
                        : { background: '#e11d48', color: '#fff', border: '1px solid #e11d48' }
                    }
                    onClick={() => watchPartyActions.triggerSyncCurrentMedia()}
                  >
                    {(state.media.kind === 'live' ? curNav === 'live' : localPlaying && curNav === 'quark')
                      ? '对齐进度'
                      : '同步播放'}
                  </button>
                ) : null}
              </div>

              {/* 控制权限与自动重连 */}
              <div
                className="space-y-2.5 rounded-xl px-3.5 py-3 text-[12px]"
                style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
              >
                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span>
                    <b>双向共控（情侣模式）</b>
                    <span className="ml-1.5" style={{ color: 'var(--ink-mute)' }}>
                      {state.protocol === 'starbase-sync'
                        ? '手机与电脑双方都能暂停、开始、拖进度、换集/切台'
                        : (state.hostOnly ? '当前仅房主可操控' : '两人都能暂停、开始、拖进度、选集/换台')}
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    data-role="watch-party-host-only"
                    disabled={!state.isHost || state.protocol === 'starbase-sync'}
                    checked={!state.hostOnly}
                    onChange={(e) => void toggleHostOnly(!e.currentTarget.checked)}
                  />
                </label>

                <label className="flex cursor-pointer items-center justify-between gap-2">
                  <span>下次打开软件自动重连本房间（免输分享码）</span>
                  <input
                    type="checkbox"
                    data-role="watch-party-auto-reconnect"
                    checked={state.autoReconnect}
                    onChange={(e) => void toggleAutoReconnect(e.currentTarget.checked)}
                  />
                </label>
              </div>

              {/* 快捷互动 / 实时弹幕提醒（legacy 中继支持；starbase-sync 跨端模式保持极简） */}
              {state.protocol === 'legacy' ? (
                <div className="space-y-2">
                  <div className="text-[12px] font-semibold">快捷互动（实时弹出到对方屏幕）</div>
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_PHRASES.map((phrase) => (
                      <button
                        key={phrase}
                        type="button"
                        className="rounded-full px-2.5 py-1 text-[11.5px] transition-colors"
                        style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                        onClick={() => void sendChatText(phrase)}
                      >
                        {phrase}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      data-role="watch-party-chat-input"
                      className="min-w-0 flex-1 rounded-xl px-3 py-1.5 text-[12.5px] outline-none"
                      style={{ background: 'var(--surface-2)', border: '1px solid var(--line)', color: 'var(--ink)' }}
                      maxLength={120}
                      placeholder="说点什么发给对方…"
                      value={chatInput}
                      onChange={(e) => setChatInput(e.currentTarget.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') void sendChatText(chatInput); }}
                    />
                    <button
                      type="button"
                      data-role="watch-party-chat-send"
                      disabled={!chatInput.trim()}
                      className="shrink-0 rounded-xl px-3.5 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
                      style={{ background: 'var(--accent)' }}
                      onClick={() => void sendChatText(chatInput)}
                    >
                      发送
                    </button>
                  </div>
                  {chatLog.length > 0 ? (
                    <div
                      className="max-h-[96px] space-y-1 overflow-y-auto rounded-xl px-3 py-2 text-[11.5px]"
                      style={{ background: 'var(--surface-2)', border: '1px solid var(--line)' }}
                    >
                      {chatLog.slice(-6).map((c) => (
                        <div key={c.id} className="truncate">
                          <span className="font-semibold" style={{ color: 'var(--accent)' }}>{c.actorNick}：</span>
                          <span>{c.text}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>

        {/* 底栏 */}
        {connected ? (
          <div
            className="flex shrink-0 items-center justify-between px-5 py-3"
            style={{ borderTop: '1px solid var(--line)', background: 'var(--surface-2)' }}
          >
            <span className="text-[11.5px]" style={{ color: 'var(--ink-mute)' }}>
              关闭此窗口不会断开连接，可以继续自由选片看电视
            </span>
            <button
              type="button"
              data-role="watch-party-leave-btn"
              className="rounded-lg px-3.5 py-1.5 text-[12px] font-medium"
              style={{ background: 'rgba(239,68,68,.12)', color: '#ef4444', border: '1px solid rgba(239,68,68,.28)' }}
              onClick={() => void handleLeave()}
            >
              退出房间
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
});
