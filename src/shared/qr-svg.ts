// Pure TypeScript ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1-12).

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

// [version, dataCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, remainderBits]
type VersionSpec = readonly [number, number, number, number, number, number, number, number];

const LEVEL_M_SPECS: readonly VersionSpec[] = [
  [1, 16, 10, 1, 16, 0, 0, 0],
  [2, 28, 16, 1, 28, 0, 0, 7],
  [3, 44, 26, 1, 44, 0, 0, 7],
  [4, 64, 18, 2, 32, 0, 0, 7],
  [5, 86, 24, 2, 43, 0, 0, 7],
  [6, 108, 16, 4, 27, 0, 0, 7],
  [7, 124, 18, 4, 31, 0, 0, 0],
  [8, 154, 22, 2, 38, 2, 39, 0],
  [9, 182, 22, 3, 36, 2, 37, 0],
  [10, 216, 26, 4, 43, 1, 44, 0],
  [11, 254, 30, 1, 50, 4, 51, 0],
  [12, 290, 22, 6, 36, 2, 37, 0]
];

const ALIGNMENT_CENTERS: Record<number, readonly number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58]
};

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

function selectSpec(byteLength: number): VersionSpec {
  for (const spec of LEVEL_M_SPECS) {
    const countBits = spec[0] >= 10 ? 16 : 8;
    const capacityBytes = Math.floor((spec[1] * 8 - 4 - countBits) / 8);
    if (byteLength <= capacityBytes) return spec;
  }
  throw new Error('二维码内容过长，超出支持长度');
}

function buildDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const [version, dataCodewords] = spec;
  const totalBits = dataCodewords * 8;
  const countBits = version >= 10 ? 16 : 8;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, countBits);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  const terminator = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(dataCodewords);
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
    out[i >> 3] = b;
  }
  let pos = bits.length >> 3;
  for (let pad = 0; pos < dataCodewords; pad++, pos++) {
    out[pos] = pad % 2 === 0 ? 0xec : 0x11;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): number[] {
  const [, , ecLen, g1Count, g1Size, g2Count, g2Size, remainderBits] = spec;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < g1Count; i++) {
    const blk = data.subarray(offset, offset + g1Size);
    offset += g1Size;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecLen));
  }
  for (let i = 0; i < g2Count; i++) {
    const blk = data.subarray(offset, offset + g2Size);
    offset += g2Size;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, ecLen));
  }

  const allBytes: number[] = [];
  const maxData = Math.max(g1Size, g2Size);
  for (let i = 0; i < maxData; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) allBytes.push(blk[i]);
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of ecBlocks) allBytes.push(ec[i]);
  }

  const outBits: number[] = [];
  for (const b of allBytes) {
    for (let k = 7; k >= 0; k--) outBits.push((b >>> k) & 1);
  }
  for (let r = 0; r < remainderBits; r++) outBits.push(0);
  return outBits;
}

function bchRemainder(value: number, poly: number, polyDeg: number): number {
  let v = value;
  const topBit = 1 << polyDeg;
  for (let shift = 14; shift >= 0; shift--) {
    if (v & (topBit << shift)) v ^= poly << shift;
  }
  return v;
}

function formatBitsM(mask: number): number {
  const data = (0b00 << 3) | (mask & 7); // EC level M = 00
  const raw = (data << 10) | bchRemainder(data << 10, 0x537, 10);
  return raw ^ 0x5412;
}

function versionBits(version: number): number {
  return (version << 12) | bchRemainder(version << 12, 0x1f25, 12);
}

const MASKS: readonly ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
];

function penaltyScore(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  let darkCount = 0;

  // N1: 5+ consecutive same-color modules in row or column
  for (let r = 0; r < n; r++) {
    let runRow = 1;
    let runCol = 1;
    for (let c = 0; c < n; c++) {
      if (m[r][c]) darkCount++;
      if (c > 0) {
        if (m[r][c] === m[r][c - 1]) runRow++;
        else {
          if (runRow >= 5) score += runRow - 2;
          runRow = 1;
        }
        if (m[c][r] === m[c - 1][r]) runCol++;
        else {
          if (runCol >= 5) score += runCol - 2;
          runCol = 1;
        }
      }
    }
    if (runRow >= 5) score += runRow - 2;
    if (runCol >= 5) score += runCol - 2;
  }

  // N2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }

  // N3: 1:1:3:1:1 pattern with 4 light modules on either side
  const hasFinderLike = (line: boolean[]) => {
    let hits = 0;
    for (let i = 0; i <= n - 11; i++) {
      const a =
        !line[i] &&
        !line[i + 1] &&
        !line[i + 2] &&
        !line[i + 3] &&
        line[i + 4] &&
        !line[i + 5] &&
        line[i + 6] &&
        line[i + 7] &&
        line[i + 8] &&
        !line[i + 9] &&
        line[i + 10];
      const b =
        line[i] &&
        !line[i + 1] &&
        line[i + 2] &&
        line[i + 3] &&
        line[i + 4] &&
        !line[i + 5] &&
        line[i + 6] &&
        !line[i + 7] &&
        !line[i + 8] &&
        !line[i + 9] &&
        !line[i + 10];
      if (a || b) hits++;
    }
    return hits * 40;
  };
  for (let i = 0; i < n; i++) {
    score += hasFinderLike(m[i]);
    const colLine: boolean[] = [];
    for (let r = 0; r < n; r++) colLine.push(m[r][i]);
    score += hasFinderLike(colLine);
  }

  // N4: dark ratio deviation from 50%
  const ratio = (darkCount * 100) / (n * n);
  const k = Math.min(Math.floor(Math.abs(ratio - 50) / 5), Math.floor(Math.abs(50 - ratio) / 5));
  score += k * 10;
  return score;
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectSpec(bytes.length);
  const version = spec[0];
  const size = version * 4 + 17;
  const dataCodewords = buildDataCodewords(bytes, spec);
  const bits = interleaveCodewords(dataCodewords, spec);

  const fnMask: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const baseModules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFn = (r: number, c: number, dark: boolean) => {
    fnMask[r][c] = true;
    baseModules[r][c] = dark;
  };

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    if (!fnMask[6][i]) setFn(6, i, dark);
    if (!fnMask[i][6]) setFn(i, 6, dark);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] ?? [];
  for (const cr of centers) {
    for (const cc of centers) {
      if (
        (cr <= 8 && cc <= 8) ||
        (cr <= 8 && cc >= size - 9) ||
        (cr >= size - 9 && cc <= 8)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i++) {
    if (!fnMask[8][i]) setFn(8, i, false);
    if (!fnMask[i][8]) setFn(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!fnMask[8][size - 1 - i]) setFn(8, size - 1 - i, false);
    if (i < 7 && !fnMask[size - 1 - i][8]) setFn(size - 1 - i, 8, false);
  }
  setFn(size - 8, 8, true);

  // Version info blocks (v >= 7)
  if (version >= 7) {
    const vbits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Place data bits in zigzag columns
  let bitIdx = 0;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let d = 0; d < 2; d++) {
        const c = rightCol - d;
        if (!fnMask[r][c]) {
          baseModules[r][c] = bitIdx < bits.length ? bits[bitIdx] === 1 : false;
          bitIdx++;
        }
      }
    }
    upward = !upward;
  }

  // Evaluate 8 mask candidates and keep lowest penalty score
  let bestScore = Infinity;
  let bestMatrix: boolean[][] = baseModules;

  for (let maskId = 0; maskId < MASKS.length; maskId++) {
    const maskFn = MASKS[maskId];
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (fnMask[r][c] ? val : val !== maskFn(r, c)))
    );

    const fmt = formatBitsM(maskId);
    for (let i = 0; i <= 5; i++) candidate[i][8] = ((fmt >>> i) & 1) === 1;
    candidate[7][8] = ((fmt >>> 6) & 1) === 1;
    candidate[8][8] = ((fmt >>> 7) & 1) === 1;
    candidate[8][7] = ((fmt >>> 8) & 1) === 1;
    for (let i = 9; i <= 14; i++) candidate[8][14 - i] = ((fmt >>> i) & 1) === 1;

    for (let i = 0; i <= 7; i++) candidate[8][size - 1 - i] = ((fmt >>> i) & 1) === 1;
    for (let i = 8; i <= 14; i++) candidate[size - 15 + i][8] = ((fmt >>> i) & 1) === 1;

    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMatrix = candidate;
    }
  }

  return { version, size, modules: bestMatrix };
}

export function buildQrPathData(text: string, quietZone = 4): { fullSize: number; pathData: string } {
  const { size, modules } = encodeQrMatrix(text);
  const fullSize = size + quietZone * 2;
  const segments: string[] = [];

  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!modules[r][c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && modules[r][c]) c++;
      const width = c - start;
      segments.push(`M${start + quietZone},${r + quietZone}h${width}v1h-${width}z`);
    }
  }

  return { fullSize, pathData: segments.join('') };
}

export function renderQrSvg(
  text: string,
  options: { quietZone?: number; darkColor?: string; lightColor?: string } = {}
): string {
  const quietZone = options.quietZone ?? 4;
  const darkColor = options.darkColor ?? '#111827';
  const lightColor = options.lightColor ?? '#ffffff';
  const { fullSize, pathData } = buildQrPathData(text, quietZone);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fullSize} ${fullSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code"><rect width="${fullSize}" height="${fullSize}" fill="${lightColor}"/><path d="${pathData}" fill="${darkColor}"/></svg>`;
}
