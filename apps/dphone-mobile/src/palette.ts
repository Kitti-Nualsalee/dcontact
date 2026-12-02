/**
 * The two themes of D-Phone mobile (#1113): dark blue (the default) and blue on white, as in the design the owner
 * chose on 3 December 2569. React Native has no CSS variables, so each theme is a plain object and screens read it
 * from the theme context. `palette.test.ts` checks the text pairs against WCAG AA.
 */
export type ThemeName = 'dark' | 'light';

export interface Palette {
  /** page background */
  bg: string;
  /** bottom navigation and the composer bar */
  nav: string;
  /** bottom sheets */
  sheet: string;
  /** cards and list groups */
  surface: string;
  /** controls on a card (keys, secondary buttons) */
  surface2: string;
  line: string;
  text: string;
  muted: string;
  /** links, the selected tab, small accents */
  accent: string;
  warning: string;
  danger: string;
  primaryBg: string;
  primaryFg: string;
  /** the pill behind the selected tab icon */
  tabPill: string;
  /** switch track when off and on */
  track: string;
  trackOn: string;
  /** the "ready to take calls" card */
  readyBg: string;
  readyFg: string;
  /** a toggled call control (mute on) */
  onBg: string;
  onFg: string;
  /** status dots: 3:1 against the surface they sit on */
  dotOk: string;
  dotWarn: string;
  dotBad: string;
  dotIdle: string;
  /** status bar icons */
  statusBar: 'light' | 'dark';
}

/** colours that mean the same in both themes */
export const signal = {
  /** avatar fills; white text on each reaches 4.5:1 */
  avatar: '#b45309',
  caller: '#7c3aed',
  callMissed: '#7f1d1d',
  callDone: '#334155',
  accept: '#16a34a',
  decline: '#dc2626',
  badge: '#dc2626',
  onSignal: '#ffffff',
} as const;

export const palettes: Record<ThemeName, Palette> = {
  dark: {
    bg: '#0a0f1a',
    nav: '#0f1624',
    sheet: '#111a2b',
    surface: '#152033',
    surface2: '#1e2d47',
    line: '#24344f',
    text: '#f1f5f9',
    muted: '#a3b3c9',
    accent: '#60a5fa',
    warning: '#fcd34d',
    danger: '#f87171',
    primaryBg: '#2563eb',
    primaryFg: '#ffffff',
    tabPill: '#172a4d',
    track: '#7b8aa3',
    trackOn: '#2563eb',
    readyBg: '#14532d',
    readyFg: '#dcfce7',
    onBg: '#f1f5f9',
    onFg: '#0a0f1a',
    dotOk: '#22c55e',
    dotWarn: '#f59e0b',
    dotBad: '#ef4444',
    dotIdle: '#9ca3af',
    statusBar: 'light',
  },
  light: {
    bg: '#f4f7fb',
    nav: '#ffffff',
    sheet: '#f4f7fb',
    surface: '#ffffff',
    surface2: '#e7eef8',
    line: '#e2e8f0',
    text: '#0f172a',
    muted: '#475569',
    accent: '#1d4ed8',
    warning: '#92400e',
    danger: '#b91c1c',
    primaryBg: '#1d4ed8',
    primaryFg: '#ffffff',
    tabPill: '#dbeafe',
    track: '#64748b',
    trackOn: '#1d4ed8',
    readyBg: '#dcfce7',
    readyFg: '#14532d',
    onBg: '#1d4ed8',
    onFg: '#ffffff',
    dotOk: '#15803d',
    dotWarn: '#b45309',
    dotBad: '#dc2626',
    dotIdle: '#64748b',
    statusBar: 'dark',
  },
};

export function isThemeName(value: unknown): value is ThemeName {
  return value === 'dark' || value === 'light';
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG contrast ratio of two #rrggbb colours */
export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}
