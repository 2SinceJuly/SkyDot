import { useCallback, useEffect, useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark' | 'system';
// orange/neutral are legacy stored values kept readable.
export type ColorScheme =
  | 'default'
  | 'mint'
  | 'parchment'
  | 'orange'
  | 'neutral';
export type FontStyle = 'default' | 'anthropic';

const THEME_KEY = 'skydot-theme';
const SCHEME_KEY = 'skydot-color-scheme';
const FONT_KEY = 'skydot-font-style';
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((cb) => cb());
}

function getSystemTheme(): 'light' | 'dark' {
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';
}

// 默认浅色：未设置过主题的用户不再跟随系统深色模式。
// 存储语义与之对称——无 key = light；「深色」「跟随系统」都显式落 key。
function readTheme(): Theme {
  if (typeof window === 'undefined') return 'light';
  const stored = window.localStorage.getItem(THEME_KEY);
  if (stored === 'light' || stored === 'dark' || stored === 'system')
    return stored;
  return 'light';
}

function readColorScheme(): ColorScheme {
  if (typeof window === 'undefined') return 'default';
  const stored = window.localStorage.getItem(SCHEME_KEY);
  if (
    stored === 'default' ||
    stored === 'mint' ||
    stored === 'parchment' ||
    stored === 'orange' ||
    stored === 'neutral'
  )
    return stored;
  return 'default';
}

function readFontStyle(): FontStyle {
  if (typeof window === 'undefined') return 'default';
  const stored = window.localStorage.getItem(FONT_KEY);
  if (stored === 'default' || stored === 'anthropic') return stored;
  return 'default';
}

function resolveTheme(theme: Theme): 'light' | 'dark' {
  return theme === 'system' ? getSystemTheme() : theme;
}

function syncMetaThemeColor() {
  if (typeof document === 'undefined') return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const background = getComputedStyle(document.documentElement)
    .getPropertyValue('--background')
    .trim();
  if (background) meta.setAttribute('content', background);
}

export function applyTheme(theme: Theme) {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle(
    'dark',
    resolveTheme(theme) === 'dark',
  );
  syncMetaThemeColor();
}

function applyColorScheme(scheme: ColorScheme) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  // Legacy schemes keep working for stored values.
  root.classList.toggle('theme-orange', scheme === 'orange');
  root.classList.toggle('theme-neutral', scheme === 'neutral');
  root.classList.toggle('theme-mint', scheme === 'mint');
  root.classList.toggle('theme-parchment', scheme === 'parchment');
  syncMetaThemeColor();
}

function applyFontStyle(style: FontStyle) {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle(
    'font-anthropic',
    style === 'anthropic',
  );
}

function onStorage(event: StorageEvent) {
  if (
    event.key === null ||
    [THEME_KEY, SCHEME_KEY, FONT_KEY].includes(event.key)
  )
    notify();
}

// All consumers (including the toaster) share one pair of browser listeners.
function subscribe(cb: () => void) {
  if (!listeners.size) {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    window.addEventListener('storage', onStorage);
    media.addEventListener('change', notify);
    stopListening = () => {
      window.removeEventListener('storage', onStorage);
      media.removeEventListener('change', notify);
    };
  }
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
    if (!listeners.size) {
      stopListening?.();
      stopListening = undefined;
    }
  };
}
let stopListening: (() => void) | undefined;

function readResolvedTheme() {
  return resolveTheme(readTheme());
}

export function useTheme() {
  const theme = useSyncExternalStore(
    subscribe,
    readTheme,
    () => 'light' as Theme,
  );
  const resolvedTheme = useSyncExternalStore(
    subscribe,
    readResolvedTheme,
    () => 'light' as const,
  );
  const colorScheme = useSyncExternalStore(
    subscribe,
    readColorScheme,
    () => 'default' as ColorScheme,
  );
  const fontStyle = useSyncExternalStore(
    subscribe,
    readFontStyle,
    () => 'default' as FontStyle,
  );

  useEffect(() => {
    applyTheme(resolvedTheme);
  }, [resolvedTheme]);
  useEffect(() => {
    applyColorScheme(colorScheme);
  }, [colorScheme]);
  useEffect(() => {
    applyFontStyle(fontStyle);
  }, [fontStyle]);

  const setTheme = useCallback((t: Theme) => {
    if (t === 'light') window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, t);
    applyTheme(t);
    notify();
  }, []);

  const setColorScheme = useCallback((s: ColorScheme) => {
    if (s === 'default') window.localStorage.removeItem(SCHEME_KEY);
    else window.localStorage.setItem(SCHEME_KEY, s);
    applyColorScheme(s);
    notify();
  }, []);

  const setFontStyle = useCallback((f: FontStyle) => {
    if (f === 'default') window.localStorage.removeItem(FONT_KEY);
    else window.localStorage.setItem(FONT_KEY, f);
    applyFontStyle(f);
    notify();
  }, []);

  const toggle = useCallback(() => {
    const next: Theme =
      theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light';
    setTheme(next);
  }, [theme, setTheme]);

  return {
    theme,
    resolvedTheme,
    colorScheme,
    fontStyle,
    toggle,
    setTheme,
    setColorScheme,
    setFontStyle,
  };
}
