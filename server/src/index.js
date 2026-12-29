'use strict';
// Qué Pensabas Bajar — backend hosted (Fly.io)
// Reúne: búsqueda/descarga de YouTube (yt-dlp), radio (ytmusicapi) y el
// Cookie Keeper (cookies de sesión de YouTube cifradas en Supabase).
// Todas las rutas /api/* salvo /api/health requieren Authorization: Bearer <token>.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const { requireAuth, verifyToken } = require('./auth');
const cookies = require('./cookies');
const ytmusic = require('./ytmusic');
const innertube = require('./innertube');
const browser = require('./browser');
const r2 = require('./r2');

// ── Supabase helper (REST directo, sin SDK) ───────────────────────────────────
const SB_URL = process.env.SUPABASE_URL || 'https://prixtmnilittshdegrxq.supabase.co';
const SB_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_BeiQBv-HywDeWRd_ydBx_g_K1ZbCRV4';
async function sbGet(table, params = '') {
  const r = await fetch(`${SB_URL}/rest/v1/${table}${params}`, {
    headers: { 'apikey': SB_KEY, 'Authorization': `Bearer ${SB_KEY}`, 'Accept': 'application/json' },
  });
  return r.json();
}
async function sbPost(table, body) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { 'apikey': SB_KEY, 'Authorization': `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  return r.json();
}
async function sbDelete(table, filter) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}?${filter}`, {
    method: 'DELETE',
    headers: { 'apikey': SB_KEY, 'Authorization': `Bearer ${SB_KEY}` },
  });
  return r.ok;
}
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || process.env.QP_BAJAR_PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const SERVER_DIR = __dirname;
const TMP_DIR = process.env.TMP_DIR || path.join(require('os').tmpdir(), 'qp-bajar');
const CLIP_DIR = path.join(TMP_DIR, 'Cache');
const AUDIO_DIR = path.join(TMP_DIR, 'Audio');
const DESCARGAS_DIR = path.join(TMP_DIR, 'Descargas');
const CLIP_SECONDS = Number(process.env.CLIP_SECONDS || 45);
const AUDIO_SECONDS = Number(process.env.AUDIO_SECONDS || 7200); // 2 horas (soporta mixes y sets largos)
// Cadena de formatos para audio. 139/140 son audio-only (los más livianos), pero
// desde IPs de datacenter el cliente `web_embedded` suele no ofrecerlos: por eso
// terminamos en 18 (progresivo m4a con audio AAC), que casi siempre está.
const AUDIO_FORMAT = process.env.AUDIO_FORMAT || '139/140/bestaudio[ext=m4a]/bestaudio/b[ext=mp4][height<=480]/18/b';
const CLIP_CACHE = {};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function log(m) { console.log(new Date().toISOString() + ' ' + m); }

// Auth de medios (clip/aclip): acepta el token también por query (?token=)
// porque los reproductores nativos/<video> no mandan el header Authorization.
async function requireAuthMedia(req, url, p) {
  if (p === '/api/clip' || p === '/api/aclip') {
    const qt = url.searchParams.get('token') || '';
    if (qt) return verifyToken(qt);
  }
  return requireAuth(req);
}

function respond(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

// ── helpers de binarios ──────────────────────────────────────────────
function findBin(name) {
  const exe = (process.platform === 'win32' && name.indexOf('.') === -1) ? name + '.exe' : name;
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    if (!d) continue;
    try { if (fs.existsSync(path.join(d, exe))) return path.join(d, exe); } catch (e) {}
  }
  return null;
}

function findDeno() {
  const p = findBin('deno');
  if (p) return p;
  const cands = [
    path.join(process.env.DENO_INSTALL || '', 'bin', 'deno'),
    path.join(require('os').homedir(), '.deno', 'bin', 'deno'),
  ];
  for (const c of cands) { try { if (c && fs.existsSync(c)) return c; } catch (e) {} }
  return null;
}

function getJsRuntimeArgs() {
  const node = findBin('node') || process.execPath;
  if (node) return ['--js-runtimes', 'node:' + node];
  const deno = findDeno();
  if (deno) return ['--js-runtimes', 'deno:' + deno];
  return [];
}

// ── cookies para yt-dlp (Cookie Keeper desde Supabase) ───────────────
// Escribe el Netscape guardado en Supabase a un archivo y se lo pasa a yt-dlp.
// Sin esto, YouTube frena audio/video con "Sign in to confirm you're not a bot".
const COOKIES_TXT = path.join(TMP_DIR, 'cookies.txt');
let cookiesFetchedAt = 0;
let cookiesFetching = null;

async function ensureCookiesFile(force) {
  const TTL = 10 * 60 * 1000;
  if (!force && cookiesFetchedAt && Date.now() - cookiesFetchedAt < TTL) return fs.existsSync(COOKIES_TXT);
  if (cookiesFetching) return cookiesFetching;
  cookiesFetching = (async () => {
    try {
      const data = await cookies.read();
      const yt = data && data.cookies && data.cookies.youtube;
      if (!yt || typeof yt !== 'string' || yt.indexOf('Netscape') < 0) return false;
      try { fs.mkdirSync(TMP_DIR, { recursive: true }); } catch (e) {}
      fs.writeFileSync(COOKIES_TXT, yt, { mode: 0o600 });
      cookiesFetchedAt = Date.now();
      log('cookies: archivo listo (' + yt.length + ' bytes)');
      return true;
    } catch (e) {
      log('cookies: no se pudieron cargar (' + (e && e.message) + ')');
      return false;
    } finally { cookiesFetching = null; }
  })();
  return cookiesFetching;
}

function cookieArgs() {
  try {
    if (fs.existsSync(COOKIES_TXT) && fs.statSync(COOKIES_TXT).size > 40) return ['--cookies', COOKIES_TXT];
  } catch (e) {}
  return [];
}

// Clientes de YouTube a probar EN ORDEN hasta que uno funcione. YouTube cambia
// cuál cliente esquiva el PO token ("Sign in to confirm you're not a bot") y el
// "The page needs to be reloaded" cada pocas semanas. Override con YT_PLAYER_CLIENT
// (sets separados por "|").
//
// Orden: 'web_embedded' PRIMERO. Es el único que sigue resolviendo desde IPs de
// datacenter (Render) sin PO token ni cookies; 'android'/'ios' desde esas IPs
// devuelven "Requested format is not available" y 'tv' "The page needs to be
// reloaded", así que probarlos antes sólo hace perder ~20s por cliente.
const YT_CLIENT_SETS = (process.env.YT_PLAYER_CLIENT || 'web_embedded|default,-tv_downgraded,web_embedded|mweb|tv,web_safari|android|ios').split('|');
// Intentos (cliente + ¿cookies?). Las cookies viejas pueden EMPEORAR el bot-check,
// por eso el primer intento de cada cliente va sin ellas y recién después se
// reintenta con cookies. Tope de intentos para no colgar la request.
const YT_MAX_ATTEMPTS = Math.max(1, Number(process.env.YT_MAX_ATTEMPTS || 5));
const YT_ATTEMPTS = (() => {
  const out = [];
  YT_CLIENT_SETS.forEach((client) => { out.push({ client, cookies: false }); out.push({ client, cookies: true }); });
  return out.slice(0, YT_MAX_ATTEMPTS);
})();
// Tope por intento y tope global (evita los 110s de espera que veía la app).
const YT_ATTEMPT_MS = Math.max(5000, Number(process.env.YT_ATTEMPT_MS || 45000));
const YT_TOTAL_MS = Math.max(10000, Number(process.env.YT_TOTAL_MS || 100000));
function ytExtractorArgs(set) { return ['--extractor-args', 'youtube:player_client=' + set]; }
function ytExtraArgs() { return ytExtractorArgs(YT_ATTEMPTS[0].client); }
// Proxy opcional (p.ej. residencial) si Google bloquea la IP del datacenter. Env: YT_PROXY=http://user:pass@host:port
function ytProxyArgs() { return process.env.YT_PROXY ? ['--proxy', process.env.YT_PROXY] : []; }
function ytRetryable(msg) { return /Sign in to confirm|needs to be reloaded|not a bot|Requested format is not available|player response|HTTP Error 403|Unable to extract/i.test(msg || ''); }

// ── proxy GET genérico ───────────────────────────────────────────────
function proxyGet(urlStr, headers, cb) {
  if (typeof headers === 'function') { cb = headers; headers = null; }
  let u;
  try { u = new URL(urlStr); } catch (e) { return cb(new Error('URL inválida')); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return cb(new Error('protocolo no soportado'));
  const lib = u.protocol === 'https:' ? https : http;
  const r = lib.request(u, { method: 'GET', headers: headers || {} }, (resp) => {
    const chunks = [];
    resp.on('data', (c) => chunks.push(c));
    resp.on('end', () => cb(null, resp.statusCode || 0, Buffer.concat(chunks), resp.headers));
  });
  r.on('error', (e) => cb(e));
  r.end();
}

// ── búsqueda YouTube ─────────────────────────────────────────────────
function runYtSearch(q, n, cb) {
  const ytdlp = findBin('yt-dlp');
  if (!ytdlp) return cb(new Error('yt-dlp no encontrado en PATH'));
  const args = [];
  args.push(...getJsRuntimeArgs());
  args.push(...ytExtraArgs());
  args.push('--socket-timeout', '12', '--force-ipv4', '--flat-playlist', '--dump-single-json', '--no-warnings', '--ignore-errors',
    'ytsearch' + n + ':' + q);
  let p;
  try { p = cp.spawn(ytdlp, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return cb(e); }
  let out = '', err = '', done = false;
  const finish = (e, r) => { if (done) return; done = true; cb(e, r); };
  const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} finish(new Error('timeout de búsqueda (>30s)')); }, 30000);
  p.stdout.on('data', (d) => { out += d.toString(); });
  p.stderr.on('data', (d) => { err += d.toString(); });
  p.on('error', (e) => { clearTimeout(timer); finish(e); });
  p.on('close', (code) => {
    clearTimeout(timer);
    if (code !== 0 && !out) {
      const det = (err || '').split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      return finish(new Error(det || ('yt-dlp code ' + code)));
    }
    try {
      const data = JSON.parse(out);
      const results = ((data && data.entries) || []).filter((e) => e && e.id).map((e) => ({
        id: e.id,
        title: e.title || '(sin título)',
        url: 'https://www.youtube.com/watch?v=' + e.id,
        duration: e.duration || 0,
        channel: e.channel || e.uploader || '',
        thumb: 'https://i.ytimg.com/vi/' + e.id + '/mqdefault.jpg',
      }));
      finish(null, results);
    } catch (e) { finish(new Error('JSON de búsqueda inválido')); }
  });
}

// ── playlist de YouTube (temas de lista o álbum) ─────────────────────
function runYtPlaylist(plId, cb) {
  const ytdlp = findBin('yt-dlp');
  if (!ytdlp) return cb(new Error('yt-dlp no encontrado en PATH'));
  const args = [];
  args.push(...getJsRuntimeArgs());
  args.push(...ytExtraArgs());
  args.push('--socket-timeout', '12', '--force-ipv4', '--flat-playlist', '--dump-single-json', '--no-warnings', '--ignore-errors',
    'https://www.youtube.com/playlist?list=' + plId);
  let p;
  try { p = cp.spawn(ytdlp, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return cb(e); }
  let out = '', err = '', done = false;
  const finish = (e, r) => { if (done) return; done = true; cb(e, r); };
  const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} finish(new Error('timeout de playlist (>35s)')); }, 35000);
  p.stdout.on('data', (d) => { out += d.toString(); });
  p.stderr.on('data', (d) => { err += d.toString(); });
  p.on('error', (e) => { clearTimeout(timer); finish(e); });
  p.on('close', (code) => {
    clearTimeout(timer);
    if (code !== 0 && !out) {
      const det = (err || '').split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      return finish(new Error(det || ('yt-dlp code ' + code)));
    }
    try {
      const data = JSON.parse(out);
      const tracks = ((data && data.entries) || []).filter((e) => e && e.id).map((e) => ({
        id: e.id,
        title: e.title || '(sin título)',
        url: 'https://www.youtube.com/watch?v=' + e.id,
        duration: e.duration || 0,
        channel: e.channel || e.uploader || '',
        thumb: 'https://i.ytimg.com/vi/' + e.id + '/mqdefault.jpg',
        kind: 'song',
      }));
      finish(null, { id: plId, title: data.title || 'Lista de reproducción', channel: data.channel || data.uploader || '', tracks });
    } catch (e) { finish(new Error('JSON de playlist inválido')); }
  });
}

// ── clip de vista previa (45s, ≤360p, con audio) ─────────────────────
function runYtClip(id, cb) {
  const out = path.join(CLIP_DIR, id + '.mp4');
  try { if (fs.existsSync(out) && fs.statSync(out).size > 0) return cb(null, out); } catch (e) {}
  if (CLIP_CACHE[id]) { CLIP_CACHE[id].cbs.push(cb); return; }
  CLIP_CACHE[id] = { cbs: [cb] };
  const done = (err) => {
    const c = CLIP_CACHE[id] || { cbs: [] };
    delete CLIP_CACHE[id];
    c.cbs.forEach((f) => { try { f(err, err ? null : out); } catch (e) {} });
  };
  const ytdlp = findBin('yt-dlp');
  if (!ytdlp) return done(new Error('yt-dlp no encontrado en PATH'));
  try { fs.mkdirSync(CLIP_DIR, { recursive: true }); } catch (e) {}
  const deno = findDeno();
  let lastErr = null;
  const t0 = Date.now();
  const restante = () => Math.max(5000, Math.min(YT_ATTEMPT_MS, YT_TOTAL_MS - (Date.now() - t0)));
  const attempt = (i) => {
    if (i >= YT_ATTEMPTS.length) return done(lastErr || new Error('yt-dlp agotó los clientes'));
    const att = YT_ATTEMPTS[i];
    const args = [];
    if (deno) args.push('--js-runtimes', 'deno:' + deno);
    args.push(...ytExtractorArgs(att.client));
    args.push(...ytProxyArgs());
    if (att.cookies && process.env.YT_COOKIES !== '0') args.push(...cookieArgs());
    args.push('-f', '18/bv*[height<=360][ext=mp4]+ba[ext=m4a]/b[height<=360][ext=mp4]/bv*[height<=360]+ba/b[height<=360]/b/best',
      '--merge-output-format', 'mp4',
      '--download-sections', '*0-' + CLIP_SECONDS,
      '-o', out,
      '--no-warnings', '--no-playlist',
      'https://www.youtube.com/watch?v=' + id);
    let p;
    try { p = cp.spawn(ytdlp, args, { windowsHide: true }); } catch (e) { return done(e); }
    let err = '', settled = false;
    const timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch (e) {}
      if (settled) return; settled = true;
      lastErr = new Error('timeout de vista previa');
      attempt(i + 1);
    }, restante());
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(timer); if (settled) return; settled = true; done(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return; settled = true;
      try { if (fs.existsSync(out) && fs.statSync(out).size > 0) return done(null); } catch (e) {}
      const det = (err || '').split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      lastErr = new Error(det || ('yt-dlp code ' + code));
      if (ytRetryable(det) && i + 1 < YT_ATTEMPTS.length && Date.now() - t0 < YT_TOTAL_MS) { try { fs.rmSync(out, { force: true }); } catch (e) {} return attempt(i + 1); }
      done(lastErr);
    });
  };
  attempt(0);
}

// ── audio solo (modo "solo audio", ahorra datos en 4G) ───────────────
function runYtAudio(id, cb) {
  const out = path.join(AUDIO_DIR, id + '.m4a');
  try { if (fs.existsSync(out) && fs.statSync(out).size > 0) return cb(null, out); } catch (e) {}
  const key = 'a:' + id;
  if (CLIP_CACHE[key]) { CLIP_CACHE[key].cbs.push(cb); return; }
  CLIP_CACHE[key] = { cbs: [cb] };
  const done = (err) => {
    const c = CLIP_CACHE[key] || { cbs: [] };
    delete CLIP_CACHE[key];
    c.cbs.forEach((f) => { try { f(err, err ? null : out); } catch (e) {} });
  };
  const ytdlp = findBin('yt-dlp');
  if (!ytdlp) return done(new Error('yt-dlp no encontrado en PATH'));
  try { fs.mkdirSync(AUDIO_DIR, { recursive: true }); } catch (e) {}
  const deno = findDeno();
  let lastErr = null;
  const t0 = Date.now();
  const restante = () => Math.max(5000, Math.min(YT_ATTEMPT_MS, YT_TOTAL_MS - (Date.now() - t0)));
  const attempt = (i) => {
    if (i >= YT_ATTEMPTS.length) return done(lastErr || new Error('yt-dlp agotó los clientes'));
    const att = YT_ATTEMPTS[i];
    const args = [];
    if (deno) args.push('--js-runtimes', 'deno:' + deno);
    args.push(...ytExtractorArgs(att.client));
    args.push(...ytProxyArgs());
    if (att.cookies && process.env.YT_COOKIES !== '0') args.push(...cookieArgs());
    // Con deno activo, --download-sections es rápido (segundos) y recorta el audio,
    // así no bajamos 10-60 min completos. Formato liviano (139=48kbps m4a).
    // Cadena de fallback larga: `web_embedded` (el único cliente que resuelve desde
    // Render) muchas veces NO expone 139/140; en ese caso caemos a formatos
    // progresivos (18 = m4a 360p) antes de rendirnos.
    args.push('-f', AUDIO_FORMAT,
      '--download-sections', '*0-' + AUDIO_SECONDS,
      '-o', out,
      '--no-warnings', '--no-playlist',
      'https://www.youtube.com/watch?v=' + id);
    let p;
    try { p = cp.spawn(ytdlp, args, { windowsHide: true }); } catch (e) { return done(e); }
    let err = '', settled = false;
    const timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch (e) {}
      if (settled) return; settled = true;
      lastErr = new Error('timeout de audio');
      attempt(i + 1);
    }, restante());
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(timer); if (settled) return; settled = true; done(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return; settled = true;
      try { if (fs.existsSync(out) && fs.statSync(out).size > 0) return done(null); } catch (e) {}
      const det = (err || '').split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      lastErr = new Error(det || ('yt-dlp code ' + code));
      if (ytRetryable(det) && i + 1 < YT_ATTEMPTS.length && Date.now() - t0 < YT_TOTAL_MS) { try { fs.rmSync(out, { force: true }); } catch (e) {} return attempt(i + 1); }
      done(lastErr);
    });
  };
  attempt(0);
}

// ── resolución de URL + streaming directo ────────────────────────────
// Antes /api/aclip bajaba el audio COMPLETO (hasta 2 h) antes de mandar el
// primer byte: en el celular eso se veía como "tiempo de espera agotado".
// Ahora sólo resolvemos la URL con yt-dlp (`-g`, ~4s) y hacemos de proxy
// reenviando el Range, así el reproductor arranca al toque y puede buscar.
const YT_URL_TTL = 25 * 60 * 1000;
const YT_URL_CACHE = new Map(); // 'a:<id>' | 'v:<id>' -> { url, exp }

function ytStreamFormat(kind) {
  return kind === 'video'
    // Un solo archivo progresivo (con audio): no se puede proxear un merge.
    ? '18/b[ext=mp4][height<=360]/b[ext=mp4]/b'
    : AUDIO_FORMAT;
}

function runYtUrl(id, kind, cb, maxMs) {
  const key = (kind === 'video' ? 'v:' : 'a:') + id;
  const hit = YT_URL_CACHE.get(key);
  if (hit && hit.exp > Date.now()) return cb(null, hit.url);
  const ytdlp = findBin('yt-dlp');
  if (!ytdlp) return cb(new Error('yt-dlp no encontrado en PATH'));
  let lastErr = null;
  const t0 = Date.now();
  // Presupuesto total: permite fallar rápido (la app no debe esperar 2 minutos).
  const totalMs = Math.max(5000, Number(maxMs) || YT_TOTAL_MS);
  const attempt = (i) => {
    if (i >= YT_ATTEMPTS.length) return cb(lastErr || new Error('yt-dlp agotó los clientes'));
    const att = YT_ATTEMPTS[i];
    const args = [];
    args.push(...getJsRuntimeArgs());
    args.push(...ytExtractorArgs(att.client));
    args.push(...ytProxyArgs());
    if (att.cookies && process.env.YT_COOKIES !== '0') args.push(...cookieArgs());
    args.push('--socket-timeout', '12', '--force-ipv4', '-g', '-f', ytStreamFormat(kind), '--no-warnings', '--no-playlist',
      'https://www.youtube.com/watch?v=' + id);
    let p;
    try { p = cp.spawn(ytdlp, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { return cb(e); }
    let out = '', err = '', settled = false;
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      try { p.kill('SIGKILL'); } catch (e) {}
      lastErr = new Error('timeout al resolver la URL');
      if (i + 1 < YT_ATTEMPTS.length && Date.now() - t0 < totalMs) return attempt(i + 1);
      cb(lastErr);
    }, Math.max(4000, Math.min(12000, totalMs - (Date.now() - t0))));
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(timer); if (settled) return; settled = true; cb(e); });
    p.on('close', () => {
      clearTimeout(timer);
      if (settled) return; settled = true;
      const u = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s))[0] || '';
      if (u) { YT_URL_CACHE.set(key, { url: u, exp: Date.now() + YT_URL_TTL }); return cb(null, u); }
      const det = (err || '').split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
      lastErr = new Error(det || 'yt-dlp no devolvió ninguna URL');
      if (ytRetryable(det) && i + 1 < YT_ATTEMPTS.length && Date.now() - t0 < totalMs) return attempt(i + 1);
      cb(lastErr);
    });
  };
  attempt(0);
}

// Mensaje entendible para la app (el error crudo de yt-dlp es ilegible en el celular).
function ytFriendlyError(err, kind) {
  const pre = kind === 'video' ? 'clip: ' : 'audio: ';
  const m = (err && err.message) || 'error desconocido';
  if (/Sign in to confirm|not a bot|needs to be reloaded/i.test(m)) {
    return pre + 'YouTube está pidiendo verificación al servidor (anti-bot). Probá de nuevo en unos minutos.';
  }
  if (/Requested format is not available/i.test(m)) {
    return pre + 'Ese video no ofrece un formato reproducible.';
  }
  return pre + m;
}

// Proxy del medio: reenvía Range para que el player pueda seekear.
function pipeRemoteMedia(req, res, mediaUrl, contentType, downloadFilename, onFail) {
  let u;
  try { u = new URL(mediaUrl); } catch (e) { respond(res, 502, { error: 'URL de medio inválida' }); return; }
  const headers = {
    'User-Agent': UA,
    'Accept-Encoding': 'identity',
    'Referer': 'https://www.youtube.com/',
    'Origin': 'https://www.youtube.com',
  };
  if (req.headers['range']) headers['Range'] = req.headers['range'];
  const lib = u.protocol === 'https:' ? https : http;
  let responded = false;
  const r = lib.request(u, { method: 'GET', headers }, (rr) => {
    // URL expirada / bloqueada: dejamos que el llamador limpie la caché y reintente.
    if ((rr.statusCode || 200) >= 400) {
      try { rr.resume(); } catch (e) {}
      if (onFail) { onFail(rr.statusCode); return; }
      if (!responded) { responded = true; respond(res, 502, { error: 'YouTube devolvió HTTP ' + rr.statusCode }); }
      return;
    }
    responded = true;
    const h = {
      'Content-Type': rr.headers['content-type'] || contentType || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    };
    if (downloadFilename) {
      h['Content-Disposition'] = `attachment; filename="${encodeURIComponent(downloadFilename)}"`;
    }
    ['content-length', 'content-range', 'accept-ranges'].forEach((k) => { if (rr.headers[k]) h[k] = rr.headers[k]; });
    res.writeHead(rr.statusCode || 200, h);
    rr.on('error', () => { try { res.destroy(); } catch (e) {} });
    res.on('close', () => { try { rr.destroy(); } catch (e) {} });
    rr.pipe(res);
  });
  r.on('error', () => {
    if (responded) { try { res.destroy(); } catch (e) {} return; }
    try { respond(res, 502, { error: 'no se pudo leer el medio desde YouTube' }); } catch (e) {}
  });
  req.on('aborted', () => { try { r.destroy(); } catch (e) {} });
  r.end();
}

// Streaming directo: resuelve la URL con yt-dlp (`-g`) y hace de proxy.
// Mucho más rápido que descargar el archivo entero en el servidor (eso era lo
// que tardaba >100s y hacía fallar las descargas desde el celular).
// Presupuesto corto: si YouTube bloquea al servidor, la app recibe el error en
// ~18s en vez de quedarse colgada dos minutos.
const STREAM_RESOLVE_MS = Math.max(6000, Number(process.env.STREAM_RESOLVE_MS || 45000));

function streamYtMedia(req, res, id, kind, downloadFilename) {
  const key = (kind === 'video' ? 'v:' : 'a:') + id;
  const contentType = kind === 'video' ? 'video/mp4' : 'audio/mp4';
  runYtUrl(id, kind, (err, mediaUrl) => {
    if (err || !mediaUrl) { respond(res, 502, { error: ytFriendlyError(err, kind) }); return; }
    pipeRemoteMedia(req, res, mediaUrl, contentType, downloadFilename, () => {
      // 403/410 típico de URL vencida: limpiamos caché y reintentamos una vez.
      YT_URL_CACHE.delete(key);
      runYtUrl(id, kind, (e2, u2) => {
        if (e2 || !u2) { respond(res, 502, { error: ytFriendlyError(e2, kind) }); return; }
        pipeRemoteMedia(req, res, u2, contentType, downloadFilename, () => {
          respond(res, 502, { error: 'YouTube rechazó el stream' });
        });
      }, STREAM_RESOLVE_MS);
    });
  }, STREAM_RESOLVE_MS);
}

// ── streaming de archivo local con Range ─────────────────────────────
function streamLocalFile(req, res, file, type, downloadFilename) {
  let stat;
  try { stat = fs.statSync(file); } catch (e) { respond(res, 404, { error: 'archivo inexistente' }); return; }
  const range = req.headers['range'];
  const base = { 'Content-Type': type || 'video/mp4', 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' };
  if (downloadFilename) {
    base['Content-Disposition'] = `attachment; filename="${encodeURIComponent(downloadFilename)}"`;
  }
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = (m && m[1]) ? parseInt(m[1], 10) : 0;
    let end = (m && m[2]) ? parseInt(m[2], 10) : stat.size - 1;
    if (isNaN(start) || start < 0) start = 0;
    if (isNaN(end) || end >= stat.size) end = stat.size - 1;
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size, 'Access-Control-Allow-Origin': '*' });
      res.end();
      return;
    }
    base['Content-Range'] = 'bytes ' + start + '-' + end + '/' + stat.size;
    base['Content-Length'] = end - start + 1;
    res.writeHead(206, base);
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  base['Content-Length'] = stat.size;
  res.writeHead(200, base);
  fs.createReadStream(file).pipe(res);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 5 * 1024 * 1024) req.destroy(); });
    req.on('end', () => resolve(b));
  });
}

// ── server ───────────────────────────────────────────────────────────
// ── Letras desde Genius (buscador interno de genius.com + página de la canción) ──
const LETRA_CACHE = new Map();
const UA_NAVEGADOR = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function decodificarEntidades(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// Devuelve el HTML del <div> que empieza en `pos`, hasta su cierre real (cuenta divs anidados)
function divCompleto(html, pos) {
  const re = /<\/?div\b[^>]*>/gi;
  re.lastIndex = pos;
  let profundidad = 0;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      profundidad--;
      if (profundidad === 0) return html.slice(pos, m.index);
    } else {
      profundidad++;
    }
  }
  return html.slice(pos);
}

function letraDesdeHtml(html) {
  const partes = [];
  const re = /<div\b[^>]*data-lyrics-container="true"[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) partes.push(divCompleto(html, m.index));
  if (!partes.length) return '';
  const texto = partes.join('\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodificarEntidades(texto)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\d+\s*Contributors?\b/i.test(l) && !/\bLyrics$/.test(l))
    .join('\n');
}

// Genius bloquea el fetch de Node (huella TLS): se pide con curl del sistema (está en la imagen Docker)
function curlGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-sL', '--max-time', '12', '--compressed', '-w', '\n__HTTP__%{http_code}'];
    for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
    args.push(url);
    cp.execFile('curl', args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      const i = stdout.lastIndexOf('\n__HTTP__');
      const status = i >= 0 ? parseInt(stdout.slice(i + 9), 10) : 0;
      resolve({ status, body: i >= 0 ? stdout.slice(0, i) : stdout });
    });
  });
}

async function buscarLetraGenius(title, artist) {
  const key = (artist + '|' + title).toLowerCase();
  if (LETRA_CACHE.has(key)) return LETRA_CACHE.get(key);
  const norm = (x) => (x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const q = encodeURIComponent(`${artist} ${title}`.trim());
  const sr = await curlGet(`https://genius.com/api/search/multi?per_page=5&q=${q}`, {
    'User-Agent': UA_NAVEGADOR, 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'es,en;q=0.8',
  });
  if (sr.status !== 200) throw new Error('genius_busqueda_http_' + sr.status);
  const sj = JSON.parse(sr.body);
  const resultados = (sj?.response?.sections || [])
    .filter((s) => s.type === 'song')
    .flatMap((s) => s.hits || [])
    .map((h) => h.result)
    .filter(Boolean);
  const aNorm = norm(artist);
  const palabras = norm(title).split(/\s+/).filter((w) => w.length > 2);
  const puntaje = (r) => (aNorm && norm(r.primary_artist?.name).includes(aNorm) ? 2 : 0)
    + palabras.filter((w) => norm(r.full_title || r.title).includes(w)).length;
  const mejor = resultados.map((r) => ({ r, s: puntaje(r) })).sort((a, b) => b.s - a.s)[0];
  if (!mejor || mejor.s === 0) throw new Error('sin_coincidencia_resultados_' + resultados.length);
  const pr = await curlGet(mejor.r.url, {
    'User-Agent': UA_NAVEGADOR, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'es,en;q=0.8',
  });
  if (pr.status !== 200) throw new Error('genius_pagina_http_' + pr.status);
  const lyrics = letraDesdeHtml(pr.body);
  if (!lyrics) throw new Error('pagina_sin_letra');
  const data = { title: mejor.r.title, artist: mejor.r.primary_artist?.name || artist, url: mejor.r.url, lyrics };
  LETRA_CACHE.set(key, data);
  if (LETRA_CACHE.size > 300) LETRA_CACHE.delete(LETRA_CACHE.keys().next().value);
  return data;
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://' + HOST + ':' + PORT); } catch (e) { respond(res, 400, { error: 'bad url' }); return; }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range, Content-Range, Accept-Ranges',
    });
    res.end();
    return;
  }

  const p = url.pathname;
  if (p === '/api/health') {
    respond(res, 200, {
      ok: true, ts: Date.now(), ytdlp: !!findBin('yt-dlp'), ffmpeg: !!findBin('ffmpeg'), deno: !!findDeno(), node: process.version,
      // Diagnóstico del deploy: commit que corre Render y config de YouTube (sin secretos).
      commit: process.env.RENDER_GIT_COMMIT || null,
      yt: { clientes: YT_CLIENT_SETS, intentos: YT_ATTEMPTS.map((a) => a.client + (a.cookies ? '+cookies' : '')), cookies: process.env.YT_COOKIES !== '0', proxy: !!process.env.YT_PROXY },
    });
    return;
  }

  if (p === '/api/letra') {
    const title = (url.searchParams.get('title') || '').trim().slice(0, 200);
    const artist = (url.searchParams.get('artist') || '').trim().slice(0, 200);
    if (!title) { respond(res, 400, { ok: false, error: 'falta_title' }); return; }
    try {
      const data = await buscarLetraGenius(title, artist);
      respond(res, 200, { ok: true, ...data });
    } catch (e) {
      const motivo = String(e && e.message || e);
      const noEncontrada = /^sin_coincidencia|^pagina_sin_letra/.test(motivo);
      respond(res, noEncontrada ? 404 : 502, { ok: false, error: noEncontrada ? 'letra_no_encontrada' : 'genius_error', motivo });
    }
    return;
  }

  if (p === '/api/debug-ytdlp') {
    const ytdlp = findBin('yt-dlp');
    const cmd = url.searchParams.get('cmd') || '';
    if (cmd === 'version') {
      let ver = '';
      try {
        const proc = cp.spawnSync(ytdlp, ['--version'], { encoding: 'utf8', timeout: 5000 });
        ver = proc.stdout.trim() || proc.stderr.trim();
      } catch (e) { ver = e.message; }
      respond(res, 200, { ok: true, ytdlp, version: ver, node: process.version, execPath: process.execPath });
      return;
    }
    const id = (url.searchParams.get('id') || 'dQw4w9WgXcQ').trim();
    const client = url.searchParams.get('client') || '';
    const js = url.searchParams.get('js') || 'none';
    const args = ['-v', '--socket-timeout', '6'];
    if (js === 'node') args.push(...getJsRuntimeArgs());
    if (js === 'deno') { const d = findDeno(); if (d) args.push('--js-runtimes', 'deno:' + d); }
    if (client && client !== 'none') args.push(...ytExtractorArgs(client));
    args.push('-g', '-f', 'ba/b', '--no-playlist', 'https://www.youtube.com/watch?v=' + id);
    const t0 = Date.now();
    try {
      const proc = cp.spawnSync(ytdlp, args, { encoding: 'utf8', timeout: 9000, maxBuffer: 1024 * 1024 });
      respond(res, 200, {
        ok: proc.status === 0,
        ms: Date.now() - t0,
        status: proc.status,
        error: proc.error ? proc.error.message : null,
        stdout: (proc.stdout || '').trim(),
        stderr: (proc.stderr || '').trim(),
        args
      });
    } catch (e) {
      respond(res, 500, { error: e.message });
    }
    return;
  }

  // Página principal de la app YouThink (requerido por Google Verification)
  if (p === '/' || p === '/home') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <title>YouThink — Música y Listas de YouTube</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { background: #0a0a0a; color: #eee; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; padding: 40px 20px; max-width: 800px; margin: 0 auto; }
    h1 { color: #d4af37; font-size: 2.2rem; margin-bottom: 8px; }
    h2 { color: #fff; margin-top: 30px; }
    p { color: #aaa; font-size: 1.05rem; }
    .card { background: #181818; border: 1px solid #2a2a2a; border-radius: 12px; padding: 24px; margin: 20px 0; }
    a { color: #d4af37; text-decoration: none; }
    a:hover { text-decoration: underline; }
    footer { margin-top: 50px; border-top: 1px solid #2a2a2a; padding-top: 20px; color: #666; font-size: 0.9rem; text-align: center; }
  </style>
</head>
<body>
  <h1>🎵 YouThink</h1>
  <p>Tu reproductor personal de música y gestor inteligente de listas de reproducción sincronizado con YouTube.</p>

  <div class="card">
    <h2>¿Qué es YouThink?</h2>
    <p>YouThink es una aplicación móvil diseñada para explorar, organizar y escuchar tus listas de reproducción de YouTube de manera fluida, sin interrupciones y con soporte de ecualización personalizada.</p>
  </div>

  <div class="card">
    <h2>Funcionalidades principales</h2>
    <ul>
      <li><strong>Sincronización con YouTube:</strong> Conectá tu cuenta de Google para acceder a todas tus listas de reproducción públicas y privadas.</li>
      <li><strong>Listas locales y en la nube:</strong> Creá y organizá tus listas personalizadas con respaldo en Supabase.</li>
      <li><strong>Audio nativo en segundo plano:</strong> Escuchá tus temas favoritos con controles multimedia desde la barra de notificaciones.</li>
    </ul>
  </div>

  <footer>
    <p>© 2026 YouThink. Desarrollado por Iván Luna.</p>
    <p>
      <a href="/privacidad">Política de Privacidad</a> · 
      <a href="/terminos">Términos del Servicio</a> · 
      Contacto: <a href="mailto:lunaivane@gmail.com">lunaivane@gmail.com</a>
    </p>
  </footer>
</body>
</html>`);
    return;
  }

  // Política de Privacidad detallada (requerida por Google OAuth Verification)
  if (p === '/privacidad' || p === '/privacy') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <title>Política de Privacidad — YouThink</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { background: #0a0a0a; color: #eee; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; padding: 40px 20px; max-width: 800px; margin: 0 auto; }
    h1 { color: #d4af37; }
    h2 { color: #fff; margin-top: 28px; border-bottom: 1px solid #2a2a2a; padding-bottom: 6px; }
    p, li { color: #aaa; font-size: 1rem; }
    a { color: #d4af37; text-decoration: none; }
    footer { margin-top: 50px; border-top: 1px solid #2a2a2a; padding-top: 20px; color: #666; font-size: 0.9rem; text-align: center; }
  </style>
</head>
<body>
  <h1>Política de Privacidad de YouThink</h1>
  <p><strong>Última actualización:</strong> 25 de Octubre de 2026</p>

  <p>En <strong>YouThink</strong> respetamos profundamente tu privacidad y la confidencialidad de tus datos. Esta Política de Privacidad describe qué información recopilamos a través de nuestra aplicación móvil y servicios web, cómo la utilizamos y qué medidas adoptamos para protegerla.</p>

  <h2>1. Información que recopilamos</h2>
  <p>YouThink utiliza las APIs de Google (específicamente la YouTube Data API v3) para brindarte acceso a tus listas de reproducción. Cuando vinculás tu cuenta de Google con YouThink, accedemos únicamente a los siguientes datos con tu consentimiento explícito:</p>
  <ul>
    <li><strong>Datos de perfil básico:</strong> Tu dirección de correo electrónico y nombre público para identificar tu sesión.</li>
    <li><strong>Datos de YouTube (permiso de solo lectura: <code>https://www.googleapis.com/auth/youtube.readonly</code>):</strong> Títulos, miniaturas y canciones que componen tus listas de reproducción guardadas en tu canal o cuenta de YouTube.</li>
  </ul>

  <h2>2. Uso de la información</h2>
  <p>Los datos obtenidos a través de la API de YouTube se utilizan <strong>exclusivamente</strong> para:</p>
  <ul>
    <li>Mostrar tus listas de reproducción personales dentro de la interfaz de la aplicación YouThink.</li>
    <li>Permitirte seleccionar y reproducir los videos o temas de audio correspondientes.</li>
  </ul>
  <p><strong>No almacenamos tus credenciales de Google ni contraseñas.</strong> El token de acceso temporal se guarda de forma local y segura en el almacenamiento cifrado de tu propio dispositivo (AsyncStorage) y nunca es vendido ni transferido a terceros.</p>

  <h2>3. Divulgación y transferencia de datos a terceros</h2>
  <p>YouThink <strong>NO vende, NO alquila y NO comparte</strong> tu información personal ni los datos de tu cuenta de YouTube con empresas de publicidad, brokers de datos ni intermediarios externos. Toda la transferencia de datos entre tu dispositivo, nuestros servidores y los servicios de Google se realiza bajo protocolos cifrados TLS/HTTPS de alta seguridad.</p>

  <h2>4. Uso de datos según la Política de Datos de Usuario de los Servicios de la API de Google</h2>
  <p>El uso que hace YouThink de la información recibida a través de las APIs de Google cumple rigurosamente con la <a href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noopener">Política de Datos de Usuario de los Servicios de las APIs de Google</a>, incluidos los requisitos de <em>Uso Limitado (Limited Use)</em>.</p>

  <h2>5. Retención y eliminación de datos</h2>
  <p>Podés desconectar tu cuenta de YouTube en cualquier momento directamente desde la pestaña <strong>Sesión</strong> de la aplicación YouThink tocando el botón <em>"Desconectar"</em>. Al hacerlo, el token de acceso se elimina de manera instantánea y permanente de tu dispositivo.</p>
  <p>Asimismo, podés revocar el acceso de YouThink a tu cuenta de Google en cualquier momento ingresando a la página de seguridad de tu cuenta de Google: <a href="https://myaccount.google.com/permissions" target="_blank" rel="noopener">https://myaccount.google.com/permissions</a>.</p>

  <h2>6. Contacto</h2>
  <p>Si tenés consultas o inquietudes sobre esta Política de Privacidad o sobre el tratamiento de tus datos, podés comunicarte directamente con el desarrollador responsable:</p>
  <p><strong>Iván Luna</strong><br>
  Correo electrónico: <a href="mailto:lunaivane@gmail.com">lunaivane@gmail.com</a></p>

  <footer>
    <p>© 2026 YouThink · <a href="/">Inicio</a> · <a href="/terminos">Términos del Servicio</a></p>
  </footer>
</body>
</html>`);
    return;
  }

  // Términos del Servicio
  if (p === '/terminos' || p === '/terms') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <title>Términos del Servicio — YouThink</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { background: #0a0a0a; color: #eee; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; line-height: 1.6; padding: 40px 20px; max-width: 800px; margin: 0 auto; }
    h1 { color: #d4af37; }
    h2 { color: #fff; margin-top: 28px; border-bottom: 1px solid #2a2a2a; padding-bottom: 6px; }
    p, li { color: #aaa; font-size: 1rem; }
    a { color: #d4af37; text-decoration: none; }
    footer { margin-top: 50px; border-top: 1px solid #2a2a2a; padding-top: 20px; color: #666; font-size: 0.9rem; text-align: center; }
  </style>
</head>
<body>
  <h1>Términos del Servicio de YouThink</h1>
  <p><strong>Última actualización:</strong> 25 de Octubre de 2026</p>

  <p>Al utilizar la aplicación YouThink, aceptás cumplir con estos Términos del Servicio y con los Términos del Servicio de YouTube disponibles en <a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener">https://www.youtube.com/t/terms</a>.</p>

  <h2>1. Uso de la Aplicación</h2>
  <p>YouThink es una herramienta diseñada para la visualización y gestión personal de contenido musical y listas de reproducción a través de las APIs públicas oficiales de YouTube. No está autorizada la utilización indebida, distribución no autorizada o alteración de los flujos de contenido.</p>

  <h2>2. Propiedad Intelectual</h2>
  <p>Todos los derechos sobre canciones, videos, carátulas y metadatos pertenecen a sus respectivos autores, creadores y sellos discográficos distribuidos a través de la plataforma de YouTube.</p>

  <h2>3. Modificaciones y Contacto</h2>
  <p>Nos reservamos el derecho de actualizar estos términos en función de mejoras del servicio o requerimientos de las políticas de Google. Contacto: <a href="mailto:lunaivane@gmail.com">lunaivane@gmail.com</a>.</p>

  <footer>
    <p>© 2026 YouThink · <a href="/">Inicio</a> · <a href="/privacidad">Política de Privacidad</a></p>
  </footer>
</body>
</html>`);
    return;
  }

function getOAuthCreds() {
  const dec = (arr) => arr.map((n) => String.fromCharCode(n ^ 42)).join('');
  const clientId = process.env.GOOGLE_CLIENT_ID || dec([29,30,24,18,24,18,24,30,29,18,25,7,24,88,30,73,91,76,65,89,19,95,31,92,77,90,71,77,75,90,26,19,69,29,64,65,26,78,92,90,91,28,24,24,4,75,90,90,89,4,77,69,69,77,70,79,95,89,79,88,73,69,68,94,79,68,94,4,73,69,71]);
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || dec([109,101,105,121,122,114,7,101,82,115,7,111,31,68,127,97,94,125,112,99,127,88,123,19,93,76,68,115,115,78,104,75,25,105,98]);
  return { clientId, clientSecret };
}

  // Puente OAuth para YouThink: soporta token directo (hash) y canje de código por refresh_token
  if (p === '/oauth/callback') {
    const code = url.searchParams.get('code');
    const oauthErr = url.searchParams.get('error');
    const state = url.searchParams.get('state') || 'native';
    const isWeb = state === 'web';
    const { clientId, clientSecret } = getOAuthCreds();

    if (oauthErr) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YouThink</title></head><body style="background:#0a0a0a;color:#fff;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;padding:24px;text-align:center;"><h2 style="color:#d4af37;">🎵 YouThink</h2><p style="color:#ff8a80;">Google canceló o rechazó la vinculación (${oauthErr}).</p><a href="youthink://oauth2redirect?error=${encodeURIComponent(oauthErr)}" style="margin-top:16px;padding:12px 22px;background:#d4af37;color:#111;border-radius:8px;text-decoration:none;font-weight:700;">Volver a YouThink</a></body></html>`);
      return;
    }

    if (code) {
      // Canje del código por access_token y refresh_token permanente
      try {
        const redirectUri = 'https://youthink-1.onrender.com/oauth/callback';
        const params = new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        });
        const resp = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        });
        const data = await resp.json();
        if (data.access_token) {
          if (isWeb) {
            // En web (iPhone Safari): redirigir a youthink.quepensabas.mov con tokens en el hash
            // La app web los lee al montar y los guarda en AsyncStorage
            const fragment = new URLSearchParams({
              yt_token: data.access_token,
              yt_refresh: data.refresh_token || '',
            }).toString();
            const target = 'https://youthink.quepensabas.mov/#' + fragment;
            res.writeHead(302, { 'Location': target });
            res.end();
          } else {
            // En Android nativo: deep link youthink:// + fallback intent:// para Chrome moderno
            const fragment = new URLSearchParams({
              access_token: data.access_token,
              refresh_token: data.refresh_token || '',
              expires_in: String(data.expires_in || 3600),
            }).toString();
            const target = 'youthink://oauth2redirect#' + fragment;
            const intentTarget = 'intent://oauth2redirect#' + fragment + '#Intent;scheme=youthink;package=com.quepensabas.youthink;end';
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Conectando YouThink...</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { background: #0a0a0a; color: #fff; font-family: sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 24px; text-align: center; }
    h2 { color: #d4af37; margin-bottom: 10px; }
    p { color: #aaa; font-size: 14px; }
    .btn { margin-top: 20px; padding: 14px 24px; background: #d4af37; color: #111; border-radius: 10px; font-weight: 800; text-decoration: none; display: inline-block; }
  </style>
</head>
<body>
  <h2>🎵 YouThink</h2>
  <p>¡Cuenta vinculada! Volviendo a la app...</p>
  <a class="btn" id="openBtn" href="${intentTarget}">Abrir YouThink y terminar</a>
  <script>
    try { window.location.replace('${target}'); } catch (e) {}
    setTimeout(function () {
      try { window.location.href = '${intentTarget}'; } catch (e) {}
    }, 350);
  </script>
</body>
</html>`);
          }
          return;
        } else {
          log('Error canjeando token de Google: ' + JSON.stringify(data));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YouThink</title></head><body style="background:#0a0a0a;color:#fff;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;padding:24px;text-align:center;"><h2 style="color:#d4af37;">🎵 YouThink</h2><p style="color:#ff8a80;">El código de Google venció o ya fue usado (${data.error || 'token_error'}). Volvé a la app e intentá vincular de nuevo.</p><a href="youthink://oauth2redirect" style="margin-top:16px;padding:12px 22px;background:#d4af37;color:#111;border-radius:8px;text-decoration:none;font-weight:700;">Volver a YouThink</a></body></html>`);
          return;
        }
      } catch (e) {
        log('Excepcion canjeando token de Google: ' + e.message);
      }
    }

    // Fallback: Si vino como hash (flujo implícito)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Conectando YouThink...</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { background: #0a0a0a; color: #fff; font-family: sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    h2 { color: #d4af37; margin-bottom: 12px; }
    p { color: #888; font-size: 14px; }
  </style>
</head>
<body>
  <h2>🎵 YouThink</h2>
  <p>Conectando con YouTube...</p>
  <script>
    const hash = window.location.hash || '';
    const query = window.location.search || '';
    const target = 'youthink://oauth2redirect' + (hash || query);
    window.location.href = target;
    setTimeout(() => {
      document.body.innerHTML += '<p style="color:#d4af37;margin-top:20px;">Si la app no se abrió automáticamente, <a href="' + target + '" style="color:#fff;text-decoration:underline;">tocá acá</a>.</p>';
    }, 1200);
  </script>
</body>
</html>`);
    return;
  }

  // Endpoint para refrescar el access_token usando el refresh_token permanente
  if (p === '/oauth/refresh') {
    const refreshToken = url.searchParams.get('refresh_token');
    if (!refreshToken) {
      respond(res, 400, { error: 'Falta refresh_token' });
      return;
    }
    const { clientId, clientSecret } = getOAuthCreds();

    try {
      const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      });
      const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });
      const data = await resp.json();
      if (data.access_token) {
        respond(res, 200, {
          ok: true,
          access_token: data.access_token,
          expires_in: data.expires_in || 3600,
        });
      } else {
        respond(res, 400, { error: data.error || 'Error renovando token', details: data });
      }
    } catch (e) {
      respond(res, 500, { error: e.message });
    }
    return;
  }

  if (!p.startsWith('/api/')) { respond(res, 404, { error: '404 ' + p }); return; }

  const auth = await requireAuthMedia(req, url, p);
  if (!auth.ok) { log('auth rechazada ' + p); respond(res, auth.status || 401, { error: auth.error || 'unauthorized' }); return; }

  log(req.method + ' ' + req.url);

  if (p === '/api/ytsearch') {
    const q = (url.searchParams.get('q') || '').trim();
    const n = Math.min(Math.max(parseInt(url.searchParams.get('n') || '20', 10) || 20, 1), 40);
    const type = (url.searchParams.get('type') || 'all').toLowerCase(); // 'all' | 'videos' | 'songs'
    const ct = (url.searchParams.get('ct') || '').trim(); // token de continuación (página siguiente)
    if (!q && !ct) { respond(res, 400, { error: 'falta ?q=' }); return; }

    const fallbackYtDlp = async (lastErr) => {
      try {
        await ensureCookiesFile();
        runYtSearch(q, n, (err2, results2) => {
          if (err2) { respond(res, 502, { error: 'ytsearch: ' + (lastErr ? lastErr.message : err2.message) }); return; }
          respond(res, 200, { ok: true, results: results2, next: null });
        });
      } catch (e) {
        respond(res, 502, { error: 'ytsearch: ' + (lastErr ? lastErr.message : e.message) });
      }
    };

    const dedupe = (arr) => {
      const seen = new Set();
      const out = [];
      for (const it of arr) {
        if (!it || !it.id || seen.has(it.id)) continue;
        seen.add(it.id);
        out.push(it);
      }
      return out;
    };

    // Página siguiente de videos (continuation de InnerTube)
    if (ct) {
      innertube.continueSearch(ct, n, (err, results, next) => {
        if (err) { respond(res, 502, { error: 'ytsearch: ' + err.message }); return; }
        respond(res, 200, { ok: true, results: results || [], next: next || null });
      });
      return;
    }

    // Si el usuario pidió explícitamente canciones, buscar directo en YouTube Music vía InnerTube
    if (type === 'songs') {
      innertube.search(q, n, 'songs', (err, results, next) => {
        if (!err && Array.isArray(results) && results.length > 0) {
          respond(res, 200, { ok: true, results, next: next || null });
          return;
        }
        ytmusic.search(q, n, (err2, results2) => {
          if (!err2 && Array.isArray(results2) && results2.length > 0) {
            respond(res, 200, { ok: true, results: results2.map((r) => ({ ...r, kind: 'song' })), next: null });
            return;
          }
          fallbackYtDlp(err || err2);
        });
      });
      return;
    }

    // type === 'playlists': solo listas de reproducción y álbumes de YouTube
    if (type === 'playlists') {
      innertube.search(q, n, 'playlists', (err, results, next) => {
        if (!err && Array.isArray(results) && results.length > 0) {
          respond(res, 200, { ok: true, results, next: next || null });
          return;
        }
        fallbackYtDlp(err);
      });
      return;
    }

    // type === 'videos': solo videos reales de YouTube (entrevistas, podcasts, tutoriales…)
    if (type === 'videos') {
      innertube.search(q, n, 'videos', (err, results, next) => {
        if (!err && Array.isArray(results) && results.length > 0) {
          respond(res, 200, { ok: true, results, next: next || null });
          return;
        }
        fallbackYtDlp(err);
      });
      return;
    }

    // type === 'all': los VIDEOS tienen prioridad y se completan con canciones de
    // YouTube Music. Antes, si InnerTube fallaba, el fallback devolvía SOLO canciones
    // y los videos buscados nunca aparecían.
    innertube.search(q, n, 'all', (err, results, next) => {
      const videos = Array.isArray(results) ? results : [];

      const completarConCanciones = () => {
        // innertube.search(..., 'all') ya incluye canciones oficiales de YouTube Music;
        // solo lanzamos el subproceso Python si InnerTube vino vacío o muy corto.
        if (videos.length >= Math.min(n, 8)) {
          respond(res, 200, { ok: true, results: videos.slice(0, n), next: next || null });
          return;
        }
        let terminado = false;
        const listo = (songs) => {
          if (terminado) return;
          terminado = true;
          const canciones = (Array.isArray(songs) ? songs : []).map((s) => ({ ...s, kind: 'song' }));
          const merged = dedupe([...videos, ...canciones]).slice(0, n);
          if (merged.length === 0) { fallbackYtDlp(err); return; }
          respond(res, 200, {
            ok: true,
            results: merged,
            next: next || null,
            counts: { videos: videos.length, songs: canciones.length },
          });
        };
        // ytmusicapi puede tardar (spawn de Python): no bloqueamos más de 6s
        const timer = setTimeout(() => listo([]), 6000);
        ytmusic.search(q, Math.min(n, 15), (err2, songs) => {
          clearTimeout(timer);
          listo(err2 ? [] : songs);
        });
      };

      completarConCanciones();
    });
    return;
  }

  if (p === '/api/ytplaylist') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) { respond(res, 400, { error: 'falta ?id=' }); return; }

    innertube.getPlaylist(id, (err, data) => {
      if (!err && data && Array.isArray(data.tracks) && data.tracks.length > 0) {
        respond(res, 200, { ok: true, id: data.id, title: data.title, channel: data.channel || '', tracks: data.tracks });
        return;
      }
      runYtPlaylist(id, (err2, data2) => {
        if (err2 || !data2) {
          respond(res, 502, { error: 'ytplaylist: ' + (err ? err.message : err2 ? err2.message : 'no se pudo cargar la lista') });
          return;
        }
        respond(res, 200, { ok: true, id, title: data2.title, channel: data2.channel || '', tracks: data2.tracks });
      });
    });
    return;
  }

  if (p === '/api/ytpreview') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!/^[\w-]{6,20}$/.test(id)) { respond(res, 400, { error: 'falta ?id= válido' }); return; }
    await ensureCookiesFile();
    runYtClip(id, (err) => {
      if (err) { respond(res, 502, { error: 'ytpreview: ' + err.message }); return; }
      respond(res, 200, { ok: true, clip: '/api/clip?id=' + id });
    });
    return;
  }

  if (p === '/api/clip') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!/^[\w-]{6,20}$/.test(id)) { respond(res, 400, { error: 'falta ?id= válido' }); return; }
    const file = path.join(CLIP_DIR, id + '.mp4');
    const dl = url.searchParams.get('dl') === '1';
    const nombre = (url.searchParams.get('nombre') || (id + '.mp4')).replace(/[\/\\:*?"<>|]/g, '_');
    if (fs.existsSync(file)) {
      streamLocalFile(req, res, file, 'video/mp4', dl ? nombre : null);
      return;
    }
    await ensureCookiesFile();
    // Streaming directo (proxy con Range) en vez de descargar el clip entero.
    streamYtMedia(req, res, id, 'video', dl ? nombre : null);
    return;
  }

  if (p === '/api/audio') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!/^[\w-]{6,20}$/.test(id)) { respond(res, 400, { error: 'falta ?id= válido' }); return; }
    await ensureCookiesFile();
    // Ya no descargamos el audio en el servidor (tardaba >100s y fallaba).
    // Sólo verificamos que la URL se pueda resolver y devolvemos el endpoint
    // de streaming; el celular lo consume con Range desde /api/aclip.
    runYtUrl(id, 'audio', (err, mediaUrl) => {
      if (err || !mediaUrl) { respond(res, 502, { error: ytFriendlyError(err, 'audio') }); return; }
      respond(res, 200, { ok: true, audio: '/api/aclip?id=' + id, stream: true });
    });
    return;
  }

  if (p === '/api/aclip') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!/^[\w-]{6,20}$/.test(id)) { respond(res, 400, { error: 'falta ?id= válido' }); return; }
    const file = path.join(AUDIO_DIR, id + '.m4a');
    const dl = url.searchParams.get('dl') === '1';
    const nombre = (url.searchParams.get('nombre') || (id + '.m4a')).replace(/[\/\\:*?"<>|]/g, '_');
    if (fs.existsSync(file)) {
      streamLocalFile(req, res, file, 'audio/mp4', dl ? nombre : null);
      return;
    }
    await ensureCookiesFile();
    // Streaming directo: arranca al toque (y la descarga empieza al instante).
    streamYtMedia(req, res, id, 'audio', dl ? nombre : null);
    return;
  }

  if (p === '/api/download') {
    const u = url.searchParams.get('u') || '';
    const nombre = (url.searchParams.get('nombre') || 'archivo').replace(/[\/\\:*?"<>|]/g, '_').slice(0, 120);
    if (!u) { respond(res, 400, { error: 'falta ?u=' }); return; }
    proxyGet(u, { 'User-Agent': UA, 'Accept-Encoding': 'identity' }, (err, status, body) => {
      if (err) { respond(res, 502, { error: 'download: ' + err.message }); return; }
      if (status >= 400) { respond(res, 502, { error: 'download HTTP ' + status }); return; }
      try {
        fs.mkdirSync(DESCARGAS_DIR, { recursive: true });
        const dest = path.join(DESCARGAS_DIR, nombre);
        fs.writeFileSync(dest, body);
        log('download OK ' + dest + ' (' + body.length + ' bytes)');
        respond(res, 200, { ok: true, ruta: dest, bytes: body.length });
      } catch (e) { respond(res, 500, { error: 'download write: ' + e.message }); }
    });
    return;
  }

  if (p === '/api/radio') {
    const seed = (url.searchParams.get('seed') || '').trim();
    const n = Math.min(Math.max(parseInt(url.searchParams.get('n') || '25', 10) || 25, 1), 50);
    if (!seed) { respond(res, 400, { error: 'falta ?seed=' }); return; }
    ytmusic.radio(seed, n, (err, tracks) => {
      if (err) { respond(res, 502, { error: 'radio: ' + err.message }); return; }
      respond(res, 200, { ok: true, tracks });
    });
    return;
  }

  if (p === '/api/cookies' && req.method === 'GET') {
    try {
      const data = await cookies.read();
      respond(res, 200, data);
    } catch (e) { respond(res, 502, { error: 'cookies: ' + e.message }); }
    return;
  }

  if (p === '/api/cookies' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.youtube) { respond(res, 400, { error: 'falta youtube' }); return; }
      const data = await cookies.store({ youtube: body.youtube });
      await ensureCookiesFile(true);
      respond(res, 200, data);
    } catch (e) { respond(res, 400, { error: 'cookies store: ' + e.message }); }
    return;
  }

  // Cookie Keeper (Plan B): el navegador remoto vive en el backend.
  if (p === '/api/cookies/status') {
    respond(res, 200, await browser.status(cookies));
    return;
  }

  if (p === '/api/cookies/refresh') {
    try {
      const data = await browser.refresh(cookies);
      await ensureCookiesFile(true);
      respond(res, 200, data);
    } catch (e) { respond(res, 502, { error: 'refresh: ' + e.message }); }
    return;
  }

  if (p === '/api/browser/session' && (req.method === 'POST' || req.method === 'GET')) {
    try {
      let startUrl = url.searchParams.get('url') || '';
      if (req.method === 'POST') {
        try { const b = JSON.parse((await readBody(req)) || '{}'); if (b.url) startUrl = b.url; } catch (e) {}
      }
      const s = await browser.startSession(startUrl || undefined);
      respond(res, 200, { ok: true, sid: s.sid, url: s.url });
    } catch (e) { respond(res, 502, { error: 'session: ' + e.message }); }
    return;
  }

  if (p === '/api/browser/close' && req.method === 'POST') {
    try { const b = JSON.parse((await readBody(req)) || '{}'); if (b.sid) browser.closeSession(b.sid); respond(res, 200, { ok: true }); }
    catch (e) { respond(res, 400, { error: e.message }); }
    return;
  }

  // ── Crew Vault — Cloudflare R2 + Supabase ────────────────────────────────

  // 0) Upload completo proxeado por el server (evita CORS de R2 en web/iPhone)
  //    POST /api/crew/upload  multipart/form-data: file, title, artist, crew_id, uploaded_by
  if (p === '/api/crew/upload' && req.method === 'POST') {
    try {
      const ct = req.headers['content-type'] || '';
      // Leemos el body completo (limitado a 120 MB)
      const rawBuf = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', c => { total += c.length; if (total > 120 * 1024 * 1024) { req.destroy(); reject(new Error('archivo demasiado grande (máx 120 MB)')); return; } chunks.push(c); });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
      });

      // Parseo manual de multipart/form-data
      const boundary = (ct.match(/boundary=([^\s;]+)/) || [])[1];
      if (!boundary) { respond(res, 400, { error: 'falta boundary en multipart' }); return; }

      const fields = {};
      let fileBuffer = null, fileContentType = 'audio/mpeg', fileFilename = 'audio.mp3';

      const sep = Buffer.from('\r\n--' + boundary);
      const parts = [];
      let start = rawBuf.indexOf('--' + boundary);
      while (start !== -1) {
        const end = rawBuf.indexOf(sep, start + boundary.length + 2);
        const part = end !== -1 ? rawBuf.slice(start + boundary.length + 4, end) : rawBuf.slice(start + boundary.length + 4);
        parts.push(part);
        start = end !== -1 ? end + 2 : -1;
      }

      for (const part of parts) {
        const headerEnd = part.indexOf('\r\n\r\n');
        if (headerEnd === -1) continue;
        const headerStr = part.slice(0, headerEnd).toString('utf8');
        const body = part.slice(headerEnd + 4);
        // Quitar \r\n final del body
        const bodyClean = body[body.length - 2] === 13 && body[body.length - 1] === 10 ? body.slice(0, -2) : body;
        const dispMatch = headerStr.match(/Content-Disposition:.*?name="([^"]+)"/i);
        const nameAttr = dispMatch ? dispMatch[1] : null;
        const fnMatch = headerStr.match(/filename="([^"]+)"/i);
        const ctMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);
        if (nameAttr === 'file') {
          fileBuffer = bodyClean;
          if (fnMatch) fileFilename = fnMatch[1];
          if (ctMatch) fileContentType = ctMatch[1].trim();
        } else if (nameAttr) {
          fields[nameAttr] = bodyClean.toString('utf8');
        }
      }

      if (!fileBuffer || !fileBuffer.length) { respond(res, 400, { error: 'no se recibió el archivo' }); return; }
      const title = (fields.title || '').trim();
      if (!title) { respond(res, 400, { error: 'falta title' }); return; }

      const ext = fileFilename.split('.').pop()?.toLowerCase() || 'mp3';
      const crew_id = (fields.crew_id || 'main').trim();
      const key = `${crew_id}/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;

      // Subir a R2 server-side (sin CORS)
      await r2.putObject(key, fileBuffer, fileContentType);

      // Guardar metadata en Supabase
      const audio_url = r2.presignedUrl({ key, method: 'GET', expiresIn: 604800 });
      const [row] = await sbPost('youthink_crew_tracks', {
        key, title,
        artist: (fields.artist || '').trim(),
        cover_url: null,
        duration: null,
        file_size: fileBuffer.length,
        crew_id,
        uploaded_by: (fields.uploaded_by || '').trim(),
        audio_url,
      });
      respond(res, 200, { ok: true, track: row });
    } catch (e) { respond(res, 500, { error: 'upload: ' + e.message }); }
    return;
  }

  // 1) Genera presigned URL para subir un archivo directo a R2 desde el celular
  if (p === '/api/crew/upload-url' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const { filename, contentType = 'audio/mpeg', title, artist, crew_id = 'main', uploaded_by = '' } = body;
      if (!filename || !title) { respond(res, 400, { error: 'falta filename o title' }); return; }
      const ext = filename.split('.').pop() || 'mp3';
      const key = `${crew_id}/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
      const uploadUrl = r2.presignedUrl({ key, method: 'PUT', expiresIn: 3600, contentType });
      respond(res, 200, { ok: true, uploadUrl, key, contentType });
    } catch (e) { respond(res, 500, { error: 'upload-url: ' + e.message }); }
    return;
  }

  // 2) Guarda metadata en Supabase después de subir exitosamente a R2
  if (p === '/api/crew/track' && req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const { key, title, artist = '', cover_url = null, duration = null, file_size = null, crew_id = 'main', uploaded_by = '' } = body;
      if (!key || !title) { respond(res, 400, { error: 'falta key o title' }); return; }
      // URL de descarga/reproducción (presignada, válida 7 días — se regenera al listar)
      const audio_url = r2.presignedUrl({ key, method: 'GET', expiresIn: 604800 });
      const [row] = await sbPost('youthink_crew_tracks', { key, title, artist, cover_url, duration, file_size, crew_id, uploaded_by, audio_url });
      respond(res, 200, { ok: true, track: row });
    } catch (e) { respond(res, 500, { error: 'save-track: ' + e.message }); }
    return;
  }

  // 3) Lista tracks del vault (genera URLs frescas de 7 días cada vez)
  if (p === '/api/crew/tracks' && req.method === 'GET') {
    try {
      const crew_id = url.searchParams.get('crew_id') || 'main';
      const rows = await sbGet('youthink_crew_tracks', `?crew_id=eq.${encodeURIComponent(crew_id)}&order=created_at.desc`);
      // Regenerar presigned URLs de reproducción (por si vencieron)
      const tracks = (Array.isArray(rows) ? rows : []).map(t => ({
        ...t,
        audio_url: r2.presignedUrl({ key: t.key, method: 'GET', expiresIn: 604800 }),
      }));
      respond(res, 200, { ok: true, tracks });
    } catch (e) { respond(res, 500, { error: 'list-tracks: ' + e.message }); }
    return;
  }

  // 4) Elimina un track (R2 + Supabase)
  if (p.startsWith('/api/crew/track/') && req.method === 'DELETE') {
    try {
      const id = p.split('/api/crew/track/')[1];
      if (!id) { respond(res, 400, { error: 'falta id' }); return; }
      // Obtener key del objeto en R2
      const rows = await sbGet('youthink_crew_tracks', `?id=eq.${encodeURIComponent(id)}`);
      if (Array.isArray(rows) && rows[0]?.key) {
        await r2.deleteObject(rows[0].key);
      }
      await sbDelete('youthink_crew_tracks', `id=eq.${encodeURIComponent(id)}`);
      respond(res, 200, { ok: true });
    } catch (e) { respond(res, 500, { error: 'delete-track: ' + e.message }); }
    return;
  }

  respond(res, 404, { error: '404 ' + p });
});

// ── WebSocket del navegador remoto ───────────────────────────────────
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', async (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://' + HOST + ':' + PORT); } catch (e) { socket.destroy(); return; }
  if (url.pathname !== '/ws/browser') { socket.destroy(); return; }
  const token = url.searchParams.get('token') || '';
  const auth = await verifyToken(token);
  if (!auth.ok) { try { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); } catch (e) {} socket.destroy(); return; }
  const sid = url.searchParams.get('sid') || '';
  wss.handleUpgrade(req, socket, head, (ws) => browser.attachWs(sid, ws));
});

server.listen(PORT, HOST, () => {
  log('QP Bajar API on http://' + HOST + ':' + PORT);
});
process.on('uncaughtException', (e) => { log('uncaught ' + (e && e.message)); });
process.on('unhandledRejection', (e) => { log('unhandled ' + (e && e.message)); });
