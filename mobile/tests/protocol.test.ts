import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMobilePairUrl } from '../../src/shared/mobile-pairing.js';
import {
  evaluateUpdateAvailability,
  validateMobileReleaseManifest
} from '../../src/shared/mobile-release.js';
import { normalizeLoginCode, normalizeWorkbenchAddress, parseMobilePairInput, readSessionStatus } from '../src/connection.js';
import { SseParser, makeEventSource } from '../src/sse.js';

test('Only HTTPS and private-network HTTP workstation origins are accepted', () => {
  assert.equal(normalizeWorkbenchAddress(' https://work.example.com/// '), 'https://work.example.com');
  assert.equal(normalizeWorkbenchAddress('http://192.168.1.100:8780/'), 'http://192.168.1.100:8780');
  assert.equal(normalizeWorkbenchAddress('http://[fd00::7]:8780/'), 'http://[fd00::7]:8780');
  assert.equal(normalizeWorkbenchAddress('http://localhost:8780/'), 'http://localhost:8780');
  assert.equal(normalizeWorkbenchAddress('work.example.com'), 'https://work.example.com');
  assert.equal(normalizeWorkbenchAddress('work.example.com:8443'), 'https://work.example.com:8443');
  assert.equal(normalizeWorkbenchAddress('192.168.1.100:8780'), 'http://192.168.1.100:8780');
  assert.equal(normalizeWorkbenchAddress('localhost:8780'), 'http://localhost:8780');
  assert.equal(normalizeWorkbenchAddress('[::1]:443'), 'http://[::1]:443');
  for (const address of ['http://example.com', 'https://user:name@example.com/', 'ftp://example.com',
    'http://192.168.1.100.example.com', 'http://[::ffff:cb00:7101]', 'https://example.com/path',
    'https://example.com/?token=sample', 'file:///tmp/file', 'https://work.example.com/#/login',
    'example.com/hidden/..', 'javascript:123', 'example.com?', 'user@example.com', 'example.com:123/hidden']) {
    assert.throws(() => normalizeWorkbenchAddress(address), Error, address);
  }
});

test('Only explicit session rejection is treated as invalid, and code separators are ignored', async () => {
  assert.equal(await readSessionStatus(Response.json({ authenticated: true })), true);
  assert.equal(await readSessionStatus(Response.json({ authenticated: false })), false);
  assert.equal(await readSessionStatus(new Response(null, { status: 401 })), false);
  await assert.rejects(readSessionStatus(Response.json({ authenticated: false }, { status: 503 })));
  await assert.rejects(readSessionStatus(Response.json({ error: 'maintenance' })));
  assert.equal(normalizeLoginCode(' 12- 34\t-56 '), '123456');

  const pairUri = buildMobilePairUrl({ server: 'https://work.example.com/', code: ' 83-92 01 ', name: '我的团队' });
  assert.deepEqual(parseMobilePairInput(pairUri), {
    kind: 'pair',
    address: 'https://work.example.com',
    code: '839201',
    name: '我的团队'
  });
  const dualUri = buildMobilePairUrl({
    server: 'https://work.example.com/',
    lan: 'http://192.168.1.50:18782/',
    code: ' 83-92 01 ',
    name: '我的团队'
  });
  assert.deepEqual(parseMobilePairInput(dualUri), {
    kind: 'pair',
    address: 'https://work.example.com',
    lan: 'http://192.168.1.50:18782',
    code: '839201',
    name: '我的团队'
  });
  assert.deepEqual(parseMobilePairInput('work.example.com'), {
    kind: 'address',
    address: 'https://work.example.com'
  });
  for (const bad of ['duolawork://wrong?server=https://work.example.com&code=123456',
    'duolawork://connect?server=http://work.example.com&code=123456',
    'duolawork://connect?server=https://work.example.com&code=bad!']) {
    assert.throws(() => parseMobilePairInput(bad), Error, bad);
  }
  assert.deepEqual(
    parseMobilePairInput('duolawork://connect?server=https://work.example.com&code=123456&lan=http://public.example.com:8780'),
    { kind: 'pair', address: 'https://work.example.com', code: '123456' }
  );
});

test('SSE handles split CRLF, multiline data, named events, comments, ID resets and reconnect hints', () => {
  const frames: unknown[] = [];
  const retries: number[] = [];
  const parser = new SseParser('old', frame => frames.push(frame), ms => retries.push(ms));
  parser.push(': ping\rid: 4\r\nretry: 15\r');
  parser.push('\nevent: notice\ndata: {\ndata: "test":1}\r');
  parser.push('\n\r\nid: 5\n\ndata: next\n\n');
  parser.push('id:\ndata: reset\n\n');
  assert.deepEqual(retries, [15]);
  assert.deepEqual(frames, [
    { type: 'notice', data: '{\n"test":1}', id: '4' },
    { type: 'message', data: 'next', id: '5' },
    { type: 'message', data: 'reset', id: '' }
  ]);
});

test('SSE reconnect sends Last-Event-ID and ignores further frames after revocation', async () => {
  let visits = 0;
  const states: boolean[] = [];
  const stream = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No revocation frame received')), 3000);
    const events = makeEventSource(async (_url, init) => {
      visits++;
      if (visits === 1) return stream('retry: 1\nid: 42\ndata: first\n\n');
      try { assert.equal(new Headers(init?.headers).get('Last-Event-ID'), '42'); } catch (error) { reject(error); }
      return stream('data: {"type":"auth.revoked"}\n\ndata: stale\n\n');
    }, () => {
      clearTimeout(timer);
      assert.equal(es.readyState, es.CLOSED);
      resolve();
    }, online => { states.push(online); });
    const es = new events.EventSource('/api/v2/events');
    es.onmessage = event => {
      if (event.data !== 'first') reject(new Error('Unexpected public message: ' + event.data));
    };
  });
  assert.equal(visits, 2);
  assert.deepEqual(states, [true, false, true]);
});

test('SSE keeps retrying through a sustained outage and recovers after the server returns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let visits = 0;
  const states: boolean[] = [];
  const messages: string[] = [];
  const events = makeEventSource(async () => {
    if (++visits <= 5) throw new Error('network unavailable');
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: recovered\n\n')); }
    }), { headers: { 'content-type': 'text/event-stream' } });
  }, () => assert.fail('Outage should not revoke the session'), online => states.push(online));
  const stream = new events.EventSource('/api/v2/events');
  stream.onmessage = event => messages.push(event.data);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(stream.readyState, stream.CONNECTING);
      t.mock.timers.tick(10_000);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(visits, 6);
    assert.deepEqual(states, [false, false, false, false, false, true]);
    assert.deepEqual(messages, ['recovered']);
  } finally { stream.close(); }
});

test('SSE treats 503 workbench_offline as host_offline without revoking and emits sync.full_refresh after an open drop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let visits = 0;
  let controller1: ReadableStreamDefaultController<Uint8Array> | null = null;
  const states: Array<{ online: boolean; reason?: string }> = [];
  const messages: string[] = [];
  let wasRevoked = false;
  const events = makeEventSource(
    async () => {
      visits++;
      if (visits === 1) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              controller1 = c;
              c.enqueue(new TextEncoder().encode('data: initial\n\n'));
            }
          }),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      }
      if (visits === 2) {
        return Response.json({ error: 'workbench_offline', status: 'offline' }, { status: 503 });
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: back_online\n\n'));
          }
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      );
    },
    () => {
      wasRevoked = true;
    },
    (online, reason) => {
      states.push({ online, reason });
    }
  );
  const stream = new events.EventSource('/api/v2/events');
  stream.onmessage = event => messages.push(event.data);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(states[0]?.online, true);
    controller1!.close();
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(5_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(5_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(wasRevoked, false);
    assert.ok(states.some(s => !s.online && s.reason === 'host_offline'));
    assert.equal(states[states.length - 1]?.online, true);
    assert.ok(messages.includes('initial'));
    assert.ok(messages.includes('{"type":"sync.full_refresh"}'));
    assert.ok(messages.includes('back_online'));
  } finally {
    stream.close();
  }
});

test('Mobile release manifest parser and update evaluator enforce integrity constraints', () => {
  const validSha = '9'.repeat(64);
  const manifest = validateMobileReleaseManifest({
    platform: 'android',
    applicationId: 'com.duolawork.mobile',
    versionCode: 5,
    versionName: '3.0.4',
    minVersionCode: 3,
    fileName: 'DuolaWork-android-3.0.4.apk',
    sizeBytes: 2048,
    sha256: validSha,
    notes: '修复已知问题'
  });
  assert.ok(manifest);
  assert.deepEqual(evaluateUpdateAvailability(4, manifest), { hasUpdate: true, mandatory: false });
  assert.deepEqual(evaluateUpdateAvailability(2, manifest), { hasUpdate: true, mandatory: true });
  assert.deepEqual(evaluateUpdateAvailability(5, manifest), { hasUpdate: false, mandatory: false });
  assert.equal(
    validateMobileReleaseManifest({
      platform: 'android',
      applicationId: 'com.other.app',
      versionCode: 5,
      versionName: '3.0.4',
      fileName: 'a.apk',
      sizeBytes: 100,
      sha256: validSha
    }),
    null
  );
});
