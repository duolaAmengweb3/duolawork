import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mobileDir = path.join(rootDir, 'mobile');
const androidDir = path.join(mobileDir, 'android');

function parseArgs(argv) {
  let notes = '常规功能更新与体验优化';
  let minVersionCode = 1;
  let skipTests = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--notes' && argv[i + 1] !== undefined) {
      notes = argv[++i];
    } else if (arg === '--min-version-code' && argv[i + 1] !== undefined) {
      minVersionCode = Number(argv[++i]);
      if (!Number.isSafeInteger(minVersionCode) || minVersionCode < 0) {
        throw new Error(`Invalid --min-version-code: ${argv[i]}`);
      }
    } else if (arg === '--skip-tests') {
      skipTests = true;
    }
  }
  return { notes: notes.trim().slice(0, 2000), minVersionCode, skipTests };
}

function resolveJavaHome() {
  if (process.env.JAVA_HOME && fs.existsSync(process.env.JAVA_HOME)) {
    return process.env.JAVA_HOME;
  }
  for (const candidate of [
    '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home'
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function resolveAndroidSdk() {
  if (process.env.ANDROID_HOME && fs.existsSync(process.env.ANDROID_HOME)) {
    return process.env.ANDROID_HOME;
  }
  if (process.env.ANDROID_SDK_ROOT && fs.existsSync(process.env.ANDROID_SDK_ROOT)) {
    return process.env.ANDROID_SDK_ROOT;
  }
  const macDefault = path.join(os.homedir(), 'Library', 'Android', 'sdk');
  if (fs.existsSync(macDefault)) return macDefault;
  const linuxDefault = path.join(os.homedir(), 'Android', 'Sdk');
  if (fs.existsSync(linuxDefault)) return linuxDefault;
  throw new Error('ANDROID_HOME is not configured and no Android SDK was found');
}

function resolveBuildTools(androidHome) {
  const btDir = path.join(androidHome, 'build-tools');
  if (!fs.existsSync(btDir)) {
    throw new Error(`Missing build-tools under ${androidHome}`);
  }
  const preferred = path.join(btDir, '35.0.0');
  if (fs.existsSync(preferred)) return preferred;
  const versions = fs.readdirSync(btDir).filter(v => !v.startsWith('.')).sort();
  if (!versions.length) {
    throw new Error(`No Android build-tools installed in ${btDir}`);
  }
  return path.join(btDir, versions[versions.length - 1]);
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

const args = parseArgs(process.argv.slice(2));
const mobilePkg = JSON.parse(fs.readFileSync(path.join(mobileDir, 'package.json'), 'utf8'));
const gradleText = fs.readFileSync(path.join(androidDir, 'app', 'build.gradle'), 'utf8');
const versionCodeMatch = gradleText.match(/^\s*versionCode\s+(\d+)/m);
const versionNameMatch = gradleText.match(/^\s*versionName\s+"([^"]+)"/m);
const versionCode = versionCodeMatch ? Number(versionCodeMatch[1]) : 0;
const versionName = versionNameMatch ? versionNameMatch[1] : '';
if (!versionCode || !versionName) {
  throw new Error('Failed to read versionCode/versionName from mobile/android/app/build.gradle');
}
if (versionName !== mobilePkg.version) {
  throw new Error(`Version mismatch: package.json=${mobilePkg.version} vs build.gradle=${versionName}`);
}

const androidHome = resolveAndroidSdk();
const buildToolsDir = resolveBuildTools(androidHome);
const javaHome = resolveJavaHome();
const env = {
  ...process.env,
  ANDROID_HOME: androidHome,
  ...(javaHome ? { JAVA_HOME: javaHome, PATH: `${path.join(javaHome, 'bin')}:${process.env.PATH || ''}` } : {})
};

const keystorePath = process.env.DUOLAWORK_ANDROID_KS || path.join(os.homedir(), '.config', 'duolawork-mobile', 'android-release.p12');
const keystorePassFile =
  process.env.DUOLAWORK_ANDROID_KS_PASS_FILE || path.join(os.homedir(), '.config', 'duolawork-mobile', 'android-release.pass');
if (!fs.existsSync(keystorePath) || !fs.existsSync(keystorePassFile)) {
  throw new Error('Release keystore or password file is missing under ~/.config/duolawork-mobile/');
}

console.log(`[release-android] building DuolaWork v${versionName} (versionCode=${versionCode})...`);
execFileSync('npm', ['--prefix', 'mobile', 'run', 'typecheck'], { cwd: rootDir, env, stdio: 'inherit' });
execFileSync('npm', ['--prefix', 'mobile', 'run', 'sync'], { cwd: rootDir, env, stdio: 'inherit' });

const gradleTasks = args.skipTests ? [':app:assembleRelease', '--console=plain'] : ['testDebugUnitTest', ':app:assembleRelease', '--console=plain'];
execFileSync(path.join(androidDir, 'gradlew'), gradleTasks, { cwd: androidDir, env, stdio: 'inherit' });

const unsignedApk = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release-unsigned.apk');
if (!fs.existsSync(unsignedApk)) {
  throw new Error(`Missing unsigned release APK at ${unsignedApk}`);
}

const releaseRoot = path.join(rootDir, 'release');
const feedDir = path.join(releaseRoot, 'mobile-releases', 'android');
fs.mkdirSync(feedDir, { recursive: true });

const tempAligned = path.join(os.tmpdir(), `duolawork-aligned-${Date.now()}.apk`);
const outApk = path.join(releaseRoot, 'DuolaWork-android.apk');
const feedFileName = `DuolaWork-android-${versionName}.apk`;
const feedApkTmp = path.join(feedDir, `.tmp-${feedFileName}`);
const feedApk = path.join(feedDir, feedFileName);

try {
  execFileSync(path.join(buildToolsDir, 'zipalign'), ['-p', '-f', '4', unsignedApk, tempAligned], { env, stdio: 'inherit' });
  fs.rmSync(`${outApk}.idsig`, { force: true });
  execFileSync(
    path.join(buildToolsDir, 'apksigner'),
    ['sign', '--ks', keystorePath, '--ks-type', 'PKCS12', '--ks-pass', `file:${keystorePassFile}`, '--out', outApk, tempAligned],
    { env, stdio: 'inherit' }
  );
  fs.copyFileSync(outApk, feedApkTmp);
  fs.renameSync(feedApkTmp, feedApk);
} finally {
  fs.rmSync(tempAligned, { force: true });
  fs.rmSync(feedApkTmp, { force: true });
}

const verifyOut = execFileSync(path.join(buildToolsDir, 'apksigner'), ['verify', '--print-certs', outApk], {
  env,
  encoding: 'utf8'
});
const signerMatch = verifyOut.match(/Signer #1 certificate SHA-256 digest:\s*([a-fA-F0-9]{64})/);
if (!signerMatch) {
  throw new Error('Failed to parse signer certificate SHA-256 digest');
}
const signerSha256 = signerMatch[1].toLowerCase();
const sha256 = sha256File(feedApk);
const sizeBytes = fs.statSync(feedApk).size;

const manifest = {
  platform: 'android',
  applicationId: 'com.duolawork.mobile',
  versionCode,
  versionName,
  minVersionCode: args.minVersionCode,
  fileName: feedFileName,
  sizeBytes,
  sha256,
  signerSha256,
  publishedAt: new Date().toISOString(),
  notes: args.notes
};

const manifestTmp = path.join(feedDir, '.tmp-latest.json');
const manifestPath = path.join(feedDir, 'latest.json');
fs.writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2) + '\n');
fs.renameSync(manifestTmp, manifestPath);

console.log('[release-android] ready:', JSON.stringify({ ...manifest, apkPath: outApk, manifestPath }, null, 2));
