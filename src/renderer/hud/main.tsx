import React from 'react';
import { createRoot } from 'react-dom/client';
import './hud.css';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { Hud } from './Hud';

/** 启动探针：验收/排障据此区分「脚本没跑」与「React 挂了」 */
(window as unknown as { __hudBoot?: string }).__hudBoot = 'module';

const el = document.getElementById('root');
if (!el) throw new Error('找不到 #root');
createRoot(el).render(
  <React.StrictMode>
    <ErrorBoundary scope="hud">
      <Hud />
    </ErrorBoundary>
  </React.StrictMode>,
);
