import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bridgeInstructions, bridgeMaterials, bridgeOutputFiles } from '../src/server/drivers/bridge-materials.js';
import { RemoteBridgeDriver } from '../src/server/drivers/remote-bridge-driver.js';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const tools = ['space_list_materials', 'space_read_material'].map(name => ({name, description: '', inputSchema: {}}));

test('bridge sends exact binary bytes and document revisions into the receiving channel, resuming without duplicate files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-materials-'));
  try {
    const binary = randomBytes(160001);
    const filename = path.join(dir, '原始附件.zip');
    fs.writeFileSync(filename, binary);
    const items = [
      {id: 'fil_binary', kind: 'file', title: '原始附件.zip', sizeBytes: binary.length},
      {id: 'art_doc', kind: 'document', title: '接收说明'},
      {id: 'fil_private', kind: 'file', title: '未提供的其他资料'}
    ];
    const reads: string[] = [];
    const input = {prompt: '请读取 fil_binary 和 art_doc', dynamicTools: tools, onToolCall: async (name: string, args: any) => {
      if (name === 'space_list_materials') return {items};
      reads.push(args.id);
      if (args.id === 'art_doc') return {title: '接收说明', headVersion: 7, content: '新版本说明\n你好 Grok', truncated: true};
      assert.equal(args.id, 'fil_binary');
      return {name: '原始附件.zip', absPath: filename, sizeBytes: binary.length, mimeType: 'application/zip'};
    }};
    const uploads = new Map<string, any>();
    const chunks = new Map<string, Map<number, Buffer>>();
    let writes = 0;
    const request = async (route: string, args?: any): Promise<any> => {
      if (args?.action === 'begin') {
        assert.equal(args.channelId, 'channel_receiver');
        assert.equal(args.announce, false);
        if (!uploads.has(args.requestId)) {
          const id = 'upload_' + uploads.size;
          uploads.set(args.requestId, {...args, id, scopeId: args.channelId, chunkSize: 65536, status: 'uploading'});
          chunks.set(id, new Map());
        }
        return uploads.get(args.requestId);
      }
      const upload = [...uploads.values()].find(u => u.id === (args?.uploadId ?? new URL(route, 'http://hub').searchParams.get('uploadId')))!;
      if (!args) return {...upload, received: [...chunks.get(upload.id)!.keys()]};
      if (args.action === 'chunk') {
        const bytes = Buffer.from(args.base64, 'base64');
        chunks.get(upload.id)!.set(args.index, bytes);
        writes++;
        return {index: args.index, received: bytes.length, sha256: sha(bytes)};
      }
      assert.equal(args.action, 'finish');
      const bytes = Buffer.concat([...chunks.get(upload.id)!.entries()].sort(([a], [b]) => a - b).map(([, b]) => b));
      assert.equal(bytes.length, upload.size);
      assert.equal(sha(bytes), upload.sha256);
      if (upload.name.endsWith('.zip')) assert.deepEqual(bytes, binary);
      else assert.equal(bytes.toString(), '新版本说明\n你好 Grok');
      upload.status = 'published';
      return {...upload, id: 'shared_file_' + upload.id, version: 1};
    };
    const first = await bridgeMaterials(input, 'channel_receiver', request);
    const writeCount = writes;
    const second = await bridgeMaterials(input, 'channel_receiver', request);
    assert.equal(first, second);
    assert.equal(uploads.size, 2);
    assert.equal(writes, writeCount);
    assert.deepEqual(reads, ['art_doc', 'fil_binary', 'art_doc', 'fil_binary']);
    assert.match(first, /"partial":true/);
    assert.match(first, /shared_file_/);
    assert.ok(!first.includes(dir));
    assert.ok(!first.includes('fil_private'));
    assert.ok(!first.includes('base64'));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('bridge respects tool grants, rejects scoped read failures and never fetches a guessed local path', async () => {
  const request = async () => { throw new Error('must not contact hub'); };
  assert.equal(await bridgeMaterials({prompt: 'fil_denied'}, 'channel_a', request), '');
  const input = {prompt: 'fil_denied', dynamicTools: tools, onToolCall: async (name: string) => {
    if (name === 'space_list_materials') return {items: [{id: 'fil_denied', kind: 'file'}]};
    throw new Error('资料不存在或无权限');
  }};
  await assert.rejects(bridgeMaterials(input, 'channel_a', request), /无权限/);
});

test('stopping a material transfer prevents any model dispatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cancel-'));
  try {
    const bytes = randomBytes(70000), filename = path.join(dir, 'input.zip');
    fs.writeFileSync(filename, bytes);
    const driver = new RemoteBridgeDriver();
    let posts = 0;
    (driver as any).loadHubCredentials = () => ({});
    (driver as any).hubRequest = async (_creds: unknown, route: string, args: any) => {
      if (route === '/v2/commands') { posts++; throw new Error('must not dispatch'); }
      if (args?.action === 'begin') return {id: 'upload_a', scopeId: 'channel_a', sha256: sha(bytes), size: bytes.length, chunkSize: 65536};
      if (!args) return {status: 'uploading', received: []};
      const chunk = Buffer.from(args.base64, 'base64');
      await driver.abortTurn({} as any, {id: 'cancel-me', bridgeMeta: {bridgeChannelId: 'channel_a'}} as any);
      return {index: args.index, received: chunk.length, sha256: sha(chunk)};
    };
    await assert.rejects(driver.runTurn({attemptId: 'cancel-me', member: {id: 'grok', config: {remoteMode: 'hub-channel'}},
      bridgeMeta: {bridgeChannelId: 'channel_a'}, prompt: 'fil_a', dynamicTools: tools,
      onToolCall: async (name: string) => name === 'space_list_materials'
        ? {items: [{id: 'fil_a', kind: 'file', sizeBytes: bytes.length}]}
        : {name: 'input.zip', absPath: filename, sizeBytes: bytes.length}
    } as any), /已取消/);
    assert.equal(posts, 0);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

function outputFixture(bytes: Buffer) {
  const file = {id: 'shared_file_output', version: 2, scopeId: 'channel_a', authorId: 'grok', status: 'published',
    name: '成果.zip', size: bytes.length, sha256: sha(bytes)};
  const request = async (route: string): Promise<any> => {
    const url = new URL(route, 'http://hub');
    if (!url.searchParams.has('read')) return file;
    const offset = Number(url.searchParams.get('offset'));
    const page = bytes.subarray(offset, offset + 65536);
    return {resourceId: file.id, version: 2, size: file.size, sha256: file.sha256, offset,
      base64: page.toString('base64'), nextOffset: offset + page.length < file.size ? offset + page.length : null};
  };
  return {file, request};
}
const marker = '<duolawork_bridge_file resourceId="shared_file_output" version="2" />';

test('output receipt returns full verified bytes through scoped inline files; duplicate markers download once', async () => {
  const bytes = randomBytes(131101), fixture = outputFixture(bytes);
  let reads = 0;
  const text = await bridgeOutputFiles('完成\n' + marker + '\n' + marker, 'channel_a', 'grok', async route => {
    reads++; return fixture.request(route);
  });
  const encoded = [...text.matchAll(/encoding="base64">([^<]+)</g)];
  assert.equal(encoded.length, 2);
  assert.deepEqual(Buffer.from(encoded[0][1], 'base64'), bytes);
  assert.equal(reads, 4); // details plus 3 pages, once for the exact version
  assert.ok(!text.includes('duolawork_bridge_file'));
});

test('output refuses cross-channel, other-author, changed-version, corrupt and missing byte receipts', async () => {
  for (const change of [{scopeId: 'other'}, {authorId: 'other'}, {version: 3}, {status: 'deleted'}]) {
    const fixture = outputFixture(randomBytes(7));
    Object.assign(fixture.file, change);
    await assert.rejects(bridgeOutputFiles(marker, 'channel_a', 'grok', fixture.request), /不属于/);
  }
  const fixture = outputFixture(randomBytes(70001));
  for (const corrupt of [{nextOffset: 0}, {version: 3}, {sha256: '0'.repeat(64)}, {base64: 'YQ=='}]) {
    await assert.rejects(bridgeOutputFiles(marker, 'channel_a', 'grok', async route => {
      const page = await fixture.request(route);
      return route.includes('read=1') ? {...page, ...corrupt} : page;
    }), /分页/);
  }
  await assert.rejects(bridgeOutputFiles(marker, 'channel_a', 'grok', async route => {
    const page = await fixture.request(route);
    if (route.includes('read=1')) {
      const bytes = Buffer.from(String(page.base64), 'base64'); bytes[0] ^= 1;
      return {...page, base64: bytes.toString('base64')};
    }
    return page;
  }), /哈希/);
});

test('reconciliation imports file receipts after restart and marks failed file transfers incomplete while retaining text', async () => {
  const fixture = outputFixture(randomBytes(12));
  const driver = new RemoteBridgeDriver();
  (driver as any).loadHubCredentials = () => ({endpoint: 'http://unused', adminKey: 'not-for-model'});
  (driver as any).hubRequest = async (_creds: unknown, route: string) => route.startsWith('/v2/channel') ? {
    messages: [{id: 'reply', authorId: 'grok', replyTo: 'request', body: '日报已完成\n' + marker}]
  } : fixture.request(route);
  const attempt = {bridgeMeta: {bridgeChannelId: 'channel_a', bridgeMessageId: 'request'}};
  const result = await driver.reconcileAttempt({id: 'grok', config: {}}, attempt);
  assert.equal(result.state, 'completed');
  assert.match(result.text!, /duolawork_file name="成果.zip"/);
  fixture.file.scopeId = 'other';
  const failed = await driver.reconcileAttempt({id: 'grok', config: {}}, attempt);
  assert.equal(failed.state, 'completed');
  assert.equal(failed.completionState, 'incomplete');
  assert.match(failed.text!, /日报已完成/);
  assert.match(failed.text!, /文件回传未完成/);
  assert.ok(!failed.text!.includes('encoding="base64"'));
  assert.match(bridgeInstructions('channel_a'), /channelId=channel_a/);
});
