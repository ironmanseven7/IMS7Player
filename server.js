/**
 * Xtream Web Player - local proxy + static host.
 *
 * Zero dependencies. Node 18+.
 *
 * Why a proxy at all: Xtream Codes panels don't send Access-Control-Allow-Origin,
 * so player_api.php calls and .m3u8 fetches are blocked by the browser. This
 * server relays them from the same origin as the page, rewrites HLS manifests so
 * segment URIs keep flowing through the relay, and forwards Range headers so VOD
 * seeking works.
 *
 * Binds to 127.0.0.1 only. Do not expose it: /stream will relay any http(s) URL
 * it is handed, which is an open proxy if it is reachable from outside.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { URL } = require('url');

// Bump together with CLIENT_VERSION in public/app.js whenever routes change.
// The page is served fresh from disk on every request, so a long-running process
// can end up older than the page it is serving; the app compares these and says so.
const VERSION = '1.12.0';

const PORT = Number(process.env.PORT) || 8787;
const BIND = process.env.BIND || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_REDIRECTS = 5;
const UA = process.env.XTREAM_UA || 'VLC/3.0.20 LibVLC/3.0.20';
// Panels very often run expired or self-signed certs. Opt in with XTREAM_INSECURE_TLS=1.
const INSECURE_TLS = process.env.XTREAM_INSECURE_TLS === '1';

/** Non-standard status codes XUI.one / Xtream panels return instead of a JSON error. */
const PANEL_STATUS_HINTS = {
  511: 'The panel wants credentials it did not get (HTTP 511). Check the username and password fields.',
  512: 'The panel rejected this line (HTTP 512). Usually a wrong username/password, an expired line, ' +
    'or a line bound to a different host/port than the one you entered - check the exact URL in your ' +
    'provider\'s M3U link.',
  513: 'The panel says this line is already at its connection limit (HTTP 513).',
  521: 'The panel is blocking this IP or device (HTTP 521).',
};

// Kept in memory as well as printed so /log can serve it. The Android build has
// no terminal to read, and both servers answer the same diagnostics route.
const recentLog = [];

function logLine(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  console.log(line);
  recentLog.push(line);
  if (recentLog.length > 120) recentLog.shift();
}

/** Strip credentials before anything reaches the console. */
function redact(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.searchParams.has('password')) u.searchParams.set('password', '***');
    if (u.searchParams.has('username')) u.searchParams.set('username', '***');
    if (u.searchParams.has('key')) u.searchParams.set('key', '***');
    return u.toString().replace(/\/(live|movie|series)\/[^/]+\/[^/]+\//, '/$1/***/***/');
  } catch {
    return urlStr;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * Keep-alive pools. Without these every HLS segment pays a fresh TCP (and TLS)
 * handshake to the panel, which on a 6-second segment cycle is a large slice of
 * the time budget and a common cause of stalling.
 */
const AGENTS = {
  'http:': new http.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 32, scheduling: 'fifo' }),
  'https:': new https.Agent({ keepAlive: true, keepAliveMsecs: 15000, maxSockets: 32, scheduling: 'fifo' }),
};

/** Fire an upstream request, following redirects manually so we learn the final URL. */
function upstream(targetUrl, { method = 'GET', headers = {}, depth = 0, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return reject(new Error(`Bad upstream URL: ${targetUrl}`));
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return reject(new Error(`Refusing non-http(s) URL: ${parsed.protocol}`));
    }

    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      parsed,
      {
        method,
        headers: {
          'user-agent': UA,
          accept: '*/*',
          ...headers,
          host: parsed.host,
        },
        timeout: timeoutMs,
        agent: AGENTS[parsed.protocol],
        ...(parsed.protocol === 'https:' && INSECURE_TLS ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const loc = res.headers.location;
        if (loc && res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          if (depth >= MAX_REDIRECTS) return reject(new Error('Too many redirects'));
          const next = new URL(loc, parsed).toString();
          return resolve(upstream(next, { method, headers, depth: depth + 1, timeoutMs }));
        }
        resolve({ res, finalUrl: parsed.toString() });
      }
    );

    // Nagle batching adds latency to the small, frequent writes a stream makes.
    req.on('socket', (socket) => socket.setNoDelay(true));
    req.on('timeout', () => req.destroy(new Error('Upstream timed out')));
    req.on('error', reject);
    req.end();
  });
}

function readBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** Normalise whatever the user typed into a scheme + host + optional port origin. */
function normaliseHost(raw) {
  let v = String(raw || '').trim();
  if (!v) throw new Error('Missing server address');
  if (!/^https?:\/\//i.test(v)) v = 'http://' + v;
  const u = new URL(v);
  return `${u.protocol}//${u.host}`;
}

/**
 * Rewrite an HLS manifest so every segment / key / variant URI is resolved
 * against the *final* upstream URL and routed back through /stream.
 */
function rewriteManifest(text, finalUrl) {
  const base = new URL(finalUrl);
  const proxied = (u) => {
    try {
      return '/stream?url=' + encodeURIComponent(new URL(u.trim(), base).toString());
    } catch {
      return u;
    }
  };

  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_m, u) => `URI="${proxied(u)}"`);
      }
      return proxied(t);
    })
    .join('\n');
}

const M3U8_HINT = /mpegurl|x-mpegURL/i;

async function handleStream(req, res, url) {
  const target = url.searchParams.get('url');
  if (!target) return sendJson(res, 400, { error: 'Missing url parameter' });

  const headers = {};
  if (req.headers.range) headers.range = req.headers.range;

  let out;
  try {
    // A live feed can pause between bursts; 15s is too eager to kill playback.
    out = await upstream(target, { headers, timeoutMs: 45000 });
  } catch (err) {
    logLine(`PLAY FAIL  ${redact(target)}  ${err.message || err}`);
    return sendJson(res, 502, { error: 'Upstream request failed', detail: String(err.message || err) });
  }
  if (!req.headers.range) logLine(`PLAY ${out.res.statusCode}  ${redact(target)}`);

  const { res: up, finalUrl } = out;
  const ctype = String(up.headers['content-type'] || '');
  const looksLikeManifest = M3U8_HINT.test(ctype) || /\.m3u8(\?|$)/i.test(finalUrl);

  if (looksLikeManifest) {
    let raw;
    try {
      raw = (await readBody(up)).toString('utf8');
    } catch (err) {
      return sendJson(res, 502, { error: 'Could not read manifest', detail: String(err.message || err) });
    }
    if (!raw.includes('#EXTM3U')) {
      // Not actually a playlist (panels often return an HTML error page here).
      return sendJson(res, 502, {
        error: 'Server did not return a playlist',
        detail: raw.slice(0, 300),
      });
    }
    const body = Buffer.from(rewriteManifest(raw, finalUrl));
    res.writeHead(up.statusCode || 200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'content-length': body.length,
      'cache-control': 'no-store',
    });
    return res.end(body);
  }

  const passthrough = {};
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    if (up.headers[k]) passthrough[k] = up.headers[k];
  }
  passthrough['cache-control'] = 'no-store';

  res.writeHead(up.statusCode || 200, passthrough);
  up.pipe(res);
  req.on('close', () => up.destroy());
}


/* ── sound rescue: re-encode Dolby / DTS audio to AAC ─────────
 * Browsers decode AAC, MP3, Opus and FLAC but never AC-3, E-AC-3 or DTS, so a
 * film carrying Dolby plays with a picture and silence. ffmpeg fixes it in one
 * pass: the video is copied through untouched and only the audio is re-encoded,
 * which costs a fraction of a core rather than a real transcode.
 *
 * The output is a fragmented MP4 on a pipe, so it has no length and no byte
 * ranges. Seeking therefore means running ffmpeg again from the new point -
 * that is what ?t= is for, and why the player draws its own position bar while
 * this is switched on.
 */

let ffmpegFound;

/** Where ffmpeg might be. winget installs it to a folder a long-running server may not have on PATH. */
function ffmpegCandidates() {
  const list = [];
  if (process.env.FFMPEG) list.push(process.env.FFMPEG);
  list.push('ffmpeg');
  if (process.env.LOCALAPPDATA) {
    const winget = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet');
    list.push(path.join(winget, 'Links', 'ffmpeg.exe'));
    // winget unpacks the build into a versioned folder and only adds its alias
    // to a PATH the running server may predate, so look in the package itself.
    try {
      const packages = path.join(winget, 'Packages');
      for (const dir of fs.readdirSync(packages)) {
        if (!/^Gyan\.FFmpeg/i.test(dir)) continue;
        for (const build of fs.readdirSync(path.join(packages, dir))) {
          list.push(path.join(packages, dir, build, 'bin', 'ffmpeg.exe'));
        }
      }
    } catch {
      /* nothing installed that way */
    }
  }
  list.push('C:\\ffmpeg\\bin\\ffmpeg.exe', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg');
  return list;
}

function ffmpegExe() {
  if (ffmpegFound !== undefined) return ffmpegFound;
  ffmpegFound = null;
  for (const exe of ffmpegCandidates()) {
    try {
      const r = require('child_process').spawnSync(exe, ['-version'], { windowsHide: true, timeout: 5000 });
      if (r.status === 0) {
        ffmpegFound = exe;
        break;
      }
    } catch {
      /* next candidate */
    }
  }
  logLine(ffmpegFound ? `SOUND FIX available (${ffmpegFound})` : 'SOUND FIX unavailable: ffmpeg not found');
  return ffmpegFound;
}

function handleTranscode(req, res, url) {
  const exe = ffmpegExe();
  if (!exe) {
    return sendJson(res, 503, {
      error: 'ffmpeg is not installed',
      detail: 'Install it with:  winget install Gyan.FFmpeg   then restart the player.',
    });
  }

  // Only ever hand ffmpeg a real http(s) address. Parsing first also stops a
  // value that starts with "-" being read as another command-line option.
  let parsed;
  try {
    parsed = new URL(String(url.searchParams.get('url') || ''));
  } catch {
    return sendJson(res, 400, { error: 'Missing or bad url parameter' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return sendJson(res, 400, { error: 'Only http and https sources are allowed' });
  }

  const at = Math.min(Math.max(Number(url.searchParams.get('t')) || 0, 0), 86400);

  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'http,https,tcp,tls,crypto',
    '-user_agent', UA,
  ];
  if (at > 0) args.push('-ss', String(at));       // before -i: seek by jumping, not by decoding
  args.push(
    '-i', parsed.toString(),
    '-map', '0:v:0?', '-map', '0:a:0?',
    '-c:v', 'copy',                                // the picture is never re-encoded
    '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
    '-f', 'mp4',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    'pipe:1'
  );

  logLine(`SOUND FIX  t=${at}  ${redact(parsed.toString())}`);

  let ff;
  try {
    ff = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return sendJson(res, 500, { error: 'Could not start ffmpeg', detail: String(err.message || err) });
  }

  let sent = 0;
  let problem = '';
  ff.stderr.on('data', (c) => {
    problem = (problem + c.toString()).slice(-600);
  });

  ff.stdout.once('data', () => {
    res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' });
  });
  ff.stdout.on('data', (c) => {
    sent += c.length;
  });
  // end: false, so a run that produces nothing leaves the response open for the
  // close handler to explain itself. Piping normally would end it with a bare
  // 200 and no body, which looks like a corrupt file rather than a failure.
  ff.stdout.pipe(res, { end: false });

  ff.on('error', (err) => {
    if (!res.headersSent) sendJson(res, 500, { error: String(err.message || err) });
    else res.end();
  });

  ff.on('close', (code) => {
    if (sent === 0 && !res.headersSent) {
      // Nothing came out at all - usually a video codec that cannot be copied
      // into MP4, or the panel refusing the request.
      logLine(`SOUND FIX FAIL  exit ${code}  ${redact(problem.trim())}`);
      return sendJson(res, 502, {
        error: 'ffmpeg could not rescue this file',
        detail: problem.trim().slice(0, 300) || `ffmpeg exited with code ${code}`,
      });
    }
    res.end();
  });

  // Leaving the page, seeking, or switching titles must not leave ffmpeg running.
  const stop = () => {
    if (!ff.killed) ff.kill('SIGKILL');
  };
  req.on('close', stop);
  res.on('close', stop);
}

/**
 * Some home networks answer for the panel rather than letting the request
 * through. AT&T's ActiveArmor does it whenever a request carries a username and
 * password to a host it has flagged, and the reply is a normal-looking HTML
 * page - which otherwise reads as "the panel sent a web page" and sends people
 * hunting for an address that was right all along.
 */
const NETWORK_FILTERS = [
  [/myhomenetwork\.att\.com/i, "AT&T's ActiveArmor / Internet Security"],
  [/opendns\.com|phish-protect|block(ed)?page|blocked\.(cgi|html)/i, 'a network filter'],
  [/fortiguard|forcepoint|barracuda|contentkeeper|websense|k9webprotect/i, 'a network filter'],
  [/web page blocked|site blocked|this site is blocked|access to this site/i, 'a network filter'],
];

function filterBlockHint(text) {
  const hit = NETWORK_FILTERS.find(([re]) => re.test(text));
  if (!hit) return '';
  return `${hit[1]} replaced the panel's answer with a block page, so this is your internet connection blocking the ` +
    'login, not the panel. It happens only when a request carries your username and password, which is why the address ' +
    'itself looks fine. Allow this address in your router or provider security settings, ask your IPTV provider for a ' +
    'different address, or use another network - a phone hotspot is a quick way to check.';
}

async function handleApi(req, res, url) {
  let origin;
  try {
    origin = normaliseHost(url.searchParams.get('host'));
  } catch (err) {
    return sendJson(res, 400, { error: String(err.message || err) });
  }

  const endpoint = url.searchParams.get('endpoint') === 'xmltv' ? 'xmltv.php' : 'player_api.php';
  const target = new URL(`${origin}/${endpoint}`);
  for (const [k, v] of url.searchParams) {
    if (k === 'host' || k === 'endpoint') continue;
    target.searchParams.set(k, v);
  }

  const started = Date.now();
  let out;
  try {
    out = await upstream(target.toString());
  } catch (err) {
    const detail = String(err.message || err);
    logLine(`API  FAIL  ${redact(target.toString())}  ${detail}`);
    const tls = /certificate|self-signed|SSL|TLS/i.test(detail)
      ? ' This panel has an untrusted certificate. Restart the player with XTREAM_INSECURE_TLS=1 to accept it, or use the http:// address instead.'
      : '';
    return sendJson(res, 502, { error: 'Could not reach the panel', detail: detail + tls });
  }

  const { res: up } = out;
  let raw;
  try {
    raw = await readBody(up);
  } catch (err) {
    return sendJson(res, 502, { error: 'Panel response failed', detail: String(err.message || err) });
  }

  logLine(`API  ${up.statusCode}  ${Date.now() - started}ms  ${raw.length}B  ${redact(target.toString())}`);

  if (endpoint === 'xmltv.php') {
    res.writeHead(up.statusCode || 200, {
      'content-type': 'application/xml; charset=utf-8',
      'cache-control': 'no-store',
    });
    return res.end(raw);
  }

  const text = raw.toString('utf8');
  try {
    JSON.parse(text);
  } catch {
    const code = up.statusCode;
    const blocked = filterBlockHint(text);
    const hint = PANEL_STATUS_HINTS[code];
    let detail;
    if (blocked) detail = blocked;
    else if (hint) detail = hint;
    else if (!text.trim()) detail = `The panel answered HTTP ${code} with an empty body, so it is not serving the player API at this address. Check the host and port in your provider's M3U link.`;
    else if (/<html|<!doctype/i.test(text)) detail = `The panel answered HTTP ${code} with a web page, not API data - this address is probably the customer portal rather than the API host.`;
    else detail = `HTTP ${code}: ${text.slice(0, 300)}`;

    if (blocked) logLine(`API  ${code}  network-filter block page  ${redact(target.toString())}`);
    return sendJson(res, 502, {
      error: blocked ? 'Your internet connection is blocking this login' : 'The panel did not return player API data',
      status: code,
      detail,
    });
  }

  res.writeHead(up.statusCode || 200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

/* ── server discovery ───────────────────────────────────────
 * The address a provider prints on its website is often the customer portal,
 * not the machine serving player_api.php. Given a hostname and a line, try the
 * ports Xtream/XUI panels are normally published on and report which one
 * actually answers with player API JSON.
 */

const PROBE_PORTS = [
  ['http', 80], ['http', 8080], ['http', 8000], ['http', 8880],
  ['http', 2082], ['http', 2086], ['http', 2095], ['http', 25461],
  ['http', 25462], ['http', 8081], ['https', 443], ['https', 2083],
  ['https', 2096], ['https', 8443],
];
const PROBE_PREFIXES = ['line', 'tv', 'panel', 'api', 'portal'];
const PROBE_CONCURRENCY = 6;

async function probeOne(origin, username, password) {
  const target = `${origin}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
  try {
    const { res } = await upstream(target, { timeoutMs: 6000 });
    const text = (await readBody(res)).toString('utf8');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}

    if (json && json.user_info) {
      const authed = String(json.user_info.auth) === '1';
      return {
        origin,
        verdict: authed ? 'works' : 'wrong-credentials',
        status: res.statusCode,
        note: authed
          ? `Player API works here (${json.user_info.status || 'active'})`
          : 'This IS the API host, but it rejected this username/password',
      };
    }
    return {
      origin,
      verdict: 'no-api',
      status: res.statusCode,
      note: PANEL_STATUS_HINTS[res.statusCode]
        ? `HTTP ${res.statusCode}`
        : text.trim()
          ? `HTTP ${res.statusCode}, not API data`
          : `HTTP ${res.statusCode}, empty response`,
    };
  } catch (err) {
    return { origin, verdict: 'unreachable', note: String(err.message || err).slice(0, 80) };
  }
}

async function handleProbe(req, res, url) {
  const rawHost = String(url.searchParams.get('host') || '').trim();
  const username = url.searchParams.get('username') || '';
  const password = url.searchParams.get('password') || '';
  if (!rawHost || !username || !password) {
    return sendJson(res, 400, { error: 'Need host, username and password to search.' });
  }

  let hostname, explicitPort, scheme;
  try {
    const u = new URL(/^https?:\/\//i.test(rawHost) ? rawHost : 'http://' + rawHost);
    hostname = u.hostname;
    explicitPort = u.port;
    scheme = u.protocol.replace(':', '');
  } catch {
    return sendJson(res, 400, { error: 'That does not look like a server address.' });
  }

  const origins = [];
  const add = (s, h, p) => {
    const o = `${s}://${h}${(s === 'http' && p == 80) || (s === 'https' && p == 443) ? '' : ':' + p}`;
    if (!origins.includes(o)) origins.push(o);
  };

  if (explicitPort) add(scheme, hostname, explicitPort);
  for (const [s, p] of PROBE_PORTS) add(s, hostname, p);

  // Providers commonly put the line on a subdomain of the portal domain.
  const bare = hostname.replace(/^(www|portal|client|billing)\./i, '');
  if (bare.split('.').length === 2) {
    for (const pre of PROBE_PREFIXES) {
      if (`${pre}.${bare}` === hostname) continue;
      add('http', `${pre}.${bare}`, 80);
      add('http', `${pre}.${bare}`, 8080);
    }
  }

  logLine(`PROBE start  ${origins.length} candidates for ${hostname}`);
  const results = [];
  let cursor = 0;
  await Promise.all(
    Array.from({ length: PROBE_CONCURRENCY }, async () => {
      while (cursor < origins.length) {
        const origin = origins[cursor++];
        results.push(await probeOne(origin, username, password));
      }
    })
  );

  const rank = { works: 0, 'wrong-credentials': 1, 'no-api': 2, unreachable: 3 };
  results.sort((a, b) => rank[a.verdict] - rank[b.verdict] || a.origin.localeCompare(b.origin));
  const hit = results.find((r) => r.verdict === 'works');
  logLine(`PROBE done   ${hit ? 'FOUND ' + hit.origin : 'no working address among ' + origins.length}`);

  sendJson(res, 200, { tried: origins.length, results });
}

/**
 * Hand out an APK dropped in this folder, for sideloading with Downloader on a
 * Fire TV or Shield. Typing a LAN address into a TV remote is tolerable; typing
 * a GitHub URL and signing in is not.
 *
 * Requires BIND=0.0.0.0 so the TV can reach it. See the README warning: that
 * also exposes /stream to your network, so turn it off when you're done.
 */
function serveApk(req, res) {
  let apk;
  try {
    apk = fs.readdirSync(__dirname).filter((f) => f.toLowerCase().endsWith('.apk')).sort().pop();
  } catch {
    apk = null;
  }
  if (!apk) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('No .apk in the xtream-player folder. Download one from the GitHub release and drop it here.');
  }

  const file = path.join(__dirname, apk);
  const size = fs.statSync(file).size;
  logLine(`APK  serving ${apk} (${(size / 1048576).toFixed(1)} MB) to ${req.socket.remoteAddress}`);
  res.writeHead(200, {
    'content-type': 'application/vnd.android.package-archive',
    'content-length': size,
    'content-disposition': `attachment; filename="${apk}"`,
  });
  fs.createReadStream(file).pipe(res);
}

function serveStatic(req, res, url) {
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

/**
 * Optional shared passcode, for when the player is reachable by anyone but you.
 *
 * Set XTREAM_PASSCODE and every route needs it. This is a gate, not real
 * authentication - it exists because /stream will relay to any host it is
 * given, so an instance open to the internet without one is an open proxy
 * running on your connection.
 */
const PASSCODE = process.env.XTREAM_PASSCODE || '';

function cookieValue(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function unlocked(req, url) {
  if (!PASSCODE) return true;
  if (url.searchParams.get('key') === PASSCODE) return true;
  return cookieValue(req, 'xtreamkey') === PASSCODE;
}

function sendUnlockPage(res, wrong) {
  const body = Buffer.from(`<!doctype html><html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" /><title>Xtream Player</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;
font:16px/1.5 system-ui,"Segoe UI",sans-serif}form{width:min(340px,90vw);background:#141a23;
border:1px solid #242c38;border-radius:14px;padding:26px;text-align:center}
h1{font-size:19px;margin:0 0 6px}p{color:#8b98a8;font-size:13px;margin:0 0 18px}
input{width:100%;padding:11px;background:#0d1117;border:1px solid #242c38;border-radius:8px;
color:inherit;font:inherit;outline:none}input:focus{border-color:#4c9aff}
button{width:100%;margin-top:12px;padding:11px;background:#4c9aff;color:#06101f;font-weight:600;
border:0;border-radius:8px;cursor:pointer}.bad{color:#ff6b6b;font-size:13px;margin-top:12px}</style>
</head><body><form method="GET" action="/">
<h1>Xtream Player</h1><p>Enter the passcode to continue.</p>
<input name="key" type="password" autofocus placeholder="Passcode" />
<button type="submit">Unlock</button>
${wrong ? '<div class="bad">That passcode did not match.</div>' : ''}
</form></body></html>`);
  // Always 401, never 200: /api and /stream must not hand the player an HTML
  // page where it expects JSON or video. Browsers render a 401 body fine, and
  // no WWW-Authenticate header means no native login popup.
  res.writeHead(401, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

/* ── updates ───────────────────────────────────────────────────
 * The web version is a folder someone downloaded once, so it has no other way to
 * hear about releases. version.json on GitHub says what is current. Applying an
 * update fetches the player's files from one exact commit, checks each against
 * the git hash GitHub lists for it, writes them over this copy only once every
 * file has arrived intact, and restarts. Start Player.bat is never replaced -
 * people edit it to set a passcode.
 */

const UPDATE_REPO = process.env.IMS7_UPDATE_REPO || 'ironmanseven7/IMS7Player';
const UPDATE_API = process.env.IMS7_UPDATE_API || 'https://api.github.com';
const UPDATE_RAW = process.env.IMS7_UPDATE_RAW || 'https://raw.githubusercontent.com';
const isPlayerFile = (p) => p === 'server.js' || p === 'package.json' || p === 'version.json' || p.startsWith('public/');

/** True when a is a later dotted version than b. */
function newerVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

async function fetchBuffer(url, accept) {
  // GitHub's API refuses requests without a user-agent.
  const headers = { 'user-agent': `IMS7-Player/${VERSION}` };
  if (accept) headers.accept = accept;
  const { res } = await upstream(url, { headers, timeoutMs: 20000 });
  const body = await readBody(res);
  if (res.statusCode !== 200) throw new Error(`${new URL(url).host} answered HTTP ${res.statusCode}`);
  return body;
}

const fetchJson = async (url, accept) => JSON.parse((await fetchBuffer(url, accept)).toString('utf8'));

let updateCache = null;

async function latestRelease(force) {
  if (!force && updateCache && Date.now() - updateCache.at < 10 * 60 * 1000) return updateCache.info;
  const info = await fetchJson(`${UPDATE_RAW}/${UPDATE_REPO}/main/version.json?t=${Date.now()}`);
  updateCache = { at: Date.now(), info };
  return info;
}

/** Why this copy cannot update itself, or '' if it can. */
function updateBlocker() {
  if (fs.existsSync(path.join(__dirname, '.git'))) {
    return 'This copy is a git checkout, so it is updated with git rather than from inside the player.';
  }
  try {
    fs.accessSync(__dirname, fs.constants.W_OK);
  } catch {
    return 'The player folder is read-only, so it cannot update itself.';
  }
  return '';
}

async function handleUpdateStatus(res, url) {
  try {
    const latest = await latestRelease(url.searchParams.has('force'));
    const blocker = updateBlocker();
    sendJson(res, 200, {
      platform: 'web',
      current: VERSION,
      latest: latest.version,
      notes: latest.notes || '',
      available: newerVersion(latest.version, VERSION),
      kind: 'web',
      canApply: !blocker,
      reason: blocker,
    });
  } catch (err) {
    sendJson(res, 502, { error: 'Could not check for updates', detail: String(err.message || err) });
  }
}

let updating = false;

async function handleUpdateApply(req, res) {
  // A custom header makes a cross-site POST a preflighted request, which this
  // server never approves - so another website cannot set off an update.
  if (req.method !== 'POST' || req.headers['x-ims7-update'] !== '1') {
    return sendJson(res, 400, { error: 'Bad update request' });
  }
  const blocker = updateBlocker();
  if (blocker) return sendJson(res, 409, { error: 'This copy cannot update itself', detail: blocker });
  if (updating) return sendJson(res, 409, { error: 'An update is already running' });
  updating = true;

  const written = [];
  try {
    const gh = 'application/vnd.github+json';
    const { sha } = await fetchJson(`${UPDATE_API}/repos/${UPDATE_REPO}/commits/main`, gh);
    const tree = await fetchJson(`${UPDATE_API}/repos/${UPDATE_REPO}/git/trees/${sha}?recursive=1`, gh);
    if (tree.truncated) throw new Error('GitHub sent a partial file list');
    const blobs = tree.tree.filter((t) => t.type === 'blob' && isPlayerFile(t.path));
    for (const needed of ['server.js', 'version.json', 'public/index.html']) {
      if (!blobs.some((b) => b.path === needed)) throw new Error(`The release is missing ${needed}`);
    }

    // Download everything before touching the disk.
    const files = [];
    for (let i = 0; i < blobs.length; i += 6) {
      files.push(...(await Promise.all(blobs.slice(i, i + 6).map(async (b) => {
        const rawPath = b.path.split('/').map(encodeURIComponent).join('/');
        const data = await fetchBuffer(`${UPDATE_RAW}/${UPDATE_REPO}/${sha}/${rawPath}`);
        const gitSha = crypto.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
        if (gitSha !== b.sha) throw new Error(`${b.path} did not match GitHub's checksum`);
        return { path: b.path, data };
      }))));
    }

    const next = JSON.parse(files.find((f) => f.path === 'version.json').data.toString('utf8'));
    if (!newerVersion(next.version, VERSION)) {
      throw new Error(`GitHub has version ${next.version}, which is not newer than ${VERSION}`);
    }

    for (const f of files) {
      const dest = path.join(__dirname, ...f.path.split('/'));
      if (!dest.startsWith(__dirname + path.sep)) throw new Error(`Refusing to write ${f.path}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest + '.ims7new', f.data);
      written.push(dest);
    }
    for (const dest of written) fs.renameSync(dest + '.ims7new', dest);
    written.length = 0;

    logLine(`UPDATE  ${VERSION} -> ${next.version} (${files.length} files from ${sha.slice(0, 7)}), restarting`);
    sendJson(res, 200, { ok: true, from: VERSION, to: next.version, files: files.length });
    setTimeout(restartSelf, 300);
  } catch (err) {
    for (const dest of written) fs.rmSync(dest + '.ims7new', { force: true });
    updating = false;
    logLine(`UPDATE FAIL  ${err.message || err}`);
    sendJson(res, 502, { error: 'The update did not complete', detail: String(err.message || err) });
  }
}

/**
 * Swap to the new server.js: stop listening, run it as a child in this same
 * console window (a detached process would need a window of its own on
 * Windows), and stay alive only to pass on its exit code.
 */
function restartSelf() {
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      cwd: __dirname,
      stdio: 'inherit',
      env: { ...process.env, IMS7_RESTARTED: '1' },
    });
    child.on('exit', (code) => process.exit(code ?? 0));
    process.on('SIGINT', () => {});   // Ctrl+C reaches the child too; leave when it does
  };
  server.close(start);
  server.closeAllConnections?.();
  setTimeout(start, 3000);            // a connection that will not close must not block the update
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (PASSCODE && url.pathname !== '/health') {
    if (!unlocked(req, url)) {
      logLine(`GATE  refused ${req.socket.remoteAddress} ${url.pathname}`);
      return sendUnlockPage(res, url.searchParams.has('key'));
    }
    // Correct passcode in the URL: remember it and drop it from the address bar.
    if (url.searchParams.get('key') === PASSCODE) {
      url.searchParams.delete('key');
      res.writeHead(302, {
        'set-cookie': `xtreamkey=${encodeURIComponent(PASSCODE)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
        location: url.pathname + (url.searchParams.toString() ? '?' + url.searchParams : ''),
      });
      return res.end();
    }
  }

  if (url.pathname === '/api') return void handleApi(req, res, url);
  if (url.pathname === '/stream') return void handleStream(req, res, url);
  if (url.pathname === '/probe') return void handleProbe(req, res, url);
  if (url.pathname === '/transcode') return void handleTranscode(req, res, url);
  if (url.pathname === '/apk') return serveApk(req, res);
  if (url.pathname === '/log') return sendJson(res, 200, { lines: recentLog });
  if (url.pathname === '/health')
    return sendJson(res, 200, { ok: true, version: VERSION, soundFix: !!ffmpegExe() });
  if (url.pathname === '/update/status') return void handleUpdateStatus(res, url);
  if (url.pathname === '/update/apply') return void handleUpdateApply(req, res);
  return serveStatic(req, res, url);
});

server.on('clientError', (_err, socket) => socket.destroy());

let listenRetries = 0;

/** Someone already owns the port. Work out whether it's another copy of this player. */
server.on('error', (err) => {
  if (err.code !== 'EADDRINUSE') {
    console.error(`\n  Could not start: ${err.message}\n`);
    process.exit(1);
  }

  // Straight after an update the old process may not have let go of the port yet.
  if (process.env.IMS7_RESTARTED && listenRetries++ < 20) {
    setTimeout(() => server.listen(PORT, BIND), 250);
    return;
  }

  const req = http.get({ host: BIND, port: PORT, path: '/health', timeout: 2000 }, (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => {
      let running = null;
      try {
        running = JSON.parse(body);
      } catch {}
      if (running?.ok && running.version !== VERSION) {
        // The usual way an update "doesn't show up": the new download is run
        // while the old window is still open, so the old copy keeps serving
        // the old pages. Say so loudly instead of quietly deferring to it.
        console.log('\n  ============================================================');
        console.log(`   An OLDER copy of the player (${running.version || 'unknown version'}) is still running.`);
        console.log(`   This download is version ${VERSION}, but your browser is being`);
        console.log('   given the old one.');
        console.log('');
        console.log('   Close the other "Xtream Web Player" window, then run');
        console.log('   Start Player again.');
        console.log('  ============================================================\n');
      } else if (running?.ok) {
        console.log(`\n  The player is already running at  http://${BIND}:${PORT}`);
        console.log('  Nothing to do - just open that address in your browser.');
        console.log('  (To restart it, close the other window first.)\n');
      } else {
        portTaken();
      }
      process.exit(0);
    });
  });
  req.on('timeout', () => {
    req.destroy();
    portTaken();
    process.exit(1);
  });
  req.on('error', () => {
    portTaken();
    process.exit(1);
  });
});

function portTaken() {
  console.log(`\n  Port ${PORT} is in use by another program.`);
  console.log(`  Start this player on a different port instead, for example:\n`);
  console.log(`      set PORT=8788 && node server.js\n`);
}

server.listen(PORT, BIND, () => {
  console.log(`\n  Xtream Web Player running at  http://${BIND}:${PORT}\n`);
  if (BIND === '0.0.0.0') {
    const nets = require('os').networkInterfaces();
    const lan = Object.values(nets).flat().find((n) => n && n.family === 'IPv4' && !n.internal);
    if (lan) {
      console.log(`  On your network:              http://${lan.address}:${PORT}`);
      console.log(`  Sideload URL for Downloader:  http://${lan.address}:${PORT}/apk`);
      console.log('  (Anyone on this network can reach it - stop the server when done.)');
    }
    console.log('');
  }
  console.log('  Enter your panel URL, username and password in the browser.');
  console.log('  Credentials are never stored on this server.\n');

  if (process.env.IMS7_RESTARTED) {
    console.log(`  Updated - now running version ${VERSION}.\n`);
  } else if (!updateBlocker()) {
    latestRelease()
      .then((l) => {
        if (newerVersion(l.version, VERSION)) {
          console.log(`  Update available: version ${l.version}. Open the player to install it.\n`);
        }
      })
      .catch(() => {});
  }
});
