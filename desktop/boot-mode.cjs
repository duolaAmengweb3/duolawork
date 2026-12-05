const DEFAULT_CLOUD_URL = 'https://work.manyaitool.com';

/**
 * Resolves desktop startup mode.
 * Unified under the single Local-First workbench model: Desktop always boots the local workbench,
 * while mobile access and remote execution nodes attach safely via LAN + multiplexed WSS relay.
 */
function resolveDesktopBootMode() {
  return { mode: 'local', cloudUrl: '' };
}

module.exports = { DEFAULT_CLOUD_URL, resolveDesktopBootMode };
