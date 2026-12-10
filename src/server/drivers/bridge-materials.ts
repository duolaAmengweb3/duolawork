import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { TurnDispatchInput } from './types.js';

type Request = (route: string, body?: Record<string, unknown>) => Promise<any>;
const LIMIT = 24 * 1024 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const safeName = (name: string) => name.replace(/[\x00-\x1f/\\<>"&]/g, '_').slice(0, 180) || 'material';

/** Use the existing channel-scoped byte transport, never give the model admin credentials. */
export async function bridgeMaterials(input: Pick<TurnDispatchInput, 'prompt' | 'dynamicTools' | 'onToolCall'>, channelId: string, request: Request, onProgress?: () => void) {
  const allowed = new Set(input.dynamicTools?.map(t => t.name));
  if (!input.onToolCall || !allowed.has('space_list_materials') || !allowed.has('space_read_material')) return '';
  const listed = await input.onToolCall('space_list_materials', {}) as {items?: Array<Record<string, any>>};
  const items = (listed.items ?? []).filter(item => typeof item.id === 'string');
  // Only material IDs delivered in this turn are candidates. Small documents precede large media.
  const referenced = items.filter(item => input.prompt.includes(item.id))
    .sort((a, b) => Number(a.sizeBytes ?? 0) - Number(b.sizeBytes ?? 0));
  if (!referenced.length) return '';
  const rows: unknown[] = [];
  let total = 0;
  for (const item of referenced.slice(0, 40)) {
    onProgress?.();
    if (Number(item.sizeBytes ?? 0) > LIMIT - total) {
      rows.push({sourceId: item.id, name: item.title, unavailable: '本轮传输预算不足，尚未传输，不能声称已读'});
      continue;
    }
    const material = await input.onToolCall('space_read_material', {kind: item.kind, id: item.id}) as Record<string, any>;
    let bytes: Buffer;
    let mime: string;
    let name: string;
    if (item.kind === 'file') {
      // absPath comes exclusively from the scoped server callback, never from model text.
      const handle = await fs.open(String(material.absPath), 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > LIMIT - total || stat.size !== material.sizeBytes) {
          throw new Error('空间文件大小已变化或超过本轮传输预算');
        }
        const buffer = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < buffer.length) {
          const read = await handle.read(buffer, length, buffer.length - length, length);
          if (!read.bytesRead) break;
          length += read.bytesRead;
        }
        if (length !== stat.size) throw new Error('空间文件在传输时大小发生变化');
        bytes = buffer.subarray(0, length);
      } finally { await handle.close(); }
      name = safeName(String(material.name));
      mime = String(material.mimeType || 'application/octet-stream');
    } else {
      name = safeName(String(material.title || item.title));
      const extension = item.kind === 'link' ? '.json' : '.md';
      if (!name.toLowerCase().endsWith(extension)) name = name.slice(0, 170) + extension;
      mime = item.kind === 'link' ? 'application/json' : 'text/markdown';
      bytes = Buffer.from(item.kind === 'link'
        ? JSON.stringify({title: material.title, url: material.url, note: material.note})
        : String(material.content ?? ''), 'utf8');
    }
    if (!bytes.length || bytes.length > LIMIT - total) {
      rows.push({sourceId: item.id, name, unavailable: '空资料或超过本轮传输预算，尚未传输'});
      continue;
    }
    const sha256 = hash(bytes);
    // Same channel + exact contents/name => one resumable immutable upload across attempts.
    const requestId = 'dw2-material-' + hash(Buffer.from(JSON.stringify([channelId, name, mime, sha256])));
    const upload = await request('/v2/shared', {
      action: 'begin', requestId, channelId, name, mime, size: bytes.length, sha256, announce: false
    });
    if (!upload.id || upload.scopeId !== channelId || upload.sha256 !== sha256 ||
        upload.size !== bytes.length || upload.chunkSize !== 65536) throw new Error('远端资料上传登记不匹配');
    const status = await request(`/v2/shared?uploadId=${encodeURIComponent(upload.id)}`);
    if (!['uploading', 'published'].includes(status.status)) throw new Error('远端资料上传已关闭');
    if (status.status !== 'published') {
      const received = new Set(status.received ?? []);
      for (let offset = 0, index = 0; offset < bytes.length; offset += upload.chunkSize, index++) {
        onProgress?.();
        if (received.has(index)) continue;
        const chunk = bytes.subarray(offset, offset + upload.chunkSize);
        const ack = await request('/v2/shared', {action: 'chunk', uploadId: upload.id, index, base64: chunk.toString('base64')});
        if (ack.index !== index || ack.received !== chunk.length || ack.sha256 !== hash(chunk)) {
          throw new Error('远端资料分块校验失败');
        }
      }
    }
    const file = await request('/v2/shared', {action: 'finish', uploadId: upload.id});
    if (!/^shared_file_[\w-]+$/.test(file.id) || file.scopeId !== channelId ||
        file.sha256 !== sha256 || file.size !== bytes.length || !Number.isSafeInteger(file.version)) {
      throw new Error('远端资料发布校验失败');
    }
    total += bytes.length;
    rows.push({sourceId: item.id, sourceVersion: material.headVersion ?? item.version, name, resourceId: file.id, version: file.version, size: file.size,
      sha256, ...(material.truncated ? {partial: true, warning: '仅正文节选，未传输全文'} : {})});
  }
  if (referenced.length > 40) rows.push({unavailable: '超过本轮40份资料，余下资料尚未传输'});
  return `\n\n<duolawork_bridge_materials>\n${JSON.stringify(rows)}\n</duolawork_bridge_materials>\n`;
}

export function bridgeInstructions(channelId: string) {
  return `\n[远端桥接读写与回传]\n` +
    `本轮原生 Hub 群 channelId=${channelId}。文字完成回复交回当前请求；如调用原生 post_message，channelId 必须用这个 channel_ ID，不要使用 thr_ 会话 ID。\n` +
    `上面的新版 fil_/art_ 是来源 ID，不能传给旧版 read_file 或空间管理直链。资料映射中的 shared_file_ ID 已在本群发布真实字节，请用 shared_files/read_shared_file，二进制下载须逐页读完并核对 size/sha256。partial 标记表示只收到节选；没有 resourceId 的资料尚未传输，不能声称已读。\n` +
    `若工具目录未更新，可用原生 post_message(channelId=本群,requestId=唯一值,body="HUB_SHARED_TOOL_V1\\n"+JSON.stringify({name:"read_shared_file",arguments:{resourceId:"映射的shared_file_ID",version:1,offset:0}})) 调用兼容共享工具。body 中 \\n 表示一个真正换行。\n` +
    `回传成果文件：先用本群的 begin_file/write_file_chunk/finish_file 发布真实文件，然后在最终回复写 <duolawork_bridge_file resourceId="shared_file_ID" version="1" />，工作台会校验字节并保存到本会话资料区。此标记仅用于你本群发布的成果，不能代替实际上传。小文本也可直接用 duolawork_file 标签保存。\n`;
}

/** Convert explicit output receipts to the existing scoped inline-file path, including recovery. */
export async function bridgeOutputFiles(text: string, channelId: string, memberId: string, request: Request) {
  const pattern = /<duolawork_bridge_file\s+resourceId="(shared_file_[\w-]+)"\s+version="([1-9]\d*)"\s*\/>/g;
  const outputs = [...text.matchAll(pattern)];
  if (outputs.length > 10) throw new Error('单次最多回传10份成果文件');
  const replacements = new Map<string, string>();
  let total = 0;
  for (const match of outputs) {
    if (replacements.has(match[0])) continue;
    const id = match[1], version = Number(match[2]);
    const route = `/v2/shared?resourceId=${encodeURIComponent(id)}&version=${version}`;
    const file = await request(route);
    if (file.id !== id || file.scopeId !== channelId || file.authorId !== memberId ||
        file.version !== version || file.status !== 'published') throw new Error('成果文件不属于本群执行者或版本不可用');
    if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > LIMIT - total ||
        !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('成果文件大小或哈希无效');
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < file.size) {
      const page = await request(`${route}&read=1&offset=${offset}`);
      const bytes = Buffer.from(String(page.base64 || ''), 'base64');
      const end = offset + bytes.length;
      if (page.resourceId !== id || page.version !== version || page.size !== file.size ||
          page.sha256 !== file.sha256 || page.offset !== offset || bytes.length !== Math.min(65536, file.size - offset) ||
          page.nextOffset !== (end < file.size ? end : null)) throw new Error('成果文件分页不完整或版本已变化');
      chunks.push(bytes);
      offset = end;
    }
    const bytes = Buffer.concat(chunks);
    if (hash(bytes) !== file.sha256) throw new Error('成果文件哈希校验失败，未保存');
    total += bytes.length;
    const name = safeName(String(file.name));
    replacements.set(match[0], `<duolawork_file name="${name}" encoding="base64">${bytes.toString('base64')}</duolawork_file>`);
  }
  return text.replace(pattern, marker => replacements.get(marker)!);
}
