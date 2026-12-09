const { isInvisibleRecaptchaUrl } = require('./preview-guard.cjs');

class WebContentsCDPTransport {
  constructor(webContents, targetId, options = {}) {
    this.wc = webContents;
    this.debugger = webContents.debugger;
    this.targetId = targetId;
    this.pageSessionId = 'dw-session-' + webContents.id;
    this.getTheme = typeof options.getTheme === 'function' ? options.getTheme : () => 'system';
    this.getChildSessions = typeof options.getChildSessions === 'function' ? options.getChildSessions : () => null;
    this.closed = false;
    this.childSessionsSent = new Set();
    this.ignoredSessionsResumed = new Set();
    this.onmessage = undefined;
    this.onclose = undefined;
    if (!this.debugger.isAttached()) this.debugger.attach('1.3');
    this._onMessage = (_event, method, params, childSessionId) => {
      if (this.closed || !this.onmessage) return;
      if (method === 'Target.attachedToTarget') {
        if (!this.announceChild(params)) return;
      } else if (method === 'Target.detachedFromTarget') {
        this.childSessionsSent.delete(params.sessionId);
        this.ignoredSessionsResumed.delete(params.sessionId);
      }
      this.onmessage({ method, params, sessionId: childSessionId || this.pageSessionId });
    };
    this._onDetach = (_event, reason) => {
      this.close(reason);
    };
    this.debugger.on('message', this._onMessage);
    this.debugger.on('detach', this._onDetach);
  }

  announceChild(params) {
    const id = params.sessionId;
    if (isInvisibleRecaptchaUrl(params.targetInfo?.url)) {
      if (!this.ignoredSessionsResumed.has(id)) {
        this.ignoredSessionsResumed.add(id);
        // Auto-attach may pause a target. Filtering it must not freeze the site's own script.
        void this.debugger.sendCommand('Runtime.runIfWaitingForDebugger', {}, id).catch(() => {});
      }
      return false;
    }
    if (this.childSessionsSent.has(id)) return false;
    this.childSessionsSent.add(id);
    return true;
  }

  _reply(id, result, sessionId) {
    if (this.closed || !this.onmessage) return;
    this.onmessage(sessionId ? { id, result, sessionId } : { id, result });
  }

  _error(id, message, sessionId) {
    if (this.closed || !this.onmessage) return;
    this.onmessage(sessionId ? { id, error: { code: -32000, message }, sessionId } : { id, error: { code: -32000, message } });
  }

  _targetInfo() {
    return {
      targetId: this.targetId,
      type: 'page',
      title: this.wc.isDestroyed() ? '' : this.wc.getTitle(),
      url: this.wc.isDestroyed() ? 'about:blank' : (this.wc.getURL() || 'about:blank'),
      attached: true,
      canAccessOpener: false,
      browserContextId: 'dw-preview-ctx'
    };
  }

  send(message) {
    if (this.closed) return;
    const { id, method, params = {}, sessionId } = message || {};
    if (!sessionId) {
      Promise.resolve().then(() => {
        if (this.closed) return;
        if (method === 'Browser.getVersion') {
          return this._reply(id, {
            protocolVersion: '1.3',
            product: 'Chrome/' + (process.versions.chrome || '136.0.0.0'),
            revision: '',
            userAgent: this.wc.isDestroyed() ? '' : this.wc.getUserAgent(),
            jsVersion: process.versions.v8 || ''
          });
        }
        if (method === 'Browser.getBrowserContexts') return this._reply(id, { browserContextIds: [] });
        if (method === 'Target.createTarget') return this._error(id, '仅允许通过内置预览 API 打开新标签');
        if (method === 'Target.setAutoAttach') {
          this.onmessage?.({
            method: 'Target.attachedToTarget',
            params: { sessionId: this.pageSessionId, targetInfo: this._targetInfo(), waitingForDebugger: false }
          });
          return this._reply(id, {});
        }
        if (method === 'Target.getTargetInfo') {
          const requested = params?.targetId;
          if (!requested || requested === 'browser') {
            return this._reply(id, {
              targetInfo: { targetId: 'browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false }
            });
          }
          return this._reply(id, { targetInfo: this._targetInfo() });
        }
        if (method === 'Target.getTargets') return this._reply(id, { targetInfos: [this._targetInfo()] });
        return this._reply(id, {});
      }).catch(err => this._error(id, err?.message || String(err)));
      return;
    }

    if (this.wc.isDestroyed()) {
      return this._error(id, '预览页面已关闭', sessionId);
    }

    let forwardParams = params;
    // These are existing Electron targets. Attaching automation must not pause the site's frames.
    if (method === 'Target.setAutoAttach') forwardParams = { ...params, waitForDebuggerOnStart: false };
    // Playwright sends Emulation.setEmulatedMedia with empty features on attach;
    // preserve explicit user light/dark appearance unless theme was reset to system.
    if (method === 'Emulation.setEmulatedMedia' && (!params.features || params.features.length === 0) && !params.media) {
      const theme = this.getTheme();
      if (theme === 'light' || theme === 'dark') {
        forwardParams = { ...params, features: [{ name: 'prefers-color-scheme', value: theme }] };
      }
    }

    const childSessionId = sessionId === this.pageSessionId ? undefined : sessionId;
    (childSessionId
      ? this.debugger.sendCommand(method, forwardParams, childSessionId)
      : this.debugger.sendCommand(method, forwardParams)
    ).then(
      res => {
        if (!childSessionId && method === 'Target.setAutoAttach') {
          const existing = this.getChildSessions();
          if (existing) {
            for (const [sid, targetInfo] of existing.entries()) {
              if (!this.announceChild({ sessionId: sid, targetInfo })) continue;
              this.onmessage?.({
                method: 'Target.attachedToTarget',
                params: { sessionId: sid, targetInfo, waitingForDebugger: false },
                sessionId: this.pageSessionId
              });
            }
          }
        }
        this._reply(id, res ?? {}, sessionId);
      },
      err => this._error(id, err?.message || String(err), sessionId)
    );
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.childSessionsSent.clear();
    this.ignoredSessionsResumed.clear();
    if (!this.wc.isDestroyed()) {
      this.debugger.off('message', this._onMessage);
      this.debugger.off('detach', this._onDetach);
    }
    this.onclose?.(reason);
  }
}

async function createWebContentsTransport(webContents, options) {
  if (!webContents || webContents.isDestroyed()) {
    throw new Error('预览页面已关闭');
  }
  const debug = webContents.debugger;
  if (!debug.isAttached()) debug.attach('1.3');
  const { frameTree } = await debug.sendCommand('Page.getFrameTree');
  return new WebContentsCDPTransport(webContents, frameTree.frame.id, options);
}

module.exports = { WebContentsCDPTransport, createWebContentsTransport };
