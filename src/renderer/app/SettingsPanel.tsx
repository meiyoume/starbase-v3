import { useEffect, useState, type JSX } from 'react';
import type { ThemeMode } from '../../shared/types';
import { bridge } from './bridge';

export interface SettingsPanelProps {
  readonly theme: ThemeMode;
  readonly onTheme: (t: ThemeMode) => void;
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
}

export function SettingsPanel(props: SettingsPanelProps): JSX.Element {
  const [info, setInfo] = useState<{ version: string; electron: string; platform: string } | null>(null);
  const [mpvOk, setMpvOk] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const i = await bridge().invoke('app:info');
        if (!alive) return;
        setInfo({ version: i.version, electron: i.electron, platform: i.platform });
        setMpvOk(i.mpv.ok);
      } catch {
        if (alive) props.onToast('拿不到应用信息', 'error');
      }
    })();
    return () => { alive = false; };
  }, [props]);

  return (
    <div className="mx-auto max-w-3xl p-6">
      <h1 className="mb-1 text-[19px] font-semibold">设置</h1>
      <p className="muted mb-6 text-[12.5px]">阶段 1 只保留基础项，别的一律等做出来再加。</p>

      <section className="card mb-4 p-5">
        <div className="mb-3 text-[14px] font-semibold">外观</div>
        <div className="flex gap-2">
          <button
            className={props.theme === 'light' ? 'btn btn-primary' : 'btn'}
            onClick={() => props.onTheme('light')}
          >
            浅色（默认）
          </button>
          <button
            className={props.theme === 'dark' ? 'btn btn-primary' : 'btn'}
            onClick={() => props.onTheme('dark')}
          >
            深色
          </button>
        </div>
      </section>

      <section className="card p-5">
        <div className="mb-3 text-[14px] font-semibold">关于</div>
        <dl className="grid grid-cols-[110px_1fr] gap-y-2 text-[13px]">
          <dt className="muted">版本</dt>
          <dd>{info?.version ?? '读取中…'}</dd>
          <dt className="muted">Electron</dt>
          <dd>{info?.electron ?? '—'}</dd>
          <dt className="muted">平台</dt>
          <dd>{info?.platform ?? '—'}</dd>
          <dt className="muted">播放内核</dt>
          <dd>
            {mpvOk === null ? '检测中…' : mpvOk ? 'mpv 就绪' : 'mpv 未找到'}
          </dd>
        </dl>
      </section>
    </div>
  );
}
