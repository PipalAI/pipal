// This same-origin script runs before the workspace stylesheet and the Svelte app.
(() => {
  const key = 'pipal.appearance';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  // The palettes and the module loader use the same preferences for this page load.
  const prefix = document.currentScript.dataset.extensionPrefix;
  const disabled = new Set();
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix)) disabled.add(key.slice(prefix.length));
    }
  } catch { /* All installed extensions are enabled when storage is unavailable. */ }
  root.dataset.disabledExtensions = JSON.stringify([...disabled]);
  for (const tag of document.head.querySelectorAll('[data-extension]')) {
    if (disabled.has(tag.dataset.extension)) tag.remove();
    else if (tag instanceof HTMLLinkElement) tag.disabled = false;
  }
  const defaultMode = document.querySelector('meta[name="pipal-theme"][data-preferred="default"]')?.dataset.scheme ?? 'system';
  const themeIds = scheme => {
    const tags = [...document.querySelectorAll(`meta[name="pipal-theme"][data-scheme="${scheme}"]`)];
    // An empty ID uses the base colors when no enabled extension sets a default.
    const preferred = tags.find(tag => tag.dataset.preferred)?.content ?? '';
    return [preferred, ...tags.map(tag => tag.content).filter(id => id !== preferred)];
  };
  const choices = {
    mode: ['system', 'light', 'dark'],
    lightTheme: themeIds('light'),
    darkTheme: themeIds('dark'),
    corners: ['sharp', 'rounded']
  };

  function setPalette() {
    const { mode, lightTheme, darkTheme } = root.dataset;
    const scheme = mode === 'system' ? (system.matches ? 'dark' : 'light') : mode;
    const theme = scheme === 'light' ? lightTheme : darkTheme;
    root.dataset.scheme = scheme;
    if (theme) root.dataset.palette = theme;
    else delete root.dataset.palette;
    window.dispatchEvent(new Event('pipal:appearance'));
  }

  function render(input) {
    const settings = {};
    for (const [name, values] of Object.entries(choices)) {
      const fallback = name === 'mode' ? defaultMode : values[0];
      settings[name] = values.includes(input?.[name]) ? input[name] : fallback;
    }
    Object.assign(root.dataset, settings);
    setPalette();
    return settings;
  }

  function restore() {
    let settings;
    try { settings = JSON.parse(localStorage.getItem(key)); } catch { /* Use defaults. */ }
    render(settings);
  }

  restore();
  system.addEventListener('change', () => {
    if (root.dataset.mode === 'system') setPalette();
  });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) restore();
  });
  window.addEventListener('pipal:set-appearance', event => {
    const settings = render({ ...root.dataset, ...event.detail });
    try { localStorage.setItem(key, JSON.stringify(settings)); } catch { /* Still applies in this tab. */ }
  });
})();
