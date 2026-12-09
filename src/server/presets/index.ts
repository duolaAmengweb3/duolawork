import type { DuolaWorkDatabase } from '../db.js';
import type { DuolaBaseClient } from '../duolabase-client.js';
import type { Notifications } from '../notifications.js';
import type { SpaceStore } from '../space.js';
import type { ThreadEngine } from '../threads.js';
import { PresetMateEngine } from './engine.js';
import { codeGuardPlugin } from './plugin-code-guard.js';
import { inboxSignalPlugin } from './plugin-inbox-signal.js';
import { kbFileHygienePlugin } from './plugin-kb-hygiene.js';

export { PresetMateEngine, PERSONAL_GLOBAL_PROJECT_ID } from './engine.js';
export { kbFileHygienePlugin, inboxSignalPlugin, codeGuardPlugin };
export type * from './types.js';

export function createPresetMateEngine(
  db: DuolaWorkDatabase,
  threads: ThreadEngine,
  space: SpaceStore,
  duolabase: DuolaBaseClient,
  notifications?: Notifications
): PresetMateEngine {
  const engine = new PresetMateEngine(db, threads, space, duolabase, notifications);
  engine.register(kbFileHygienePlugin);
  engine.register(inboxSignalPlugin);
  engine.register(codeGuardPlugin);
  return engine;
}
