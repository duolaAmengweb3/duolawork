import type http from 'node:http';
import type { RawData } from 'ws';

export const PROTOCOL_VERSION = 1;
export const HEADER_BYTES = 9;
export const MAX_CHUNK_BYTES = 64 * 1024;

export const FRAME_TYPE = {
  HTTP_REQ_HEAD: 1,
  HTTP_REQ_DATA: 2,
  HTTP_REQ_END: 3,
  HTTP_RES_HEAD: 4,
  HTTP_RES_DATA: 5,
  HTTP_RES_END: 6,
  STREAM_RESET: 7,
  WS_OPEN: 8,
  WS_OPEN_OK: 9,
  WS_DATA_TEXT: 10,
  WS_DATA_BIN: 11,
  WS_CLOSE: 12,
  PING: 13,
  PONG: 14
} as const;

export type FrameType = (typeof FRAME_TYPE)[keyof typeof FRAME_TYPE];

export interface DecodedFrame {
  type: number;
  streamId: number;
  flags: number;
  payload: Buffer;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade'
]);

export function encodeFrame(
  type: number,
  streamId: number,
  payload?: Buffer | Uint8Array | string,
  flags = 0
): Buffer {
  const body =
    payload === undefined
      ? Buffer.alloc(0)
      : typeof payload === 'string'
        ? Buffer.from(payload, 'utf8')
        : Buffer.isBuffer(payload)
          ? payload
          : Buffer.from(payload);
  const out = Buffer.allocUnsafe(HEADER_BYTES + body.length);
  out[0] = PROTOCOL_VERSION;
  out[1] = type & 0xff;
  out.writeUInt32BE(streamId >>> 0, 2);
  out[6] = flags & 0xff;
  out.writeUInt16BE(0, 7);
  if (body.length > 0) {
    body.copy(out, HEADER_BYTES);
  }
  return out;
}

export function rawDataToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

export function decodeFrame(raw: RawData): DecodedFrame | null {
  const buf = rawDataToBuffer(raw);
  if (buf.length < HEADER_BYTES) return null;
  if (buf[0] !== PROTOCOL_VERSION) return null;
  return {
    type: buf[1],
    streamId: buf.readUInt32BE(2),
    flags: buf[6],
    payload: buf.subarray(HEADER_BYTES)
  };
}

export function sanitizeHttpHeaders(
  headers: http.IncomingHttpHeaders | Record<string, string | string[] | number | undefined>
): Record<string, string | string[]> {
  const extraConnectionHeaders = new Set<string>();
  const connRaw = headers.connection;
  const connList = Array.isArray(connRaw) ? connRaw.join(',') : String(connRaw || '');
  if (connList) {
    for (const item of connList.split(',')) {
      const clean = item.trim().toLowerCase();
      if (clean) extraConnectionHeaders.add(clean);
    }
  }

  const sanitized: Record<string, string | string[]> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || extraConnectionHeaders.has(key)) continue;
    if (Array.isArray(rawVal)) {
      sanitized[key] = rawVal.map(v => String(v));
    } else {
      sanitized[key] = String(rawVal);
    }
  }
  return sanitized;
}

export function normalizeWsCloseCode(code?: number): number | undefined {
  if (typeof code !== 'number' || !Number.isInteger(code)) return undefined;
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  return undefined;
}
