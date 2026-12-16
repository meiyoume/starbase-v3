/**
 * **窗口态右侧「画面增强」抽屉**（Phase 4 瘦身薄包装）。
 * 与全屏 HUD 共享同一份 `SharedEnhancePanel` 实现。
 */
import { memo, useMemo, type JSX } from 'react';
import { createMainFxBridge } from '../player/player-bridge';
import { SharedEnhancePanel } from '../player/SharedEnhancePanel';

export interface EnhancePanelProps {
  readonly onToast: (text: string, kind?: 'info' | 'error') => void;
  readonly onClose: () => void;
}

export const EnhancePanel = memo(function EnhancePanel(props: EnhancePanelProps): JSX.Element {
  const api = useMemo(() => createMainFxBridge(), []);
  return (
    <SharedEnhancePanel
      variant="drawer"
      api={api}
      active
      onToast={props.onToast}
      onClose={props.onClose}
    />
  );
});
