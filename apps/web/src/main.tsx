import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initPwa } from './lib/pwa';
import './styles/globals.css';
import './styles/glass-mobile.css';

/* PWA 注册放在渲染之前：beforeinstallprompt 只触发一次，晚挂监听就永远拿不到 */
initPwa();

const root = document.getElementById('root');
if (!root) throw new Error('缺少 #root 挂载点');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
