(() => {
  const button = document.querySelector('#locale');
  const source = document.querySelector('#source-link');
  source.href = 'https://github.com/duolaAmengweb3/duolawork#getting-started';
  function setLocale(locale) {
    const en = locale === 'en';
    document.documentElement.lang = en ? 'en' : 'zh-CN';
    document.querySelectorAll('[data-zh][data-en]').forEach(node => { node.textContent = node.dataset[locale]; });
    button.textContent = en ? '中' : 'EN';
    button.setAttribute('aria-label', en ? '切换到中文' : 'Switch to English');
    document.title = en ? 'DuolaWork · The Stateful Multi-Agent Workspace' : 'DuolaWork · 让多 AI 项目持续向前';
    const image = document.querySelector('#hero-image');
    image.src = `assets/workbench-${locale}.png`;
    image.alt = en ? 'Actual DuolaWork interface: Main, side-by-side WorkMate and Collaboration Space' : 'DuolaWork 真实工作台：主线、并排 WorkMate 与协作空间';
    source.href = en ? 'https://github.com/duolaAmengweb3/duolawork#getting-started' : 'https://github.com/duolaAmengweb3/duolawork/blob/main/README.zh-CN.md#开始使用';
    try { localStorage.setItem('duolawork-site-locale', locale); } catch {}
    history.replaceState(null, '', `${location.pathname}${en ? '?lang=en' : ''}${location.hash}`);
  }
  button.addEventListener('click', () => setLocale(document.documentElement.lang === 'en' ? 'zh' : 'en'));
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.querySelectorAll('img[src$=".gif"]').forEach(img => { img.src = img.src.replace('.gif', '-poster.png'); });
  }
  let locale = new URLSearchParams(location.search).get('lang');
  if (!['zh','en'].includes(locale)) { try { locale = localStorage.getItem('duolawork-site-locale'); } catch {} }
  setLocale(locale === 'en' ? 'en' : 'zh');
})();
