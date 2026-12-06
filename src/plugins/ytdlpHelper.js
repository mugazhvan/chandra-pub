const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { createSingleSpawnStreamUrl } = require('./streamProxy');
const { assertSafePublicUrl, sanitizeErrorMessage } = require('../utils/security');

const ROOT_DIR = path.join(__dirname, '..', '..');
const IS_WIN = process.platform === 'win32';
const BIN_NAME = IS_WIN ? 'yt-dlp.exe' : 'yt-dlp';
const DISTUBE_BIN_PATH = path.join(ROOT_DIR, 'node_modules', '@distube', 'yt-dlp', 'bin', BIN_NAME);
const TMP_BIN_PATH = path.join(os.tmpdir(), `chandra-${BIN_NAME}`);
const TMP_COOKIES_PATH = path.join(os.tmpdir(), 'chandra-yt-cookies.txt');
const YTDLP_CACHE_DIR = path.join(os.tmpdir(), 'chandra-ytdlp-cache');

let downloadPromise = null;
let cachedCookiePath = undefined;

/**
 * Convert Cookie-Editor JSON cookies to Netscape cookies.txt format for yt-dlp.
 */
function jsonCookiesToNetscape(cookies) {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    if (!c || !c.domain || !c.name || c.value === undefined) continue;
    const domain = String(c.domain);
    const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = c.path || '/';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expiry = Number.isFinite(Number(c.expirationDate))
      ? Math.max(0, Math.floor(Number(c.expirationDate)))
      : 0;
    const name = String(c.name).replace(/[\r\n\t]/g, '');
    const value = String(c.value).replace(/[\r\n\t]/g, '');
    lines.push(`${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expiry}\t${name}\t${value}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Resolve a Netscape cookies.txt path from cookies.txt, cookies.json, or YOUTUBE_COOKIES env.
 */
function resolveCookiesFile() {
  if (cachedCookiePath !== undefined) return cachedCookiePath;

  const txtPath = path.join(ROOT_DIR, 'cookies.txt');
  if (fs.existsSync(txtPath) && fs.statSync(txtPath).size > 0) {
    cachedCookiePath = txtPath;
    return cachedCookiePath;
  }

  let raw = null;
  const jsonPath = path.join(ROOT_DIR, 'cookies.json');
  if (fs.existsSync(jsonPath)) {
    raw = fs.readFileSync(jsonPath, 'utf8');
  } else if (process.env.YOUTUBE_COOKIES) {
    raw = process.env.YOUTUBE_COOKIES;
  }

  if (raw && raw.trim()) {
    try {
      const trimmed = raw.trim();
      const content = trimmed.startsWith('#')
        ? raw
        : jsonCookiesToNetscape(JSON.parse(trimmed));
      fs.writeFileSync(TMP_COOKIES_PATH, content, { encoding: 'utf8', mode: 0o600 });
      cachedCookiePath = TMP_COOKIES_PATH;
      return cachedCookiePath;
    } catch (err) {
      console.warn('⚠️ Failed to load YouTube cookies for yt-dlp:', err.message);
    }
  }

  cachedCookiePath = null;
  return null;
}

/**
 * Load raw JSON cookie objects if available (used for @distube/youtube).
 */
function loadJsonCookies() {
  const jsonPath = path.join(ROOT_DIR, 'cookies.json');
  const raw = fs.existsSync(jsonPath)
    ? fs.readFileSync(jsonPath, 'utf8')
    : process.env.YOUTUBE_COOKIES;
  if (!raw || !raw.trim().startsWith('[')) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function downloadYtDlp(targetPath) {
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${BIN_NAME}`;
  const res = await fetch(url, { headers: { 'user-agent': 'chandra-music-bot' } });
  if (!res.ok) {
    throw new Error(`Failed to download yt-dlp (${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const partialPath = `${targetPath}.tmp`;
  await fsp.writeFile(partialPath, buf, { mode: 0o755 });
  await fsp.rename(partialPath, targetPath);
  if (!IS_WIN) {
    await fsp.chmod(targetPath, 0o755);
  }
  return targetPath;
}

/**
 * Ensure a working yt-dlp executable is available and return its path.
 */
async function ensureYtDlp() {
  if (fs.existsSync(DISTUBE_BIN_PATH) && fs.statSync(DISTUBE_BIN_PATH).size > 100000) {
    return DISTUBE_BIN_PATH;
  }
  if (fs.existsSync(TMP_BIN_PATH) && fs.statSync(TMP_BIN_PATH).size > 100000) {
    return TMP_BIN_PATH;
  }

  if (!downloadPromise) {
    downloadPromise = (async () => {
      try {
        return await downloadYtDlp(DISTUBE_BIN_PATH);
      } catch {
        return await downloadYtDlp(TMP_BIN_PATH);
      }
    })().finally(() => {
      downloadPromise = null;
    });
  }
  return downloadPromise;
}

function execYtDlp(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = sanitizeErrorMessage(stderr || err.message || 'yt-dlp failed');
        return reject(new Error(msg));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('yt-dlp returned invalid JSON'));
      }
    });
  });
}

async function runYtDlpJson(url, extraArgs = [], { skipCookies = false } = {}) {
  const safeUrl = assertSafePublicUrl(url);
  const bin = await ensureYtDlp();
  const cookiesFile = skipCookies ? null : resolveCookiesFile();
  const proxyUrl = process.env.YTDLP_PROXY?.trim();
  const args = [
    '--dump-single-json',
    '--no-warnings',
    '--no-write-subs',
    '--no-write-auto-subs',
    '--skip-download',
    '--force-ipv4',
    '--cache-dir',
    YTDLP_CACHE_DIR,
    '--js-runtimes',
    'node',
    ...(proxyUrl ? ['--proxy', proxyUrl] : []),
    ...(cookiesFile ? ['--cookies', cookiesFile] : []),
    ...extraArgs,
    '--',
    safeUrl,
  ];
  return execYtDlp(bin, args);
}

async function runYtDlpWithFallback(url, extraArgs = []) {
  const cookiesFile = resolveCookiesFile();
  try {
    return await runYtDlpJson(url, extraArgs);
  } catch (err) {
    const msg = err.message || '';
    if (/confirm you.?re not a bot|sign in/i.test(msg)) {
      console.warn('[yt-dlp] Primary attempt blocked by YouTube bot-check:', msg.split('\n').pop());
      try {
        return await runYtDlpJson(
          url,
          [...extraArgs, '--extractor-args', 'youtube:player_client=android_vr'],
          { skipCookies: Boolean(cookiesFile) }
        );
      } catch (vrErr) {
        console.warn('[yt-dlp] android_vr fallback failed:', (vrErr.message || '').split('\n').pop());
        throw err;
      }
    }
    throw err;
  }
}

async function getYtDlpStreamUrl(url, { skipCookies = false } = {}) {
  const safeUrl = assertSafePublicUrl(url);
  const bin = await ensureYtDlp();
  const cookiesFile = skipCookies ? null : resolveCookiesFile();

  return createSingleSpawnStreamUrl({
    sourceUrl: safeUrl,
    ytdlpBin: bin,
    cookiesFile,
    cacheDir: YTDLP_CACHE_DIR,
  });
}

module.exports = {
  resolveCookiesFile,
  loadJsonCookies,
  ensureYtDlp,
  runYtDlpJson,
  runYtDlpWithFallback,
  getYtDlpStreamUrl,
};
