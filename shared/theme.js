// Classic, render-blocking script (CSP blocks inline ones): applies the saved theme before first paint.
// Chats and Swipe share an origin, so they share this one setting; the launcher's origin keeps its own.
// Load it after the theme-color <meta>s, which it repaints for an explicit theme.
(() => {
  const THEMES = { auto: 'Auto', paper: 'Paper', sepia: 'Sepia', dark: 'Dark', black: 'Black' };
  const BG = { paper: '#f4efe4', sepia: '#eadcc1', dark: '#16181b', black: '#000000' }; // --bg in theme.css
  const apply = () => {
    const theme = localStorage.getItem('theme') in THEMES ? localStorage.getItem('theme') : 'auto';
    document.documentElement.dataset.theme = theme;
    // Auto keeps each meta's own light / dark colour (media="(prefers-color-scheme: …)").
    for (const meta of document.querySelectorAll('meta[name=theme-color]'))
      meta.content = BG[theme] ?? (meta.media.includes('dark') ? BG.dark : BG.paper);
    return theme;
  };
  apply();
  addEventListener('storage', (event) => event.key === 'theme' && apply()); // a change in another tab
  window.theme = {
    names: THEMES,
    get: () => document.documentElement.dataset.theme,
    set: (theme) => { localStorage.setItem('theme', theme); return apply(); },
    next: () => { const keys = Object.keys(THEMES); return window.theme.set(keys[(keys.indexOf(window.theme.get()) + 1) % keys.length]); },
  };
})();
