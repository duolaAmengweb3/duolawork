const sensitive = /password|passcode|credential|secret|(?:api|access)[-_ ]?key|token|otp|one[-_ ]?time|cvv|cvc|密码|验证码|密钥/i;
const secretToken = /(?:Bearer\s+|\bsk-|\bghp_|\bgithub_pat_|\bAIza)[A-Za-z0-9_+.=/:-]+|(?:password|secret|api.?key|access.?token|session)\s*[:=]\s*[^\s,;]+/i;
const challenge = /captcha|turnstile|challenge-platform|人机验证|人机校验/i;
const isInvisibleRecaptchaUrl = url => /\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)/i.test(String(url || ''));
const redact = text => String(text ?? '')
  .replace(/(?:Bearer\s+|\bsk-|\bghp_|\bgithub_pat_|\bAIza)[A-Za-z0-9_+.=/:-]+/gi, '[已隐藏]')
  .replace(/((?:password|secret|api.?key|access.?token|session)\s*[:=]\s*)[^\s,;]+/gi, '$1[已隐藏]')
  .replace(/\b\d{6}\b/g, '[已隐藏]');

function inspectPreview(command) {
  if (window !== window.top && /\/recaptcha\/(?:api2|enterprise)\/anchor/i.test(location.href) &&
      (/[?&]size=invisible\b/i.test(location.href) || (window.innerWidth <= 265 && window.innerHeight <= 80))) {
    return command.operation === 'guard' ? { sensitive: false, captureBlocked: false } : { ok: true, skipped: 'invisible-recaptcha-badge' };
  }
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 150);
  const challenge = /captcha|turnstile|challenge-platform|verify(?:ing)? (?:that )?you(?: are|'re) human|checking your browser|^just a moment[.…]*$|人机验证|人机校验|请完成安全验证/i;
  const sensitive = /pass(?:word|code)?|credential|secret|(?:api|access)[-_ ]?key|token|otp|one[-_ ]?time|cvv|cvc|card[-_ ]?(?:number|expiry)|recovery[-_ ]?code|密码|验证码|密钥/i;
  const visible = el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };
  const isInvisibleRecaptcha = el => {
    if (el.closest?.('.grecaptcha-badge')) return true;
    const src = el.getAttribute?.('src') || '';
    if (/\/recaptcha\/(?:api2|enterprise)\/anchor/i.test(src)) {
      if (/[?&]size=invisible\b/i.test(src)) return true;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 265 && rect.height <= 80) return true;
    }
    return false;
  };
  const onScreenChallengeFrame = el => {
    if (!visible(el) || isInvisibleRecaptcha(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.right <= 0) return false;
    return challenge.test(el.title + ' ' + (el.getAttribute('src') || ''));
  };
  const pageText = () => (document.body?.innerText || '').slice(0, 12_000);
  const challengeText = pageText()
    .replace(/(?:this site is )?protected by recaptcha(?:\s+enterprise)?(?:\s+and the google[^.\n]*\.?)?/gi, '')
    .replace(/受\s*recaptcha\s*保护/gi, '');
  const fields = [...document.querySelectorAll('input,textarea,[contenteditable]:not([contenteditable=false])')];
  if (challenge.test(document.title) || challenge.test(challengeText) ||
      [...document.querySelectorAll('iframe')].some(onScreenChallengeFrame) ||
      [...document.querySelectorAll('.g-recaptcha,.h-captcha,.cf-turnstile,#challenge-form')].some(
        el => visible(el) && el.getAttribute('data-size') !== 'invisible' && !el.closest('.grecaptcha-badge')
      )) {
    return { error: '页面要求人机验证。请在预览窗口中手动完成。' };
  }

  const fieldSensitive = el => el.type === 'password' ||
    sensitive.test([el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label')].join(' '));
  const redact = text => String(text).replace(/(?:Bearer\s+|\bsk-|\bghp_|\bgithub_pat_|\bAIza)[A-Za-z0-9_+.=/:-]+/gi, '[已隐藏]')
    .replace(/((?:password|secret|api.?key|access.?token|session)\s*[:=]\s*)[^\s,;]+/gi, '$1[已隐藏]');
  const rawText = pageText();
  const safeText = redact(rawText);
  const visibleFrames = [...document.querySelectorAll('iframe')].filter(visible);
  const sensitivePage = safeText !== rawText || fields.some(el => visible(el) && fieldSensitive(el)) ||
    visibleFrames.some(el => sensitive.test(el.title + ' ' + el.getAttribute('src')));
  if (sensitivePage && command.operation !== 'guard' && command.operation !== 'snapshot') {
    return { error: '页面包含私密输入，请手动操作。' };
  }
  return { title: sensitivePage ? '' : redact(clean(document.title)), text: sensitivePage ? '' : safeText.slice(0, 5000),
    sensitive: sensitivePage, captureBlocked: visibleFrames.some(frame => !frame.contentDocument) };
}

function cdp(entry) {
  const debug = entry.view.webContents.debugger;
  if (!debug.isAttached()) debug.attach('1.3');
  return debug;
}

async function send(entry, method, args = {}, sessionId) {
  return sessionId ? cdp(entry).sendCommand(method, args, sessionId) : cdp(entry).sendCommand(method, args);
}

async function initialize(entry) {
  if (entry.cdpReady) return;
  entry.childSessions = entry.childSessions || new Map();
  const listener = (_event, method, params, sessionId) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo?.type === 'iframe') entry.childSessions.set(params.sessionId, params.targetInfo);
    if (method === 'Target.detachedFromTarget') entry.childSessions.delete(params.sessionId);
    if (method === 'Page.javascriptDialogOpening') {
      entry.dialog = { ...entry.dialog, type: params.type, message: redact(params.message).slice(0, 2000), defaultPrompt: undefined, sessionId };
    }
    if (method === 'Page.javascriptDialogClosed') entry.dialog = null;
    if (method === 'Page.screencastFrame') {
      void entry.onScreencastFrame?.(params, sessionId);
    }
  };
  const detachListener = () => {
    entry.cdpReady = false;
    entry.childSessions?.clear();
  };
  cdp(entry).on('message', listener);
  cdp(entry).on('detach', detachListener);
  entry.cdpListener = listener;
  entry.cdpDetachListener = detachListener;
  entry.cdpReady = true;
  await send(entry, 'Page.enable');
  await send(entry, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
}

// Use Playwright's selector engine: it pierces open Shadow DOM and routes cross-origin frames.
async function contexts(entry, page) {
  await initialize(entry);
  for (const owner of await page.locator('iframe').all()) {
    if (!await owner.isVisible() || isInvisibleRecaptchaUrl(await owner.getAttribute('src'))) continue;
    await owner.contentFrame().locator('html').waitFor({ state: 'attached', timeout: 8000, signal: entry.operationSignal });
  }
  const visible = new Set([page.mainFrame()]);
  // A parent's DOM can be ready while a child still shows its initial about:blank.
  // Let Playwright follow that child's real navigation before inspecting or capturing it.
  for (const frame of page.frames()) {
    if (!frame.parentFrame() || !visible.has(frame.parentFrame()) || isInvisibleRecaptchaUrl(frame.url())) continue;
    const owner = await frame.frameElement();
    let source, shown;
    try { shown = await owner.isVisible(); source = await owner.getAttribute('src'); } finally { await owner.dispose(); }
    if (!shown || isInvisibleRecaptchaUrl(source)) continue;
    if (source && !/^(?:about:blank|javascript:)/i.test(source)) {
      const ready = await frame.waitForFunction(() => location.href !== 'about:blank' && document.readyState !== 'loading', undefined,
        { timeout: 8000, polling: 50, signal: entry.operationSignal });
      await ready.dispose();
    }
    visible.add(frame);
  }
  return [...visible].filter(frame => !frame.isDetached())
    .map(frame => ({ frame, isMainFrame: frame === page.mainFrame() }));
}

async function inspectContext(_entry, context, operation = 'guard') {
  const value = await context.frame.evaluate(inspectPreview, { operation });
  if (value.error) throw new Error(value.error);
  return value;
}

async function nativeFields(frame) {
  return frame.locator('input,textarea,[contenteditable]:not([contenteditable=false]),iframe,.g-recaptcha,.h-captcha,.cf-turnstile,#challenge-form').evaluateAll(elements => {
    const privateName = /pass(?:word|code)?|credential|secret|(?:api|access)[-_ ]?key|token|otp|one[-_ ]?time|cvv|cvc|card[-_ ]?(?:number|expiry)|recovery[-_ ]?code|密码|验证码|密钥/i;
    const validation = /captcha|turnstile|challenge-platform|verify(?:ing)? (?:that )?you(?: are|'re) human|人机验证|人机校验/i;
    let privatePage = false, challengePage = false;
    for (const element of elements) {
      const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
      if (!rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      if (element.matches('input,textarea,[contenteditable]:not([contenteditable=false])') && (element.type === 'password' ||
          privateName.test([element.name, element.id, element.autocomplete, element.placeholder, element.getAttribute('aria-label')].join(' ')))) privatePage = true;
      if (element.tagName === 'IFRAME') {
        const source = element.getAttribute('src') || '';
        if (privateName.test(element.title+' '+source)) privatePage = true;
        const badge = element.closest('.grecaptcha-badge') || /\/recaptcha\/(?:api2|enterprise)\/anchor/i.test(source) &&
          (/[?&]size=invisible\b/i.test(source) || rect.width <= 265 && rect.height <= 80);
        if (!badge && rect.bottom > 0 && rect.right > 0 && validation.test(element.title+' '+source)) challengePage = true;
      } else if (element.matches('.g-recaptcha,.h-captcha,.cf-turnstile,#challenge-form') && element.getAttribute('data-size') !== 'invisible' && !element.closest('.grecaptcha-badge')) challengePage = true;
    }
    return { privatePage, challengePage };
  });
}

// Closed Shadow DOM is outside Playwright's locator contract. Chromium's native snapshot
// supplies field attributes and layout without injecting another DOM walker or reading values.
async function closedShadowPrivate(entry) {
  for (const [sessionId, info] of [[undefined, undefined], ...entry.childSessions.entries()]) {
    if (isInvisibleRecaptchaUrl(info?.url)) continue;
    const snapshot = await send(entry, 'DOMSnapshot.captureSnapshot', { computedStyles: ['visibility', 'display', 'opacity'] }, sessionId);
    const strings = snapshot.strings;
    for (const document of snapshot.documents) {
      const { nodes, layout } = document;
      const roots = new Set((nodes.shadowRootType?.index ?? []).filter((_, i) => strings[nodes.shadowRootType.value[i]] === 'closed'));
      if (!roots.size) continue;
      const shown = new Set(layout.nodeIndex.filter((_, i) => {
        const bounds = layout.bounds[i], styles = (layout.styles[i] ?? []).map(index => strings[index]);
        return bounds[2] > 0 && bounds[3] > 0 && styles[0] !== 'hidden' && styles[1] !== 'none' && styles[2] !== '0';
      }));
      for (let i = 0; i < nodes.nodeName.length; i++) {
        if (!shown.has(i)) continue;
        // DOMSnapshot marks each node in a shadow tree; the field itself may carry the flag.
        let parent = i;
        while (parent >= 0 && !roots.has(parent)) parent = nodes.parentIndex[parent];
        if (parent < 0) continue;
        const fields = {};
        for (let j = 0; j < nodes.attributes[i].length; j += 2) {
          const name = strings[nodes.attributes[i][j]];
          if (['type', 'name', 'id', 'autocomplete', 'placeholder', 'aria-label', 'contenteditable'].includes(name)) fields[name] = strings[nodes.attributes[i][j + 1]] ?? '';
        }
        if (!['INPUT', 'TEXTAREA'].includes(strings[nodes.nodeName[i]]) && (fields.contenteditable === undefined || fields.contenteditable === 'false')) continue;
        if (fields.type === 'password' || sensitive.test(Object.values(fields).join(' ')) || /card[-_ ]?(?:number|expiry)|recovery[-_ ]?code/i.test(Object.values(fields).join(' '))) return true;
      }
    }
  }
  return false;
}

async function guards(entry, page, allowSensitive = false) {
  if (entry.dialog) throw new Error('网页有待处理的对话框，请先使用 preview_dialog 或手动处理');
  const list = await contexts(entry, page);
  if (!list.length) throw new Error('预览页尚未就绪');
  let privatePage = false;
  for (const context of list) {
    const fields = await nativeFields(context.frame);
    if (fields.challengePage) throw new Error('页面要求人机验证。请在预览窗口中手动完成。');
    const state = await inspectContext(entry, context);
    if (fields.privatePage || state.sensitive) privatePage = true;
  }
  if (!privatePage) privatePage = await closedShadowPrivate(entry);
  if (privatePage && !allowSensitive) throw new Error('页面包含私密输入，请手动操作。');
  return { contexts: list, sensitive: privatePage };
}

function protectedAx(nodes) {
  return nodes.some(node => node.properties?.some(item => item.name === 'protected' && item.value?.value === true) ||
    ['textbox', 'searchbox', 'combobox'].includes(node.role?.value) && sensitive.test(node.name?.value ?? ''));
}

function resetDebugger(entry) {
  entry.emulation = '';
  entry.cdpReady = false;
  entry.childSessions?.clear();
  entry.snapshotRefs?.clear();
  if (!entry.view.webContents.isDestroyed()) {
    if (entry.cdpListener) entry.view.webContents.debugger.off('message', entry.cdpListener);
    if (entry.cdpDetachListener) entry.view.webContents.debugger.off('detach', entry.cdpDetachListener);
    try {
      if (entry.view.webContents.debugger.isAttached()) entry.view.webContents.debugger.detach();
    } catch {}
  }
  entry.cdpListener = null;
  entry.cdpDetachListener = null;
}

module.exports = {
  inspectPreview,
  sensitive,
  secretToken,
  challenge,
  redact,
  isInvisibleRecaptchaUrl,
  cdp,
  send,
  initialize,
  contexts,
  inspectContext,
  guards,
  protectedAx,
  resetDebugger
};
