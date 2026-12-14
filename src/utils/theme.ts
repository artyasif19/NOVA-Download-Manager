import { AppSettings } from '../types/download';

/** Applies the chosen theme (dark / light / liquid glass / liquid soft blur, gradients, custom colours) to the page. */
export function applyThemeToDocument(settings: AppSettings): void {
  const root = document.documentElement;
  const theme = settings.theme || 'dark';
  root.setAttribute('data-theme', theme);
  root.setAttribute('data-glass', settings.glassStyle || 'default');

  const blurLevel = Math.max(10, Math.min(100, Number(settings.liquidBlur ?? 75)));
  const isLiquid = theme.startsWith('liquid-');
  const panelBlurPx = isLiquid
    ? Math.round(18 + blurLevel * 0.42)
    : Math.round(12 + blurLevel * 0.28);
  const modalBlurPx = Math.round(12 + blurLevel * 0.26);

  root.style.setProperty('--nova-blur', `${panelBlurPx}px`);
  root.style.setProperty('--nova-modal-blur', `${modalBlurPx}px`);
  root.style.setProperty('--nova-orb-opacity', ((blurLevel / 100) * 0.65 + 0.35).toFixed(2));

  const colors =
    settings.customColors && settings.customColors.length >= 3
      ? settings.customColors
      : ['#06b6d4', '#8b5cf6', '#f43f5e'];
  root.style.setProperty('--nova-c1', colors[0]);
  root.style.setProperty('--nova-c2', colors[1]);
  root.style.setProperty('--nova-c3', colors[2]);
  if (settings.customBgImage) root.style.setProperty('--nova-bg-image', `url("${settings.customBgImage}")`);
  else root.style.removeProperty('--nova-bg-image');
}

export function isTranslucentTheme(theme?: AppSettings['theme']): boolean {
  return Boolean(theme && (theme.startsWith('glass-') || theme.startsWith('liquid-')));
}
