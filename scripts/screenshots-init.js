(() => {
  try {
    const theme = new URLSearchParams(location.search).get('screenshot-theme');
    localStorage.setItem('railrouter-sg:about', '1');
    if (theme === 'light' || theme === 'dark') {
      localStorage.setItem('railrouter-sg:theme', theme);
    }
  } catch {}
  try {
    Object.defineProperty(navigator, 'language', { get: () => 'en' });
    Object.defineProperty(navigator, 'languages', { get: () => ['en'] });
  } catch {}
})();
