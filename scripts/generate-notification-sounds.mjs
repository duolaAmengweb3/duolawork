#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sampleRate = 44100;

function writeWav(filePath, samples) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function normalizePeak(samples, targetPeak) {
  let maxAbs = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs > 0) {
    const scale = targetPeak / maxAbs;
    for (let i = 0; i < samples.length; i++) samples[i] *= scale;
  }
  return samples;
}

function attackGain(t, attackSec) {
  if (t <= 0) return 0;
  if (t >= attackSec) return 1;
  return 0.5 * (1 - Math.cos((Math.PI * t) / attackSec));
}

function endTaper(i, totalSamples, taperSamples = Math.round(sampleRate * 0.015)) {
  const rem = totalSamples - 1 - i;
  if (rem >= taperSamples) return 1;
  return 0.5 * (1 - Math.cos((Math.PI * Math.max(0, rem)) / taperSamples));
}

function renderWarmNote(buf, startSec, freq, amp, decayRate, attackSec = 0.01) {
  const startIdx = Math.round(startSec * sampleRate);
  for (let i = startIdx; i < buf.length; i++) {
    const t = (i - startIdx) / sampleRate;
    const env = amp * attackGain(t, attackSec) * Math.exp(-t * decayRate) * endTaper(i, buf.length);
    const wave =
      Math.sin(2 * Math.PI * freq * t) +
      0.14 * Math.sin(2 * Math.PI * (freq * 2) * t) +
      0.03 * Math.sin(2 * Math.PI * (freq * 3) * t);
    buf[i] += env * wave;
  }
}

function renderDroplet(buf, startSec, f0, f1, glideRate, decayRate, amp, attackSec = 0.006) {
  const startIdx = Math.round(startSec * sampleRate);
  const deltaF = f1 - f0;
  for (let i = startIdx; i < buf.length; i++) {
    const t = (i - startIdx) / sampleRate;
    const env = amp * attackGain(t, attackSec) * Math.exp(-t * decayRate) * endTaper(i, buf.length);
    const phase = 2 * Math.PI * (f0 * t + deltaF * (t - (1 - Math.exp(-glideRate * t)) / glideRate));
    buf[i] += env * Math.sin(phase);
  }
}

function synthSoftCompletion() {
  const buf = new Float64Array(Math.round(sampleRate * 0.34));
  renderWarmNote(buf, 0, 783.99, 0.85, 14, 0.01);
  renderWarmNote(buf, 0.085, 987.77, 1.0, 14, 0.01);
  return normalizePeak(buf, 0.55);
}

function synthSoftApproval() {
  const buf = new Float64Array(Math.round(sampleRate * 0.38));
  renderWarmNote(buf, 0, 783.99, 0.85, 13.5, 0.01);
  renderWarmNote(buf, 0.095, 1174.66, 1.0, 13, 0.01);
  return normalizePeak(buf, 0.62);
}

function synthDropCompletion() {
  const buf = new Float64Array(Math.round(sampleRate * 0.18));
  renderDroplet(buf, 0, 580, 960, 28, 26, 1.0, 0.006);
  return normalizePeak(buf, 0.52);
}

function synthDropApproval() {
  const buf = new Float64Array(Math.round(sampleRate * 0.28));
  renderDroplet(buf, 0, 580, 960, 28, 26, 0.42 / 0.58, 0.006);
  renderDroplet(buf, 0.11, 640, 1060, 28, 24, 1.0, 0.006);
  return normalizePeak(buf, 0.58);
}

function synthBreezeCompletion() {
  const buf = new Float64Array(Math.round(sampleRate * 0.45));
  renderWarmNote(buf, 0, 880.0, 1.0, 8.5, 0.014);
  renderWarmNote(buf, 0, 1318.51, 0.35, 9.2, 0.014);
  renderWarmNote(buf, 0, 1760.0, 0.08, 10.5, 0.014);
  return normalizePeak(buf, 0.50);
}

function synthBreezeApproval() {
  const buf = new Float64Array(Math.round(sampleRate * 0.48));
  renderWarmNote(buf, 0, 880.0, 0.82, 9.5, 0.014);
  renderWarmNote(buf, 0.105, 1108.73, 0.9, 8.5, 0.014);
  renderWarmNote(buf, 0.105, 1318.51, 0.55, 8.8, 0.014);
  return normalizePeak(buf, 0.58);
}

const presets = [
  ['dw_soft.wav', synthSoftCompletion],
  ['dw_soft_approval.wav', synthSoftApproval],
  ['dw_drop.wav', synthDropCompletion],
  ['dw_drop_approval.wav', synthDropApproval],
  ['dw_breeze.wav', synthBreezeCompletion],
  ['dw_breeze_approval.wav', synthBreezeApproval]
];

const dirs = [
  path.join(rootDir, 'src', 'web', 'public', 'sounds'),
  path.join(rootDir, 'mobile', 'android', 'app', 'src', 'main', 'res', 'raw')
];

for (const [name, fn] of presets) {
  const samples = fn();
  for (const dir of dirs) {
    writeWav(path.join(dir, name), samples);
  }
}

console.log(`Generated ${presets.length} notification chimes into ${dirs.length} targets.`);
