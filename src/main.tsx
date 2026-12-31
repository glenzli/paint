import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { createRoot } from 'react-dom/client';
import { App } from './ui/App';
import { StyleWindow, stylesWindowLabel } from './ui/StyleWindow';
import './styles.css';

const styleWindow = isTauri() && getCurrentWindow().label === stylesWindowLabel;
document.addEventListener('contextmenu', event => {
  const target = event.target;
  const textInput = target instanceof HTMLInputElement && ['text', 'search', 'number', 'email', 'url', 'password', 'tel'].includes(target.type);
  if (!textInput && !(target instanceof Element && target.closest('textarea, [contenteditable="true"]'))) event.preventDefault();
});
createRoot(document.getElementById('root')!).render(styleWindow ? <StyleWindow /> : <App />);
