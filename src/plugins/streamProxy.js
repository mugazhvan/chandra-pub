const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { assertSafePublicUrl, sanitizeErrorMessage } = require('../utils/security');

const STREAM_TTL_MS = 10 * 60 * 1000;
const FIRST_CHUNK_TIMEOUT_MS = 25_000;
const MAX_CACHE_BYTES = 25 * 1024 * 1024; // 25 MB max per cached track
const MAX_CACHED_STREAMS = 2; // Keep at most 2 tracks (~50 MB max RAM)
const streams = new Map();

let server = null;
let serverPort = null;
let startingPromise = null;

function destroyEntry(entry) {
  if (entry.child && !entry.child.killed) {
    entry.child.kill('SIGKILL');
  }
  entry.child = null;
  entry.chunks = [];
  entry.emitter?.removeAllListeners();
}

function pruneExpired() {
  const now = Date.now();
  for (const [id, entry] of streams) {
    if (entry.expiresAt <= now) {
      destroyEntry(entry);
      streams.delete(id);
    }
  }
  while (streams.size >= MAX_CACHED_STREAMS) {
    const oldestKey = streams.keys().next().value;
    if (!oldestKey) break;
    const oldest = streams.get(oldestKey);
    if (oldest) destroyEntry(oldest);
    streams.delete(oldestKey);
  }
}

function buildYtDlpStreamArgs({ sourceUrl, cookiesFile, cacheDir, extraArgs = [] }) {
  const safeUrl = assertSafePublicUrl(sourceUrl);
  const proxyUrl = process.env.YTDLP_PROXY?.trim();
  return [
    '--quiet',
    '--no-warnings',
    '--no-progress',
    '--no-playlist',
    '--no-write-subs',
    '--no-write-auto-subs',
    '--force-ipv4',
    '--cache-dir',
    cacheDir,
    '--js-runtimes',
    'node',
    '--socket-timeout',
    '10',
    '--buffer-size',
    '8K',
    '--concurrent-fragments',
    '1',
    ...(proxyUrl ? ['--proxy', proxyUrl] : []),
    ...(cookiesFile ? ['--cookies', cookiesFile] : []),
    ...extraArgs,
    '-f',
    'ba[acodec=opus]/ba/ba*',
    '-o',
    '-',
    '--',
    safeUrl,
  ];
}

/**
 * Spawn yt-dlp -o - once, resolve when first audio bytes arrive, and cache chunks
 * in RAM so filter changes / seeks / replays never re-spawn yt-dlp.
 */
function spawnCachedYtDlp(ytdlpBin, opts) {
  return new Promise((resolve, reject) => {
    const args = buildYtDlpStreamArgs(opts);
    const child = spawn(ytdlpBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const emitter = new EventEmitter();
    emitter.setMaxListeners(20);

    const entry = {
      ...opts,
      ytdlpBin,
      child,
      emitter,
      chunks: [],
      totalBytes: 0,
      complete: false,
      failed: false,
      overflowed: false,
      expiresAt: Date.now() + STREAM_TTL_MS,
    };

    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (!child.killed) child.kill('SIGKILL');
      reject(new Error('yt-dlp timed out waiting for audio stream'));
    }, FIRST_CHUNK_TIMEOUT_MS);
    timer.unref();

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.stdout.on('data', (chunk) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(entry);
      }

      if (!entry.overflowed) {
        if (entry.totalBytes + chunk.length <= MAX_CACHE_BYTES) {
          entry.chunks.push(chunk);
          entry.totalBytes += chunk.length;
        } else {
          entry.overflowed = true;
          entry.chunks = []; // Free memory for oversized streams
        }
      }
      emitter.emit('chunk', chunk);
    });

    child.on('error', (err) => {
      entry.failed = true;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      } else {
        emitter.emit('end', err);
      }
    });

    child.on('close', (code) => {
      entry.child = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const msg = sanitizeErrorMessage(stderr || `yt-dlp exited with code ${code}`);
        reject(new Error(msg));
        return;
      }
      if (code && code !== 0) {
        entry.failed = true;
      }
      entry.complete = true;
      emitter.emit('end');
    });
  });
}

function pipeFreshYtDlp(entry, res) {
  const args = buildYtDlpStreamArgs({
    sourceUrl: entry.sourceUrl,
    cookiesFile: entry.cookiesFile,
    cacheDir: entry.cacheDir,
    extraArgs: entry.extraArgs,
  });

  const child = spawn(entry.ytdlpBin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderr = '';
  let headersSent = false;

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  child.stdout.once('data', (firstChunk) => {
    headersSent = true;
    res.writeHead(200, { 'Content-Type': 'audio/webm' });
    res.write(firstChunk);
    child.stdout.pipe(res);
  });

  child.on('error', (err) => {
    console.error('[StreamProxy] yt-dlp spawn error:', err.message);
    if (!headersSent && !res.headersSent) {
      res.writeHead(502);
      res.end('yt-dlp spawn failed');
    } else {
      res.destroy();
    }
  });

  child.on('close', (code) => {
    if (!headersSent && !res.headersSent) {
      console.error('[StreamProxy] yt-dlp failed on reconnect/seek:', stderr.trim());
      res.writeHead(502);
      res.end('yt-dlp stream failed');
    } else if (code && code !== 0 && !res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableFinished && !child.killed) {
      child.kill('SIGKILL');
    }
  });
}

function serveFromCache(entry, req, res) {
  // If fully downloaded, support HTTP Range requests for instant seeking
  if (entry.complete && !entry.failed && !entry.overflowed) {
    const buf = entry.flatBuffer || (entry.flatBuffer = Buffer.concat(entry.chunks));
    entry.chunks = []; // Keep only flatBuffer to avoid holding duplicate references

    const range = req.headers.range;
    if (range) {
      const match = /bytes=(\d+)-(\d*)/.exec(range);
      if (match) {
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), buf.length - 1) : buf.length - 1;
        if (start < buf.length && start <= end) {
          res.writeHead(206, {
            'Content-Type': 'audio/webm',
            'Content-Range': `bytes ${start}-${end}/${buf.length}`,
            'Content-Length': end - start + 1,
            'Accept-Ranges': 'bytes',
          });
          res.end(buf.subarray(start, end + 1));
          return;
        }
      }
    }

    res.writeHead(200, {
      'Content-Type': 'audio/webm',
      'Content-Length': buf.length,
      'Accept-Ranges': 'bytes',
    });
    res.end(buf);
    return;
  }

  // Still downloading: replay cached chunks so far, then tail live chunks without killing yt-dlp
  res.writeHead(200, { 'Content-Type': 'audio/webm' });

  for (const chunk of entry.chunks) {
    if (res.destroyed) return;
    res.write(chunk);
  }

  if (entry.complete) {
    res.end();
    return;
  }

  const onChunk = (chunk) => {
    if (!res.destroyed && !res.writableEnded) {
      res.write(chunk);
    }
  };
  const onEnd = () => {
    cleanup();
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  };
  const cleanup = () => {
    entry.emitter.off('chunk', onChunk);
    entry.emitter.off('end', onEnd);
  };

  entry.emitter.on('chunk', onChunk);
  entry.emitter.on('end', onEnd);
  res.on('close', cleanup);
}

function handleStreamRequest(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    res.end('Method not allowed');
    return;
  }

  const id = (req.url || '').split('/').pop()?.split('?')[0];
  if (!id || !/^[a-f0-9]{48}$/.test(id)) {
    res.writeHead(404);
    res.end('Stream not found');
    return;
  }
  const entry = streams.get(id);
  if (!entry) {
    res.writeHead(404);
    res.end('Stream not found');
    return;
  }

  entry.expiresAt = Date.now() + STREAM_TTL_MS;

  if (!entry.overflowed && !entry.failed) {
    serveFromCache(entry, req, res);
    return;
  }

  // Fallback for >25 MB streams (e.g. long mixes)
  pipeFreshYtDlp(entry, res);
}

async function ensureProxyServer() {
  if (serverPort) return serverPort;
  if (startingPromise) return startingPromise;

  startingPromise = new Promise((resolve, reject) => {
    server = http.createServer(handleStreamRequest);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      server.unref();
      resolve(serverPort);
    });
  }).finally(() => {
    startingPromise = null;
  });

  return startingPromise;
}

/**
 * Start yt-dlp audio streaming once, verify first bytes arrive, and expose it
 * over a local 127.0.0.1 HTTP URL for FFmpeg with in-memory caching.
 */
async function createSingleSpawnStreamUrl({
  sourceUrl,
  ytdlpBin,
  cookiesFile,
  cacheDir,
  extraArgs = [],
}) {
  pruneExpired();
  const [port, entry] = await Promise.all([
    ensureProxyServer(),
    spawnCachedYtDlp(ytdlpBin, { sourceUrl, cookiesFile, cacheDir, extraArgs }),
  ]);

  const id = crypto.randomBytes(24).toString('hex');
  streams.set(id, entry);
  return `http://127.0.0.1:${port}/stream/${id}`;
}

module.exports = { createSingleSpawnStreamUrl };
