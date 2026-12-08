import React from 'react';
import { createRoot } from 'react-dom/client';
import './hud.css';
import { Hud } from './Hud';

const el = document.getElementById('root');
if (!el) throw new Error('找不到 #root');
createRoot(el).render(
  <React.StrictMode>
    <Hud />
  </React.StrictMode>,
);
