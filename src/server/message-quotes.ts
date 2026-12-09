import fs from 'node:fs';
import type { DuolaWorkDatabase } from './db.js';
import type { SpaceStore } from './space.js';

/** Optional owner-HTTP quote enrichment. Plain messages keep their existing path. */
export function hydrateMessageQuotes(db: DuolaWorkDatabase, space: SpaceStore, targetThreadId: string,
  body: unknown, references: unknown): unknown {
  if (typeof body !== 'string' || !Array.isArray(references) || !references.length) return body;
  if (!db.sqlite.prepare('SELECT 1 FROM v2_threads WHERE id=?').get(targetThreadId)) return body;
  const imageUrls = /!\[[^\]]*\]\((\/api\/v2\/(?:chat-images|space\/files)\/[\w-]+)\)/g;
  const sources = new Map<string, Set<string>>();
  for (const reference of references) {
    if (!reference || typeof reference.threadId !== 'string' || typeof reference.messageId !== 'string') continue;
    const source = db.sqlite.prepare('SELECT body FROM v2_thread_messages WHERE id=? AND thread_id=?')
      .get(reference.messageId, reference.threadId) as { body: string } | undefined;
    if (!source) continue;
    for (const match of source.body.matchAll(imageUrls)) {
      const owners = sources.get(match[1]) ?? new Set<string>();
      owners.add(reference.threadId); sources.set(match[1], owners);
    }
  }
  const replacements = new Map<string, string>();
  let missing = false;
  for (const match of body.matchAll(imageUrls)) {
    const url = match[1];
    if (replacements.has(url)) continue;
    const owners = sources.get(url);
    try {
      const id = url.split('/').at(-1)!;
      const chat = url.startsWith('/api/v2/chat-images/') ? space.getChatImageWithPath(id) : null;
      const file = url.startsWith('/api/v2/space/files/') ? space.getFileWithPath(id) : null;
      const source = chat?.image ?? file?.file;
      const absPath = chat?.absPath ?? file?.absPath;
      if (source?.threadId === targetThreadId) { replacements.set(url, url); continue; }
      if (!source || !absPath || !owners?.has(source.threadId) || !source.mimeType.startsWith('image/')) {
        missing = true; continue;
      }
      const image = space.saveChatImageBuffer({ threadId: targetThreadId, name: source.name, mimeType: source.mimeType,
        buffer: fs.readFileSync(absPath), uploaderId: 'owner', reuseIdentical: true });
      replacements.set(url, image.url);
    } catch { missing = true; }
  }
  const result = body.replace(imageUrls, (raw, url: string) => replacements.has(url) ? raw.replace(url, replacements.get(url)!) : raw);
  return result + (missing ? '\n\n[引用提示：部分图片暂时无法读取，正文已保留。请勿假定已看到缺失图片，可重新附图后继续。]' : '');
}
