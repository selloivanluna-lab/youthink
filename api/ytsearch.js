'use strict';

// Función serverless rápida en Vercel para búsqueda (evita cold-start de Render).
const https = require('https');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const FILTER_VIDEOS = 'EgIQAQ%3D%3D';
const FILTER_PLAYLISTS = 'EgIQAw%3D%3D';
const FILTER_SONGS = 'EgWKAQIIAWoKEAUQAxAEEAkQFA%3D%3D';

function parseDuration(t) {
  if (!t || typeof t !== 'string') return 0;
  const p = t.trim().split(':').map((n) => parseInt(n, 10) || 0);
  if (p.length === 2) return p[0] * 60 + p[1];
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  return 0;
}

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (typeof node.content === 'string') return node.content;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || '').join('');
  return '';
}

function firstImageUrl(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 10) return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const r = firstImageUrl(n, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (Array.isArray(node.sources)) {
    const urls = node.sources.map((s) => s && s.url).filter(Boolean);
    if (urls.length) return urls[urls.length - 1];
  }
  if (Array.isArray(node.thumbnails)) {
    const urls = node.thumbnails.map((s) => s && s.url).filter(Boolean);
    if (urls.length) return urls[urls.length - 1];
  }
  for (const k of Object.keys(node)) {
    const r = firstImageUrl(node[k], depth + 1);
    if (r) return r;
  }
  return null;
}

function postJson(host, path, payload, timeoutMs = 6500) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = https.request(
      {
        hostname: host,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          'User-Agent': UA,
          'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
          Origin: 'https://' + host,
          Referer: 'https://' + host + '/',
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      }
    );
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function collectVideos(node, out, seen, limit, depth = 0) {
  if (!node || typeof node !== 'object' || out.length >= limit || depth > 24) return;
  if (Array.isArray(node)) {
    for (const n of node) { if (out.length >= limit) return; collectVideos(n, out, seen, limit, depth + 1); }
    return;
  }
  const vr = node.videoRenderer || node.compactVideoRenderer || node.gridVideoRenderer;
  if (vr && vr.videoId && !seen.has(vr.videoId)) {
    seen.add(vr.videoId);
    const durText = vr.lengthText?.simpleText || textOf(vr.lengthText);
    const dur = parseDuration(durText);
    const title = textOf(vr.title) || '(sin título)';
    const thumbs = vr.thumbnail?.thumbnails || [];
    out.push({
      id: vr.videoId,
      title,
      channel: textOf(vr.ownerText) || textOf(vr.longBylineText) || textOf(vr.shortBylineText) || '',
      duration: dur,
      thumb: thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${vr.videoId}/mqdefault.jpg`,
      url: 'https://www.youtube.com/watch?v=' + vr.videoId,
      kind: 'video',
      live: false,
      views: textOf(vr.viewCountText) || textOf(vr.shortViewCountText),
    });
  }
  const pr = node.playlistRenderer || node.compactPlaylistRenderer || node.gridPlaylistRenderer;
  if (pr && out.length < limit && pr.playlistId && !seen.has(pr.playlistId)) {
    seen.add(pr.playlistId);
    const title = textOf(pr.title) || '(sin título)';
    const firstVid = pr.navigationEndpoint?.watchEndpoint?.videoId;
    const isAlbum = pr.playlistId.startsWith('OLAK') || /álbum|album/i.test(title);
    out.push({
      id: pr.playlistId,
      title,
      channel: textOf(pr.shortBylineText || pr.ownerText) || '',
      duration: 0,
      itemCountText: textOf(pr.videoCountText || pr.videoCountShortText) || 'Lista',
      firstVideoId: firstVid || undefined,
      thumb: pr.thumbnails?.[0]?.thumbnails?.slice(-1)?.[0]?.url || (firstVid ? `https://i.ytimg.com/vi/${firstVid}/mqdefault.jpg` : ''),
      url: 'https://www.youtube.com/playlist?list=' + pr.playlistId,
      kind: isAlbum ? 'album' : 'playlist',
      live: false,
    });
  }
  const lockup = node.lockupViewModel;
  if (lockup && out.length < limit) {
    const tipo = String(lockup.contentType || '');
    const meta = lockup?.metadata?.lockupMetadataViewModel;
    const title = textOf(meta?.title) || '(sin título)';
    const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
    const partes = [];
    for (const row of rows) {
      for (const part of row?.metadataParts || []) {
        const t = textOf(part?.text);
        if (t) partes.push(t);
      }
    }
    const esPlaylist = tipo === 'LOCKUP_CONTENT_TYPE_PLAYLIST' || tipo === 'LOCKUP_CONTENT_TYPE_ALBUM' || /^((PL|OLAK|RD|UU|FL)[\w-]{10,})$/.test(String(lockup.contentId || ''));
    if (esPlaylist) {
      const plId = String(lockup.contentId || '');
      if (plId && !seen.has(plId)) {
        seen.add(plId);
        const watchId = lockup?.itemPlayback?.inlinePlayerData?.onSelect?.innertubeCommand?.watchEndpoint?.videoId || lockup?.onTap?.innertubeCommand?.watchEndpoint?.videoId || '';
        const isAlbum = plId.startsWith('OLAK') || /álbum|album/i.test(title);
        out.push({
          id: plId,
          title,
          channel: partes.find((p) => !/\d+\s*(videos?|temas?|canciones?)/i.test(p)) || '',
          duration: 0,
          itemCountText: partes.find((p) => /\d+\s*(videos?|temas?|canciones?)/i.test(p)) || 'Lista',
          firstVideoId: watchId || undefined,
          thumb: firstImageUrl(lockup.contentImage) || (watchId ? `https://i.ytimg.com/vi/${watchId}/mqdefault.jpg` : ''),
          url: 'https://www.youtube.com/playlist?list=' + plId,
          kind: isAlbum ? 'album' : 'playlist',
          live: false,
        });
      }
    } else {
      const watchId = lockup?.itemPlayback?.inlinePlayerData?.onSelect?.innertubeCommand?.watchEndpoint?.videoId || lockup?.onTap?.innertubeCommand?.watchEndpoint?.videoId || '';
      const id = (tipo === 'LOCKUP_CONTENT_TYPE_VIDEO' || (!tipo && /^[\w-]{11}$/.test(String(lockup.contentId || '')))) ? (watchId || String(lockup.contentId || '')) : '';
      if (/^[\w-]{11}$/.test(id) && !seen.has(id)) {
        seen.add(id);
        const durText = partes.find((p) => /^\d+(:\d+)+$/.test(p)) || '';
        out.push({
          id,
          title,
          channel: partes.find((p) => !/^\d+(:\d+)+$/.test(p) && !/visualizaci|views|hace /i.test(p)) || '',
          duration: parseDuration(durText),
          thumb: firstImageUrl(lockup.contentImage) || `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
          url: 'https://www.youtube.com/watch?v=' + id,
          kind: 'video',
          live: false,
        });
      }
    }
  }
  for (const k of Object.keys(node)) {
    if (out.length >= limit) return;
    if (k === 'videoRenderer' || k === 'compactVideoRenderer' || k === 'gridVideoRenderer' || k === 'lockupViewModel' || k === 'playlistRenderer') continue;
    collectVideos(node[k], out, seen, limit, depth + 1);
  }
}

function findContinuation(json) {
  let found = null;
  const walk = (n, d = 0) => {
    if (found || !n || typeof n !== 'object' || d > 18) return;
    if (Array.isArray(n)) { for (const x of n) walk(x, d + 1); return; }
    const cir = n.continuationItemRenderer;
    if (cir) {
      found = cir?.continuationEndpoint?.continuationCommand?.token || cir?.button?.buttonRenderer?.command?.continuationCommand?.token || null;
      if (found) return;
    }
    for (const k of Object.keys(n)) walk(n[k], d + 1);
  };
  walk(json?.contents || json?.onResponseReceivedCommands, 0);
  return found;
}

async function searchMusic(query, limit) {
  const json = await postJson('music.youtube.com', '/youtubei/v1/search?prettyPrint=false', {
    context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20260101.01.00', hl: 'es', gl: 'AR' } },
    query,
    params: FILTER_SONGS,
  });
  const results = [];
  const seen = new Set();
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || results.length >= limit || depth > 20) return;
    if (Array.isArray(node)) { for (const n of node) walk(n, depth + 1); return; }
    const it = node.musicResponsiveListItemRenderer;
    if (it) {
      const vid = it.playlistItemData?.videoId || it.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId || it.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId;
      const title = it.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
      const canal = it.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
      const thumbs = it.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
      if (vid && title && !seen.has(vid)) {
        seen.add(vid);
        let durText = '';
        for (const r of (it.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs || []).concat(it.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [])) {
          const txt = String(r?.text || '').trim();
          if (/^\d+(:\d+)+$/.test(txt)) { durText = txt; break; }
        }
        results.push({
          id: vid, title, channel: canal || '', duration: parseDuration(durText),
          thumb: thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`,
          url: 'https://www.youtube.com/watch?v=' + vid, kind: 'song', live: false,
        });
      }
    }
    for (const k of Object.keys(node)) walk(node[k], depth + 1);
  };
  walk(json);
  return results;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const q = String(req.query.q || '').trim();
  const n = Math.min(Math.max(parseInt(req.query.n || '20', 10) || 20, 1), 40);
  const type = String(req.query.type || 'all').toLowerCase();
  const ct = String(req.query.ct || '').trim();

  if (!q && !ct) return res.status(400).json({ ok: false, error: 'falta ?q=' });

  try {
    if (ct) {
      const json = await postJson('www.youtube.com', '/youtubei/v1/search?prettyPrint=false', {
        context: { client: { clientName: 'WEB', clientVersion: '2.20260101.00.00', hl: 'es', gl: 'AR' } },
        continuation: ct,
      });
      const results = [];
      const seen = new Set();
      collectVideos(json?.contents || json?.onResponseReceivedCommands, results, seen, n);
      res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
      return res.status(200).json({ ok: true, results, next: findContinuation(json) });
    }

    if (type === 'songs') {
      const songs = await searchMusic(q, n);
      res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
      return res.status(200).json({ ok: true, results: songs, next: null });
    }

    const webBody = {
      context: { client: { clientName: 'WEB', clientVersion: '2.20260101.00.00', hl: 'es', gl: 'AR' } },
      query: q,
    };
    if (type === 'videos') webBody.params = FILTER_VIDEOS;
    else if (type === 'playlists') webBody.params = FILTER_PLAYLISTS;

    if (type === 'all') {
      const [webJson, songs] = await Promise.all([
        postJson('www.youtube.com', '/youtubei/v1/search?prettyPrint=false', webBody).catch(() => null),
        searchMusic(q, Math.min(n, 12)).catch(() => []),
      ]);
      const webResults = [];
      const seenWeb = new Set();
      if (webJson) collectVideos(webJson.contents, webResults, seenWeb, n);
      const seen = new Set();
      const merged = [];
      for (const s of songs.slice(0, 5)) if (!seen.has(s.id)) { seen.add(s.id); merged.push(s); }
      for (const r of webResults) if (!seen.has(r.id)) { seen.add(r.id); merged.push(r); }
      for (const s of songs.slice(5)) if (!seen.has(s.id)) { seen.add(s.id); merged.push(s); }
      res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
      return res.status(200).json({ ok: merged.length > 0, results: merged.slice(0, n), next: webJson ? findContinuation(webJson) : null });
    }

    const webJson = await postJson('www.youtube.com', '/youtubei/v1/search?prettyPrint=false', webBody);
    const results = [];
    const seen = new Set();
    collectVideos(webJson.contents, results, seen, n);
    res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
    return res.status(200).json({ ok: true, results, next: findContinuation(webJson) });
  } catch (e) {
    return res.status(502).json({ ok: false, error: 'ytsearch: ' + (e && e.message ? e.message : String(e)) });
  }
};
