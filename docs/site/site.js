(() => {
  const button = document.querySelector('#locale');
  const source = document.querySelector('#source-link');
  const heroImage = document.querySelector('#hero-image');
  const stageTrack = document.querySelector('#stage');
  const bezel = document.querySelector('#bezel');
  const wbPan = document.querySelector('#wbPan');
  const spotlightBox = document.querySelector('#spotlightBox');
  const beatTabs = [...document.querySelectorAll('.beat-tab')];
  const hudTag = document.querySelector('#hudTag');
  const hudDesc = document.querySelector('#hudDesc');

  const bentoGrid = document.querySelector('#bentoGrid');
  const bentoCards = [...document.querySelectorAll('.bento-card')];
  const modelBtns = [...document.querySelectorAll('.model-chip')];
  const routeTarget = document.querySelector('#routeTarget');
  const routeLatency = document.querySelector('#routeLatency');
  const vaultProxyBtn = document.querySelector('#vaultProxyBtn');
  const vaultRawBtn = document.querySelector('#vaultRawBtn');
  const vaultCode = document.querySelector('#vaultCode');
  const noiseCleanBtn = document.querySelector('#noiseCleanBtn');
  const noiseRawBtn = document.querySelector('#noiseRawBtn');
  const noiseCount = document.querySelector('#noiseCount');
  const noiseDelta = document.querySelector('#noiseDelta');
  const noiseBadge = document.querySelector('#noiseBadge');
  const verBtns = [...document.querySelectorAll('.ver-pills button')];
  const verMeta = document.querySelector('#verMeta');
  const cmdBtns = [...document.querySelectorAll('.cmd-item')];
  const watchBadge = document.querySelector('#watchBadge');

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reducedMotion) {
    document.querySelectorAll('img[src$=".gif"]').forEach((img) => {
      img.src = img.src.replace('.gif', '-poster.png');
    });
  }

  const ROUTES = {
    codex: { target: 'LOCAL CLI · OPENAI SUBSCRIPTION', latency: '18 ms · 0.00 MARKUP' },
    claude: { target: 'LOCAL + SSH · CLAUDE MAX', latency: '24 ms · 0.00 MARKUP' },
    gemini: { target: 'LOCAL + VPS · GEMINI PRO', latency: '19 ms · 0.00 MARKUP' },
    grok: { target: 'RELAY NODE · GROK WORKMATE', latency: '31 ms · 0.00 MARKUP' }
  };

  const VERSIONS = {
    v1: 'a8f31c...902d · baseline',
    v2: 'e4b092...3f18 · synced (WorkMate M2)',
    v3: '71d2c9...8b04 · locked by host'
  };

  const BEAT_DESC = {
    zh: [
      '向下滚动或点选标签，逐栏拆解 DuolaWork 真实多模型协作工作台。',
      '左侧按项目隔离会话现场与绑定的本机 / 远端工作目录，不再几十个窗口瞎翻。',
      'WorkMate 副驾在旁白跑通命令与核对，主线只交付一份精炼结论卡。',
      '右侧协作空间多版本防撞存档，支持一键「发回原对话继续改」与表格核对。'
    ],
    en: [
      'Scroll or click a tab to inspect how Main, WorkMate, and Collaboration Space stay synced.',
      'Left sidebar isolates each project with host-bound folders across Mac and remote VPS.',
      'WorkMate carries command loops and verification beside you, keeping Main decision-clean.',
      'Collaboration Space stores versioned deliverables with SHA-256 locks and one-click revise.'
    ]
  };

  const BEATS = [
    { scale: 1.0, origin: '50% 50%', spot: null },
    { scale: 1.18, origin: '8% 24%', spot: { left: '0.4%', top: '4.5%', width: '14.5%', height: '36%' } },
    { scale: 1.12, origin: '46% 24%', spot: { left: '15.2%', top: '1.2%', width: '59.4%', height: '82%' } },
    { scale: 1.16, origin: '92% 30%', spot: { left: '75.2%', top: '0.8%', width: '24.4%', height: '98.4%' } }
  ];

  const state = {
    locale: 'zh',
    beat: 0,
    noiseClean: true,
    manualBeatLock: false
  };

  function clamp01(v) { return Math.max(0, Math.min(1, v)); }

  function applyBeatVisuals(beatIdx, unfoldP = 1) {
    state.beat = beatIdx;
    if (bezel) {
      if (reducedMotion || window.innerWidth <= 640) {
        bezel.style.transform = 'none';
      } else {
        const rotX = Math.max(0, (1 - unfoldP) * 20);
        const s0 = 0.88 + unfoldP * 0.12;
        const ty = (1 - unfoldP) * 24;
        bezel.style.transform = `rotateX(${rotX.toFixed(2)}deg) scale(${s0.toFixed(3)}) translateY(${ty.toFixed(1)}px)`;
      }
    }

    const cfg = BEATS[beatIdx] || BEATS[0];
    if (wbPan) {
      wbPan.style.transformOrigin = cfg.origin;
      wbPan.style.transform = reducedMotion ? 'none' : `scale(${cfg.scale})`;
    }
    if (spotlightBox) {
      if (cfg.spot) {
        spotlightBox.style.left = cfg.spot.left;
        spotlightBox.style.top = cfg.spot.top;
        spotlightBox.style.width = cfg.spot.width;
        spotlightBox.style.height = cfg.spot.height;
        spotlightBox.style.opacity = '1';
      } else {
        spotlightBox.style.opacity = '0';
      }
    }

    beatTabs.forEach((b, i) => b.setAttribute('aria-selected', String(i === beatIdx)));
    if (hudTag) hudTag.textContent = `0${beatIdx} / 03`;
    if (hudDesc) hudDesc.textContent = BEAT_DESC[state.locale][beatIdx] || BEAT_DESC[state.locale][0];
  }

  function applyProgress(p) {
    const unfoldP = clamp01(p / 0.25);
    const beat = p < 0.22 ? 0 : p < 0.50 ? 1 : p < 0.76 ? 2 : 3;
    applyBeatVisuals(beat, unfoldP);
  }

  let targetScrollP = 0;
  let currScrollP = 0;
  let rafId = 0;

  function computeScrollProgress() {
    if (!stageTrack) return 0;
    const r = stageTrack.getBoundingClientRect();
    const span = Math.max(1, stageTrack.offsetHeight - window.innerHeight);
    return clamp01(-r.top / span);
  }

  function tickScroll() {
    rafId = 0;
    currScrollP += (targetScrollP - currScrollP) * 0.2;
    applyProgress(currScrollP);
    if (Math.abs(targetScrollP - currScrollP) > 0.002) {
      rafId = requestAnimationFrame(tickScroll);
    }
  }

  window.addEventListener('scroll', () => {
    if (state.manualBeatLock || window.innerWidth <= 640) return;
    targetScrollP = computeScrollProgress();
    if (!rafId) rafId = requestAnimationFrame(tickScroll);
  }, { passive: true });

  beatTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.beat);
      if (window.innerWidth > 640 && stageTrack) {
        const mapP = [0.04, 0.35, 0.62, 0.88][idx] ?? 0;
        const top = Math.round(window.scrollY + stageTrack.getBoundingClientRect().top + mapP * Math.max(1, stageTrack.offsetHeight - window.innerHeight));
        state.manualBeatLock = true;
        window.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
        setTimeout(() => { state.manualBeatLock = false; }, 450);
      }
      applyBeatVisuals(idx, 1);
    });
  });

  // Bento cursor spotlight + subtle parallax
  function updateSpotlight(clientX, clientY) {
    for (const card of bentoCards) {
      const r = card.getBoundingClientRect();
      const mx = clientX - r.left;
      const my = clientY - r.top;
      card.style.setProperty('--mx', `${mx.toFixed(1)}px`);
      card.style.setProperty('--my', `${my.toFixed(1)}px`);
      if (!reducedMotion) {
        const px = Math.max(-1, Math.min(1, (mx / Math.max(1, r.width) - 0.5) * 2)) * 5;
        const py = Math.max(-1, Math.min(1, (my / Math.max(1, r.height) - 0.5) * 2)) * 5;
        card.style.setProperty('--px', `${(-px).toFixed(1)}px`);
        card.style.setProperty('--py', `${(-py).toFixed(1)}px`);
      }
    }
  }

  if (bentoGrid) {
    bentoGrid.addEventListener('pointermove', (e) => updateSpotlight(e.clientX, e.clientY));
    bentoGrid.addEventListener('pointerleave', () => {
      for (const card of bentoCards) {
        card.style.setProperty('--mx', '-999px');
        card.style.setProperty('--my', '-999px');
        card.style.setProperty('--px', '0px');
        card.style.setProperty('--py', '0px');
      }
    });
  }

  function selectModel(m) {
    const info = ROUTES[m] || ROUTES.codex;
    modelBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.model === m)));
    if (routeTarget) routeTarget.textContent = info.target;
    if (routeLatency) routeLatency.textContent = info.latency;
  }
  modelBtns.forEach((b) => b.addEventListener('click', () => selectModel(b.dataset.model)));

  if (vaultProxyBtn && vaultRawBtn && vaultCode) {
    vaultProxyBtn.addEventListener('click', () => {
      vaultProxyBtn.setAttribute('aria-pressed', 'true');
      vaultRawBtn.setAttribute('aria-pressed', 'false');
      vaultCode.innerHTML = 'Authorization: <span class="code-hl">db-proxy://duolabase-prod</span>';
    });
    vaultRawBtn.addEventListener('click', () => {
      vaultProxyBtn.setAttribute('aria-pressed', 'false');
      vaultRawBtn.setAttribute('aria-pressed', 'true');
      vaultCode.innerHTML = 'E_ACCESS_DENIED: <span class="code-hl">plaintext secret sealed</span>';
    });
  }

  function animateCounter(from, to) {
    if (!noiseCount) return;
    if (reducedMotion) {
      noiseCount.textContent = String(to);
      return;
    }
    const start = performance.now();
    const dur = 240;
    function step(now) {
      const t = Math.min(1, (now - start) / dur);
      const ease = 1 - Math.pow(1 - t, 3);
      noiseCount.textContent = String(Math.round(from + (to - from) * ease));
      if (t < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  if (noiseCleanBtn && noiseRawBtn) {
    noiseCleanBtn.addEventListener('click', () => {
      if (state.noiseClean) return;
      state.noiseClean = true;
      noiseCleanBtn.setAttribute('aria-pressed', 'true');
      noiseRawBtn.setAttribute('aria-pressed', 'false');
      if (noiseBadge) noiseBadge.textContent = '-97.9%';
      if (noiseDelta) noiseDelta.textContent = state.locale === 'en' ? 'decision summaries' : '条核心汇报';
      animateCounter(142, 3);
    });
    noiseRawBtn.addEventListener('click', () => {
      if (!state.noiseClean) return;
      state.noiseClean = false;
      noiseCleanBtn.setAttribute('aria-pressed', 'false');
      noiseRawBtn.setAttribute('aria-pressed', 'true');
      if (noiseBadge) noiseBadge.textContent = 'NOISY';
      if (noiseDelta) noiseDelta.textContent = state.locale === 'en' ? 'raw tool log lines' : '条刷屏过程日志';
      animateCounter(3, 142);
    });
  }

  if (verBtns.length && verMeta) {
    verBtns.forEach((b) => b.addEventListener('click', () => {
      const v = b.dataset.ver;
      verBtns.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      verMeta.innerHTML = `sha256: <span class="code-hl">${VERSIONS[v]}</span>`;
    }));
  }

  if (cmdBtns.length) {
    cmdBtns.forEach((b) => b.addEventListener('click', () => {
      cmdBtns.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      if (watchBadge) {
        watchBadge.textContent = b.dataset.cmd === '1' ? 'WATCHING' : 'BACKGROUND';
      }
    }));
  }

  function setLocale(locale) {
    const en = locale === 'en';
    state.locale = en ? 'en' : 'zh';
    document.documentElement.lang = en ? 'en' : 'zh-CN';
    document.querySelectorAll('[data-zh][data-en]').forEach((node) => {
      node.textContent = node.dataset[state.locale];
    });
    if (button) {
      button.textContent = en ? '中' : 'EN';
      button.setAttribute('aria-label', en ? '切换到中文' : 'Switch to English');
    }
    document.title = en ? 'DuolaWork · The Stateful Multi-Agent Workspace' : 'DuolaWork · 让多 AI 项目持续向前';
    if (heroImage) {
      heroImage.src = `assets/workbench-${state.locale}.png`;
      heroImage.alt = en
        ? 'Actual DuolaWork interface: Main, side-by-side WorkMate and Collaboration Space'
        : 'DuolaWork 真实工作台：主线、并排 WorkMate 与协作空间';
    }
    if (source) {
      source.href = en
        ? 'https://github.com/duolaAmengweb3/duolawork#getting-started'
        : 'https://github.com/duolaAmengweb3/duolawork/blob/main/README.zh-CN.md#开始使用';
    }
    if (hudDesc) {
      hudDesc.textContent = BEAT_DESC[state.locale][state.beat] || BEAT_DESC[state.locale][0];
    }
    if (noiseDelta) {
      noiseDelta.textContent = state.noiseClean
        ? (en ? 'decision summaries' : '条核心汇报')
        : (en ? 'raw tool log lines' : '条刷屏过程日志');
    }
    try { localStorage.setItem('duolawork-site-locale', state.locale); } catch {}
    history.replaceState(null, '', `${location.pathname}${en ? '?lang=en' : ''}${location.hash}`);
  }

  if (button) {
    button.addEventListener('click', () => setLocale(state.locale === 'en' ? 'zh' : 'en'));
  }

  let initialLocale = new URLSearchParams(location.search).get('lang');
  if (!['zh', 'en'].includes(initialLocale)) {
    try { initialLocale = localStorage.getItem('duolawork-site-locale'); } catch {}
  }
  setLocale(initialLocale === 'en' ? 'en' : 'zh');
  applyProgress(0);

  window.__duolaworkSite = {
    scrollToProgress(p) {
      const clamped = clamp01(p);
      if (stageTrack && window.innerWidth > 640) {
        const top = Math.round(window.scrollY + stageTrack.getBoundingClientRect().top + clamped * Math.max(1, stageTrack.offsetHeight - window.innerHeight));
        window.scrollTo({ top, behavior: 'instant' });
      }
      targetScrollP = clamped;
      currScrollP = clamped;
      applyProgress(clamped);
    },
    jumpBeat(i) {
      const mapP = [0.05, 0.35, 0.62, 0.88][i] ?? 0;
      window.__duolaworkSite.scrollToProgress(mapP);
    },
    spotlightBento(tileIdx = 0, rx = 0.72, ry = 0.35) {
      const card = bentoCards[tileIdx] || bentoCards[0];
      if (!card) return;
      const r = card.getBoundingClientRect();
      updateSpotlight(r.left + r.width * rx, r.top + r.height * ry);
    },
    setLocale,
    selectModel
  };
})();
