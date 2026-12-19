// Site motion, from the dostal-tools motion kit: the theme spreads from the theme button. The button
// cycles auto, light, dark and remembers the choice. Every effect has a still end state and none runs under
// prefers-reduced-motion or <html data-motion="reduce">. Without this script the page follows the OS theme.
import { themeWipe } from './motion-kit.js';

const KEY = 'rolodex-theme';
const root = document.documentElement;
const order = ['auto', 'light', 'dark'];
const mode = () => root.getAttribute('data-theme') || 'auto';

document.querySelectorAll('[data-theme-btn]').forEach((btn) => {
  const label = (m) => {
    const lbl = btn.querySelector('.lbl');
    if (lbl) lbl.textContent = `Theme: ${m}`;
    btn.setAttribute('aria-label', `Colour theme: ${m}. Change theme`);
  };
  label(mode());
  btn.addEventListener('click', (event) => {
    const next = order[(order.indexOf(mode()) + 1) % order.length];
    // apply changes the theme synchronously: the wipe snapshots before and after it.
    themeWipe(() => (next === 'auto' ? root.removeAttribute('data-theme') : root.setAttribute('data-theme', next)), { from: event });
    try { next === 'auto' ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, next); } catch {}
    label(next);
  });
});
