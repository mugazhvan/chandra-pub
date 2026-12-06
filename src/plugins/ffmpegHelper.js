const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const ffmpegStatic = require('ffmpeg-static');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffmpegPkg = require('ffmpeg-static/package.json');

const IS_WIN = process.platform === 'win32';
const TMP_FFMPEG_PATH = path.join(os.tmpdir(), IS_WIN ? 'chandra-ffmpeg.exe' : 'chandra-ffmpeg');

function ensureExecutable(binPath) {
  if (!binPath || !fs.existsSync(binPath)) return null;
  if (IS_WIN) return binPath;
  try {
    fs.accessSync(binPath, fs.constants.X_OK);
    return binPath;
  } catch {
    try {
      fs.chmodSync(binPath, 0o755);
      fs.accessSync(binPath, fs.constants.X_OK);
      return binPath;
    } catch {
      return null;
    }
  }
}

async function downloadFfmpegStatic(targetPath) {
  const release = ffmpegPkg['ffmpeg-static']?.['binary-release-tag'] || 'b6.1.1';
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${release}/ffmpeg-${os.platform()}-${os.arch()}.gz`;
  console.log(`⬇️ Downloading FFmpeg ${release} (${os.platform()}-${os.arch()})...`);

  const res = await fetch(url, { headers: { 'user-agent': 'chandra-music-bot' } });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const gzBuffer = Buffer.from(await res.arrayBuffer());
  const rawBuffer = zlib.gunzipSync(gzBuffer);

  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const partialPath = `${targetPath}.tmp`;
  await fsp.writeFile(partialPath, rawBuffer, { mode: 0o755 });
  await fsp.rename(partialPath, targetPath);
  if (!IS_WIN) {
    await fsp.chmod(targetPath, 0o755);
  }
  console.log(`✅ FFmpeg ${release} ready at ${targetPath}`);
  return targetPath;
}

/**
 * Resolve a modern executable FFmpeg path, downloading ffmpeg-static if npm
 * postinstall scripts were blocked in the hosting container.
 */
async function ensureFfmpeg() {
  const existingStatic = ensureExecutable(ffmpegStatic);
  if (existingStatic) return existingStatic;

  const existingTmp = ensureExecutable(TMP_FFMPEG_PATH);
  if (existingTmp) return existingTmp;

  try {
    return await downloadFfmpegStatic(ffmpegStatic || TMP_FFMPEG_PATH);
  } catch (err) {
    if (ffmpegStatic && TMP_FFMPEG_PATH !== ffmpegStatic) {
      try {
        return await downloadFfmpegStatic(TMP_FFMPEG_PATH);
      } catch (tmpErr) {
        console.warn('⚠️ FFmpeg download fallback failed:', tmpErr.message);
      }
    } else {
      console.warn('⚠️ FFmpeg download failed:', err.message);
    }
  }

  const installerBin = ensureExecutable(ffmpegInstaller?.path);
  if (installerBin) return installerBin;

  return 'ffmpeg';
}

module.exports = { ensureFfmpeg };
