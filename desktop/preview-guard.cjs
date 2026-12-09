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
  const fields = [...document.querySelectorAll('input,textarea,[contenteditable=true]')];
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
  const describe = el => {
    const label = redact(clean(el.getAttribute('aria-label') ||
      [...(el.labels ?? [])].map(label => label.textContent).join(' ') || el.innerText || el.placeholder || el.getAttribute('title')));
    return { tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || null, label, type: el.getAttribute('type') || null };
  };

  if (command.operation === 'guard') return { sensitive: sensitivePage, captureBlocked: visibleFrames.some(frame => !frame.contentDocument) };
  if (command.operation === 'snapshot') {
    const targets = new Map();
    const list = [];
    if (!sensitivePage) {
      for (const el of document.querySelectorAll('button,a[href],input,textarea,[role=button],[role=link],[role=textbox],[contenteditable=true]')) {
        if (!visible(el) || el.disabled || fieldSensitive(el) || (el.tagName === 'INPUT' && !['text','search','url','email','number','button','submit','checkbox','radio',''].includes(el.type))) continue;
        const id = 'p_' + (globalThis.dwPreviewTargetSequence = (globalThis.dwPreviewTargetSequence || 0) + 1);
        targets.set(id, el);
        list.push({ id, ...describe(el) });
        if (list.length >= 45) break;
      }
    }
    globalThis.dwPreviewTargets = targets;
    return { title: sensitivePage ? '' : redact(clean(document.title)), text: sensitivePage ? '' : safeText.slice(0, 5000),
      targets: list, sensitive: sensitivePage, captureBlocked: visibleFrames.some(frame => !frame.contentDocument) };
  }
  if (sensitivePage) return { error: '页面包含私密输入，请手动操作。' };
  if (command.action === 'scroll') {
    if (command.operation === 'act') scrollBy(0, command.deltaY);
    return { ok: true, label: '滚动页面' };
  }
  const el = globalThis.dwPreviewTargets?.get(command.targetId);
  if (!el?.isConnected || !visible(el) || el.disabled || fieldSensitive(el)) return { error: '网页目标已变化，请重新获取快照。' };
  const label = describe(el).label;
  const targetStamp = JSON.stringify([label, el.getAttribute('href'), el.form?.action ?? el.closest('form')?.action,
    el.formAction, el.type, el.tagName, el.name]);
  if (command.operation === 'inspect') return { ok: true, label, targetStamp };
  if (targetStamp !== command.targetStamp) return { error: '网页目标已变化，请重新确认。' };

  if (command.action === 'click') {
    el.scrollIntoView({ block: 'center' });
    el.click();
  } else {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable) ||
        el.readOnly || (el instanceof HTMLInputElement && !['text','search','url','email','number'].includes(el.type))) {
      return { error: '该控件不支持普通文本输入。' };
    }
    const value = command.text;
    el.focus();
    if (el.isContentEditable) el.textContent = value;
    else {
      const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, value);
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return { ok: true, label };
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

async function contexts(entry) {
  await initialize(entry);
  const result = [];
  for (const [sessionId, targetInfo] of [[undefined, undefined], ...entry.childSessions.entries()]) {
    if (targetInfo?.url && isInvisibleRecaptchaUrl(targetInfo.url)) continue;
    try {
      const tree = await send(entry, 'Page.getFrameTree', {}, sessionId);
      const mainId = tree.frameTree.frame.id;
      const frames = [];
      const collect = node => {
        frames.push(node.frame);
        for (const child of node.childFrames ?? []) collect(child);
      };
      collect(tree.frameTree);
      for (const frame of frames) {
        if (frame.url && isInvisibleRecaptchaUrl(frame.url)) continue;
        try {
          const world = await send(entry, 'Page.createIsolatedWorld', { frameId: frame.id, worldName: 'duolawork-preview-safe' }, sessionId);
          result.push({ sessionId, frameId: frame.id, contextId: world.executionContextId, isMainFrame: !sessionId && frame.id === mainId });
        } catch {}
      }
    } catch {}
  }
  return result;
}

async function inspectContext(entry, context, operation = 'guard') {
  const result = await send(entry, 'Runtime.evaluate', {
    expression: '(' + inspectPreview.toString() + ')(' + JSON.stringify({ operation }) + ')',
    contextId: context.contextId,
    returnByValue: true,
    awaitPromise: true
  }, context.sessionId);
  if (result.exceptionDetails) throw new Error('无法安全读取此预览页面');
  const value = result.result?.value ?? {};
  if (value.error) throw new Error(value.error);
  return value;
}

async function guards(entry, allowSensitive = false) {
  if (entry.dialog) throw new Error('网页有待处理的对话框，请先使用 preview_dialog 或手动处理');
  const list = await contexts(entry);
  if (!list.length) throw new Error('预览页尚未就绪');
  let privatePage = false;
  for (const context of list) {
    const state = await inspectContext(entry, context);
    if (state.sensitive) privatePage = true;
  }
  if (privatePage && !allowSensitive) throw new Error('页面包含私密输入，请手动操作。');
  return { contexts: list, sensitive: privatePage };
}

function protectedAx(nodes) {
  return nodes.some(node => node.properties?.some(item => item.name === 'protected' && item.value?.value === true) ||
    ['textbox', 'searchbox', 'combobox'].includes(node.role?.value) && sensitive.test(node.name?.value ?? ''));
}

function resetDebugger(entry) {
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
