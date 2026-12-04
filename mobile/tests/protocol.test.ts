import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeWorkbenchAddress } from '../src/connection.js';
import { SseParser, makeEventSource } from '../src/sse.js';

test('Only HTTPS and private-network HTTP workstation origins are accepted', () => {
  assert.equal(normalizeWorkbenchAddress(' https://work.example.com/// '), 'https://work.example.com');
  assert.equal(normalizeWorkbenchAddress('http://192.168.1.100:8780/'), 'http://192.168.1.100:8780');
  assert.equal(normalizeWorkbenchAddress('http://[fd00::7]:8780/'), 'http://[fd00::7]:8780');
  assert.equal(normalizeWorkbenchAddress('http://localhost:8780/'), 'http://localhost:8780');
  for (const address of ['http://example.com', 'https://user:name@example.com/', 'ftp://example.com',
    'http://192.168.1.100.example.com', 'http://[::ffff:cb00:7101]', 'https://example.com/path',
    'https://example.com/?token=sample', 'file:///tmp/file', 'https://work.example.com/#/login']) {
    assert.throws(() => normalizeWorkbenchAddress(address), Error, address);
  }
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
  let disconnected = false;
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
    }, () => { disconnected = true; });
    const es = new events.EventSource('/api/v2/events');
    es.onmessage = event => {
      if (event.data !== 'first') reject(new Error('Unexpected public message: ' + event.data));
    };
  });
  assert.equal(visits, 2);
  assert.equal(disconnected, false);
});
