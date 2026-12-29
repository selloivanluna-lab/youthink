import type { YtResult, YtSearchResponse } from './api';

const UA_WEB =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const FILTER_VIDEOS = 'EgIQAQ%3D%3D';
const FILTER_PLAYLISTS = 'EgIQAw%3D%3D';
const FILTER_SONGS = 'EgWKAQIIAWoKEAUQAxAEEAkQFA%3D%3D';

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 120;
const searchCache = new Map<string, { at: number; data: YtSearchResponse }>();

function parseDuration(durationText: string): number {
  if (!durationText || typeof durationText !== 'string') return 0;
  const parts = durationText.trim().split(':').map((n) => parseInt(n, 10) || 0);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function textOf(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (typeof node.content === 'string') return node.content;
  if (Array.isArray(node.runs)) return node.runs.map((r: any) => r?.text || '').join('');
  return '';
}

function firstImageUrl(node: any, depth = 0): string | null {
  if (!node || typeof node !== 'object' || depth > 10) return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const r = firstImageUrl(n, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (Array.isArray(node.sources)) {
    const urls = node.sources.map((s: any) => s?.url).filter(Boolean);
    if (urls.length) return urls[urls.length - 1];
  }
  if (Array.isArray(node.thumbnails)) {
    const urls = node.thumbnails.map((s: any) => s?.url).filter(Boolean);
    if (urls.length) return urls[urls.length - 1];
  }
  for (const k of Object.keys(node)) {
    const r = firstImageUrl(node[k], depth + 1);
    if (r) return r;
  }
  return null;
}

function checkIfAlbumVideo(title: string, duration: number): boolean {
  if (!title) return false;
  const t = title.toLowerCase();
  const hasAlbumWord =
    /(álbum|album)\s+completo|full\s+album|disco\s+completo|disco\s+entero|complete\s+album|\(album\)|\(álbum\)|\[album\]|\[álbum\]/i.test(
      t
    );
  if (hasAlbumWord && duration >= 600) return true;
  if (duration >= 1500 && /(álbum|album|disco)/i.test(t)) return true;
  return false;
}

function pickThumb(vr: any, videoId: string): string {
  const thumbs =
    vr?.thumbnail?.thumbnails ||
    vr?.thumbnailOverlays?.map((o: any) => o?.thumbnailOverlayTimeStatusRenderer?.thumbnails).flat() ||
    [];
  const url = thumbs[thumbs.length - 1]?.url;
  return url || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
}

function isLive(vr: any): boolean {
  for (const b of vr?.badges || []) {
    if (/LIVE/i.test(b?.metadataBadgeRenderer?.style || '')) return true;
  }
  for (const o of vr?.thumbnailOverlays || []) {
    if (/LIVE/i.test(o?.thumbnailOverlayTimeStatusRenderer?.style || '')) return true;
  }
  return false;
}

function pushVideo(vr: any, out: YtResult[], seen: Set<string>, kind: 'video' | 'song' = 'video') {
  if (!vr?.videoId || seen.has(vr.videoId)) return;
  seen.add(vr.videoId);
  const vid = String(vr.videoId);
  const title = textOf(vr.title) || textOf(vr.headline) || '(sin título)';
  const channel = textOf(vr.ownerText) || textOf(vr.longBylineText) || textOf(vr.shortBylineText) || '';
  const durationText =
    vr.lengthText?.simpleText || (Array.isArray(vr.lengthText?.runs) ? textOf(vr.lengthText) : '');
  const duration = parseDuration(durationText);
  const live = isLive(vr);
  const isAlbum = checkIfAlbumVideo(title, duration);

  out.push({
    id: vid,
    title,
    channel,
    duration: live ? 0 : duration,
    thumb: pickThumb(vr, vid),
    url: `https://www.youtube.com/watch?v=${vid}`,
    kind,
    live,
    views: textOf(vr.viewCountText) || textOf(vr.shortViewCountText),
    published: textOf(vr.publishedTimeText),
    isAlbumVideo: isAlbum || undefined,
  });
}

function collectVideos(node: any, out: YtResult[], seen: Set<string>, limit: number, depth = 0) {
  if (!node || typeof node !== 'object' || out.length >= limit || depth > 24) return;
  if (Array.isArray(node)) {
    for (const n of node) {
      if (out.length >= limit) return;
      collectVideos(n, out, seen, limit, depth + 1);
    }
    return;
  }

  const vr = node.videoRenderer || node.compactVideoRenderer || node.gridVideoRenderer;
  if (vr) pushVideo(vr, out, seen, 'video');

  const pr = node.playlistRenderer || node.compactPlaylistRenderer || node.gridPlaylistRenderer;
  if (pr && out.length < limit && pr.playlistId && !seen.has(pr.playlistId)) {
    const plId = String(pr.playlistId);
    seen.add(plId);
    const title = textOf(pr.title) || '(sin título)';
    const count = textOf(pr.videoCountText || pr.videoCountShortText) || (pr.videoCount ? `${pr.videoCount} videos` : 'Lista');
    const canal = textOf(pr.shortBylineText || pr.ownerText) || '';
    const isAlbum = plId.startsWith('OLAK') || /álbum|album/i.test(title);
    const firstVid = pr.navigationEndpoint?.watchEndpoint?.videoId;
    const thumb = pr.thumbnails?.[0]?.thumbnails?.slice(-1)?.[0]?.url || (firstVid ? `https://i.ytimg.com/vi/${firstVid}/mqdefault.jpg` : '');
    out.push({
      id: plId,
      title,
      channel: canal,
      duration: 0,
      itemCountText: count,
      firstVideoId: firstVid || undefined,
      thumb,
      url: `https://www.youtube.com/playlist?list=${plId}`,
      kind: isAlbum ? 'album' : 'playlist',
      live: false,
    });
  }

  const reel = node.reelItemRenderer;
  if (reel && out.length < limit && reel.videoId && !seen.has(reel.videoId)) {
    const id = String(reel.videoId);
    seen.add(id);
    out.push({
      id,
      title: textOf(reel.headline) || '(sin título)',
      channel: '',
      duration: 0,
      thumb: pickThumb(reel, id),
      url: `https://www.youtube.com/watch?v=${id}`,
      kind: 'short',
      live: false,
    });
  }

  const shortLockup = node.shortsLockupViewModel;
  if (shortLockup && out.length < limit) {
    const id =
      String(shortLockup.entityId || '').replace(/^shorts-shelf-item-/, '') ||
      shortLockup?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId ||
      '';
    if (/^[\w-]{11}$/.test(id) && !seen.has(id)) {
      seen.add(id);
      const overlay = shortLockup.overlayMetadata || {};
      out.push({
        id,
        title: textOf(overlay.primaryText) || textOf(shortLockup.accessibilityText) || '(sin título)',
        channel: '',
        duration: 0,
        thumb: firstImageUrl(shortLockup.thumbnailViewModel) || `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        url: `https://www.youtube.com/shorts/${id}`,
        kind: 'short',
        live: false,
        views: textOf(overlay.secondaryText),
      });
    }
  }

  const lockup = node.lockupViewModel;
  if (lockup && out.length < limit) {
    const tipo = String(lockup.contentType || '');
    const meta = lockup?.metadata?.lockupMetadataViewModel;
    const title = textOf(meta?.title) || '(sin título)';
    const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
    const partes: string[] = [];
    for (const row of rows) {
      for (const part of row?.metadataParts || []) {
        const t = textOf(part?.text);
        if (t) partes.push(t);
      }
    }

    const esPlaylist =
      tipo === 'LOCKUP_CONTENT_TYPE_PLAYLIST' ||
      tipo === 'LOCKUP_CONTENT_TYPE_ALBUM' ||
      /^((PL|OLAK|RD|UU|FL)[\w-]{10,})$/.test(String(lockup.contentId || ''));

    if (esPlaylist) {
      const plId = String(lockup.contentId || '');
      if (plId && !seen.has(plId)) {
        seen.add(plId);
        const watchId =
          lockup?.itemPlayback?.inlinePlayerData?.onSelect?.innertubeCommand?.watchEndpoint?.videoId ||
          lockup?.onTap?.innertubeCommand?.watchEndpoint?.videoId ||
          lockup?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId ||
          '';
        const isAlbum = plId.startsWith('OLAK') || /álbum|album/i.test(title) || partes.some((p) => /álbum|album/i.test(p));
        const countText = partes.find((p) => /\d+\s*(videos?|temas?|canciones?)/i.test(p)) || (isAlbum ? 'Álbum' : 'Lista');
        const canal = partes.find((p) => !/\d+\s*(videos?|temas?|canciones?)/i.test(p) && !/lista de reproducci|album|álbum|mix/i.test(p)) || '';
        out.push({
          id: plId,
          title,
          channel: canal,
          duration: 0,
          itemCountText: countText,
          firstVideoId: watchId || undefined,
          thumb: firstImageUrl(lockup.contentImage) || (watchId ? `https://i.ytimg.com/vi/${watchId}/mqdefault.jpg` : ''),
          url: `https://www.youtube.com/playlist?list=${plId}`,
          kind: isAlbum ? 'album' : 'playlist',
          live: false,
        });
      }
    } else {
      const watchId =
        lockup?.itemPlayback?.inlinePlayerData?.onSelect?.innertubeCommand?.watchEndpoint?.videoId ||
        lockup?.onTap?.innertubeCommand?.watchEndpoint?.videoId ||
        lockup?.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId ||
        '';
      const esVideo =
        tipo === 'LOCKUP_CONTENT_TYPE_VIDEO' ||
        (!tipo && /^[\w-]{11}$/.test(String(lockup.contentId || '')));
      const id = esVideo ? watchId || String(lockup.contentId || '') : '';
      if (/^[\w-]{11}$/.test(id) && !seen.has(id)) {
        let durationText = '';
        const overlays =
          lockup?.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel?.overlays ||
          lockup?.contentImage?.thumbnailViewModel?.overlays ||
          [];
        for (const o of overlays) {
          for (const b of o?.thumbnailOverlayBadgeViewModel?.thumbnailBadges || []) {
            const t = String(b?.thumbnailBadgeViewModel?.text || '').trim();
            if (/^\d+(:\d+)+$/.test(t)) durationText = t;
          }
        }
        if (!durationText) {
          durationText = partes.find((p) => /^\d+(:\d+)+$/.test(p)) || '';
        }
        const canal = partes.find((p) => !/^\d+(:\d+)+$/.test(p) && !/visualizaci|views|hace /i.test(p)) || '';
        const durSecs = parseDuration(durationText);
        const isAlbum = checkIfAlbumVideo(title, durSecs);
        seen.add(id);
        out.push({
          id,
          title,
          channel: canal,
          duration: durSecs,
          thumb: firstImageUrl(lockup.contentImage) || `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
          url: `https://www.youtube.com/watch?v=${id}`,
          kind: 'video',
          live: false,
          views: partes.find((p) => /visualizaci|views/i.test(p)) || '',
          isAlbumVideo: isAlbum || undefined,
        });
      }
    }
  }

  for (const k of Object.keys(node)) {
    if (out.length >= limit) return;
    if (k === 'videoRenderer' || k === 'compactVideoRenderer' || k === 'gridVideoRenderer') continue;
    if (k === 'reelItemRenderer' || k === 'lockupViewModel' || k === 'shortsLockupViewModel') continue;
    if (k === 'playlistRenderer' || k === 'compactPlaylistRenderer' || k === 'gridPlaylistRenderer') continue;
    collectVideos(node[k], out, seen, limit, depth + 1);
  }
}

function findContinuation(json: any): string | null {
  const contents = json?.contents || json?.onResponseReceivedCommands;
  if (!contents) return null;

  const two = json?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer;
  const one = json?.contents?.singleColumnSearchResultsRenderer;
  const sectionList = two || one?.contents?.find?.((x: any) => x?.itemSectionRenderer) || null;
  const direct =
    two?.continuations?.[0]?.nextContinuationData?.continuation ||
    sectionList?.continuations?.[0]?.nextContinuationData?.continuation;
  if (direct) return direct;

  const walk = (node: any, depth: number): string | null => {
    if (!node || typeof node !== 'object' || depth > 20) return null;
    if (Array.isArray(node)) {
      for (const n of node) {
        const r = walk(n, depth + 1);
        if (r) return r;
      }
      return null;
    }
    const cir = node.continuationItemRenderer;
    if (cir) {
      const token =
        cir?.continuationEndpoint?.continuationCommand?.token ||
        cir?.button?.buttonRenderer?.command?.continuationCommand?.token;
      if (token) return token;
    }
    for (const k of Object.keys(node)) {
      const r = walk(node[k], depth + 1);
      if (r) return r;
    }
    return null;
  };
  return walk(contents, 0);
}

async function fetchInnerTubeJson(
  host: 'www.youtube.com' | 'music.youtube.com',
  body: Record<string, any>,
  timeoutMs: number,
  extSignal?: AbortSignal
): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  extSignal?.addEventListener('abort', onAbort);
  try {
    const r = await fetch(`https://${host}/youtubei/v1/search?prettyPrint=false`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': UA_WEB,
        'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8',
        Origin: `https://${host}`,
        Referer: `https://${host}/`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`InnerTube HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
    extSignal?.removeEventListener('abort', onAbort);
  }
}

async function searchMusicDirect(query: string, limit: number, signal?: AbortSignal): Promise<YtResult[]> {
  const json = await fetchInnerTubeJson(
    'music.youtube.com',
    {
      context: {
        client: {
          clientName: 'WEB_REMIX',
          clientVersion: '1.20260101.01.00',
          hl: 'es',
          gl: 'AR',
        },
      },
      query: query.trim(),
      params: FILTER_SONGS,
    },
    5500,
    signal
  );

  const results: YtResult[] = [];
  const seen = new Set<string>();
  const walk = (node: any, depth = 0) => {
    if (!node || typeof node !== 'object' || results.length >= limit || depth > 20) return;
    if (Array.isArray(node)) {
      for (const n of node) {
        if (results.length >= limit) return;
        walk(n, depth + 1);
      }
      return;
    }
    const it = node.musicResponsiveListItemRenderer;
    if (it) {
      const vid =
        it.playlistItemData?.videoId ||
        it.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId ||
        it.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId;
      const title = it.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
      const canal = it.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
      const thumbs = it.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
      const thumb = thumbs[thumbs.length - 1]?.url || (vid ? `https://i.ytimg.com/vi/${vid}/mqdefault.jpg` : '');
      if (vid && title && !seen.has(vid)) {
        seen.add(vid);
        let durText = '';
        for (const r of it.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs || []) {
          const txt = String(r?.text || '').trim();
          if (/^\d+(:\d+)+$/.test(txt)) { durText = txt; break; }
        }
        if (!durText) {
          for (const r of it.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []) {
            const txt = String(r?.text || '').trim();
            if (/^\d+(:\d+)+$/.test(txt)) { durText = txt; break; }
          }
        }
        results.push({
          id: vid,
          title,
          channel: canal || '',
          duration: parseDuration(durText),
          thumb,
          url: `https://www.youtube.com/watch?v=${vid}`,
          kind: 'song',
          live: false,
        });
      }
    }
    for (const k of Object.keys(node)) {
      if (results.length >= limit) return;
      walk(node[k], depth + 1);
    }
  };
  walk(json);
  return results;
}

async function searchWebDirect(
  query: string,
  limit: number,
  type: 'all' | 'videos' | 'playlists',
  ct?: string | null,
  signal?: AbortSignal
): Promise<{ results: YtResult[]; continuation: string | null }> {
  const payload: Record<string, any> = {
    context: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20260101.00.00',
        hl: 'es',
        gl: 'AR',
      },
    },
  };
  if (ct) {
    payload.continuation = ct;
  } else {
    payload.query = query.trim();
    if (type === 'videos') payload.params = FILTER_VIDEOS;
    else if (type === 'playlists') payload.params = FILTER_PLAYLISTS;
  }

  const json = await fetchInnerTubeJson('www.youtube.com', payload, 6500, signal);
  const out: YtResult[] = [];
  const seen = new Set<string>();
  collectVideos(json?.contents, out, seen, limit, 0);
  if (out.length < limit) collectVideos(json?.onResponseReceivedCommands, out, seen, limit, 0);
  return { results: out, continuation: findContinuation(json) };
}

export function getCachedSearch(
  q: string,
  n: number,
  type: string,
  ct?: string | null
): YtSearchResponse | null {
  if (ct) return null;
  const key = `${type}|${n}|${q.trim().toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { ...hit.data, results: hit.data.results.slice() };
  }
  return null;
}

export function setCachedSearch(q: string, n: number, type: string, ct: string | null | undefined, data: YtSearchResponse) {
  if (ct || !data?.results?.length) return;
  const key = `${type}|${n}|${q.trim().toLowerCase()}`;
  if (searchCache.size >= CACHE_MAX) {
    const oldest = searchCache.keys().next().value;
    if (oldest) searchCache.delete(oldest);
  }
  searchCache.set(key, { at: Date.now(), data: { ...data, results: data.results.slice() } });
}

/**
 * Búsqueda ultrarrápida directa desde el celular (Android/iOS) contra YouTube InnerTube,
 * evitando la latencia y los despertares fríos de Render.
 */
export async function directInnerTubeSearch(
  q: string,
  n = 20,
  type: 'all' | 'videos' | 'songs' | 'playlists' = 'all',
  ct?: string | null,
  signal?: AbortSignal,
  onPartial?: (partial: YtSearchResponse) => void
): Promise<YtSearchResponse> {
  if (ct) {
    const page = await searchWebDirect(q, n, 'videos', ct, signal);
    return { ok: true, results: page.results, next: page.continuation };
  }

  if (type === 'songs') {
    const songs = await searchMusicDirect(q, n, signal);
    const resp: YtSearchResponse = { ok: true, results: songs, next: null };
    setCachedSearch(q, n, type, ct, resp);
    return resp;
  }

  if (type === 'videos' || type === 'playlists') {
    const webRes = await searchWebDirect(q, n, type, null, signal);
    const resp: YtSearchResponse = { ok: true, results: webRes.results, next: webRes.continuation };
    setCachedSearch(q, n, type, ct, resp);
    return resp;
  }

  // type === 'all': lanzamos YouTube Music (~0.5s) y YouTube Web (~1.2s) en paralelo.
  // Si onPartial está presente y Music llega primero, la UI muestra resultados al instante.
  let webDone = false;
  let songsCache: YtResult[] = [];

  const songsP = searchMusicDirect(q, Math.min(n, 12), signal)
    .then((songs) => {
      songsCache = songs;
      if (onPartial && !webDone && songs.length > 0 && !signal?.aborted) {
        onPartial({ ok: true, results: songs.slice(0, n), next: null });
      }
      return songs;
    })
    .catch(() => [] as YtResult[]);

  const webP = searchWebDirect(q, n, 'all', null, signal)
    .then((res) => {
      webDone = true;
      return res;
    })
    .catch(() => ({ results: [] as YtResult[], continuation: null }));

  const [songs, webRes] = await Promise.all([songsP, webP]);
  const seen = new Set<string>();
  const merged: YtResult[] = [];
  for (const s of songs.slice(0, 5)) {
    if (!seen.has(s.id)) { seen.add(s.id); merged.push(s); }
  }
  for (const r of webRes.results) {
    if (!seen.has(r.id)) { seen.add(r.id); merged.push(r); }
  }
  for (const s of (songs.length ? songs : songsCache).slice(5)) {
    if (!seen.has(s.id)) { seen.add(s.id); merged.push(s); }
  }

  const out: YtSearchResponse = {
    ok: merged.length > 0,
    results: merged.slice(0, n),
    next: webRes.continuation,
  };
  if (out.results.length > 0) setCachedSearch(q, n, type, ct, out);
  return out;
}
