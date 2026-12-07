import { Linking, Platform, Share } from 'react-native';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../config';
import { api, YtResult } from './api';
import { getPlaylistItems } from './playlists';
import { obtenerItemsPlaylistYouTube } from './youtubeAuth';

export const SHARE_WEB_BASE = 'https://youthink.quepensabas.mov';

export type SharePlaylistPayload = {
  id: string;
  nombre: string;
  itemsCount?: number;
  isCrew?: boolean;
  shareCode?: string;
  items?: YtResult[];
};

export type SharedPlaylistData = {
  id: string;
  nombre: string;
  source: 'youtube' | 'youthink';
  tracks: YtResult[];
  ytUrl?: string | null;
};

/**
 * Determina si un ID corresponde a una playlist de YouTube (prefijo `yt_` o ID público `PL...`, `OLAK...`, etc.).
 */
export function isYouTubePlaylistId(id?: string | null): boolean {
  if (!id) return false;
  if (id.startsWith('yt_')) return true;
  if (id.startsWith('pl_') || id.startsWith('crew_')) return false;
  return /^(PL|OLAK|UU|FL|RD|LL)[a-zA-Z0-9_-]*$/i.test(id) || id.length >= 16;
}

/**
 * Construye las URLs compartibles de una playlist.
 */
export function buildPlaylistShareUrls(pl: {
  id: string;
  nombre: string;
  isCrew?: boolean;
  shareCode?: string;
}): {
  webUrl: string;
  ytUrl: string | null;
  deepLinkUrl: string;
} {
  if (pl.isCrew) {
    const code = encodeURIComponent(pl.shareCode || pl.id);
    return {
      webUrl: `${SHARE_WEB_BASE}/?crew_pl=${code}`,
      ytUrl: null,
      deepLinkUrl: `youthink://playlist?crew_pl=${code}`,
    };
  }

  if (isYouTubePlaylistId(pl.id)) {
    const cleanYtId = pl.id.replace(/^yt_/, '');
    const encodedPl = encodeURIComponent(`yt_${cleanYtId}`);
    return {
      webUrl: `${SHARE_WEB_BASE}/?pl=${encodedPl}`,
      ytUrl: `https://www.youtube.com/playlist?list=${encodeURIComponent(cleanYtId)}`,
      deepLinkUrl: `youthink://playlist?pl=${encodedPl}`,
    };
  }

  const encodedId = encodeURIComponent(pl.id);
  return {
    webUrl: `${SHARE_WEB_BASE}/?pl=${encodedId}`,
    ytUrl: null,
    deepLinkUrl: `youthink://playlist?pl=${encodedId}`,
  };
}

/**
 * Publica una instantánea pública en Supabase `events` para listas propias de YouThink (`pl_...`)
 * de modo que cualquier persona con el enlace pueda abrirla y escucharla.
 */
export async function publicarSnapshotPlaylist(
  playlist: { id: string; nombre: string },
  itemsInput?: any[]
): Promise<boolean> {
  if (!playlist?.id || isYouTubePlaylistId(playlist.id)) return true;

  try {
    let items = itemsInput;
    if (!items || items.length === 0) {
      items = await getPlaylistItems(playlist.id);
    }
    const cleanTracks = (items || [])
      .map((it: any) => {
        const vid = (it.yt_id || it.id || '').trim();
        if (!vid) return null;
        return {
          id: vid,
          title: it.title || '(sin título)',
          channel: it.channel || '',
          thumb: it.thumb || `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`,
          duration: Number(it.duration) || 0,
          url: `https://www.youtube.com/watch?v=${vid}`,
          kind: 'song',
        };
      })
      .filter(Boolean);

    const headers = {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
    };

    const notas = JSON.stringify({
      id: playlist.id,
      nombre: playlist.nombre,
      updatedAt: new Date().toISOString(),
      tracks: cleanTracks,
    });

    const check = await fetch(
      `${SUPABASE_URL}/rest/v1/events?tipo=eq.youthink_shared_playlist&cliente=eq.${encodeURIComponent(playlist.id)}&select=id&limit=1`,
      { headers }
    );
    const rows = check.ok ? await check.json() : [];

    if (Array.isArray(rows) && rows.length > 0) {
      await fetch(`${SUPABASE_URL}/rest/v1/events?id=eq.${rows[0].id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ titulo: playlist.nombre, notas }),
      });
    } else {
      await fetch(`${SUPABASE_URL}/rest/v1/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          titulo: playlist.nombre,
          cliente: playlist.id,
          notas,
          fecha: new Date().toISOString().slice(0, 10),
          estado: 'finalizado',
          hora: '00:00',
          tipo: 'youthink_shared_playlist',
          precio: 0,
        }),
      });
    }
    return true;
  } catch (e) {
    console.warn('[sharePlaylist] Error publicando snapshot:', e);
    return false;
  }
}

/**
 * Resuelve y carga una playlist compartida a partir del parámetro de URL (`?pl=...` o `?list=...`).
 */
export async function obtenerPlaylistCompartida(plParam: string): Promise<SharedPlaylistData | null> {
  const raw = (plParam || '').trim();
  if (!raw) return null;

  if (isYouTubePlaylistId(raw)) {
    const cleanYtId = raw.replace(/^yt_/, '');
    const ytUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(cleanYtId)}`;

    try {
      const res = await api.playlist(cleanYtId);
      if (res?.ok && Array.isArray(res.tracks) && res.tracks.length > 0) {
        return {
          id: `yt_${cleanYtId}`,
          nombre: res.title || 'Playlist compartida de YouTube',
          source: 'youtube',
          tracks: res.tracks.map((t) => ({ ...t, kind: 'song' })),
          ytUrl,
        };
      }
    } catch (_) {}

    // Fallback: si el usuario tiene OAuth de YouTube conectado y es una lista privada propia
    try {
      const ytItems = await obtenerItemsPlaylistYouTube(`yt_${cleanYtId}`);
      if (Array.isArray(ytItems) && ytItems.length > 0) {
        return {
          id: `yt_${cleanYtId}`,
          nombre: 'Lista de YouTube',
          source: 'youtube',
          tracks: ytItems.map((it: any) => ({
            id: it.id || it.yt_id,
            title: it.title || '(sin título)',
            channel: it.channel || '',
            thumb: it.thumb || `https://i.ytimg.com/vi/${it.id || it.yt_id}/mqdefault.jpg`,
            duration: Number(it.duration) || 0,
            url: `https://www.youtube.com/watch?v=${it.id || it.yt_id}`,
            kind: 'song',
          })),
          ytUrl,
        };
      }
    } catch (_) {}

    return null;
  }

  // Playlist de YouThink (`pl_...`): intentar cargar snapshot público de Supabase primero
  try {
    const resp = await fetch(
      `${SUPABASE_URL}/rest/v1/events?tipo=eq.youthink_shared_playlist&cliente=eq.${encodeURIComponent(raw)}&select=titulo,notas&order=id.desc&limit=1`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        },
      }
    );
    if (resp.ok) {
      const rows = await resp.json();
      if (Array.isArray(rows) && rows.length > 0 && rows[0].notas) {
        const parsed = JSON.parse(rows[0].notas);
        if (Array.isArray(parsed?.tracks)) {
          return {
            id: raw,
            nombre: parsed.nombre || rows[0].titulo || 'Playlist de YouThink',
            source: 'youthink',
            tracks: parsed.tracks,
            ytUrl: null,
          };
        }
      }
    }
  } catch (_) {}

  // Fallback local si es una lista del mismo dispositivo
  try {
    const items = await getPlaylistItems(raw);
    if (items.length > 0) {
      return {
        id: raw,
        nombre: 'Playlist de YouThink',
        source: 'youthink',
        tracks: items.map((it) => ({
          id: it.yt_id,
          title: it.title,
          channel: it.channel || '',
          thumb: it.thumb || `https://i.ytimg.com/vi/${it.yt_id}/mqdefault.jpg`,
          duration: it.duration || 0,
          url: `https://www.youtube.com/watch?v=${it.yt_id}`,
          kind: 'song',
        })),
        ytUrl: null,
      };
    }
  } catch (_) {}

  return null;
}

/**
 * Copia texto al portapapeles de manera segura en Web (y devuelve false en nativo si no hay API DOM).
 */
export async function copiarTextoPortapapeles(texto: string): Promise<boolean> {
  if (Platform.OS === 'web' && typeof globalThis !== 'undefined') {
    try {
      const nav: any = (globalThis as any).navigator;
      if (nav?.clipboard?.writeText) {
        await nav.clipboard.writeText(texto);
        return true;
      }
    } catch {}
    try {
      const doc: any = (globalThis as any).document;
      if (doc?.createElement && doc?.body) {
        const el = doc.createElement('textarea');
        el.value = texto;
        el.setAttribute('readonly', '');
        el.style.position = 'fixed';
        el.style.opacity = '0';
        doc.body.appendChild(el);
        el.select();
        const ok = doc.execCommand('copy');
        doc.body.removeChild(el);
        return Boolean(ok);
      }
    } catch {}
  }
  return false;
}

export function buildShareMessage(pl: SharePlaylistPayload): string {
  const { webUrl, ytUrl } = buildPlaylistShareUrls(pl);
  const countTxt = pl.itemsCount && pl.itemsCount > 0 ? ` (${pl.itemsCount} temas)` : '';
  let msg = `🎵 Escuchá "${pl.nombre}"${countTxt} en YouThink:\n${webUrl}`;
  if (ytUrl) {
    msg += `\n\n▶️ También en YouTube:\n${ytUrl}`;
  }
  if (pl.isCrew && pl.shareCode) {
    msg += `\n\n🔑 Código Crew: ${pl.shareCode}`;
  }
  return msg;
}

/**
 * Abre la hoja nativa de compartir (Android/iOS/Web Share API) o copia al portapapeles como fallback.
 */
export async function compartirPlaylistNativo(pl: SharePlaylistPayload): Promise<{ shared: boolean; copied: boolean }> {
  const { webUrl } = buildPlaylistShareUrls(pl);
  const message = buildShareMessage(pl);

  if (Platform.OS === 'web') {
    const nav: any = typeof globalThis !== 'undefined' ? (globalThis as any).navigator : null;
    if (nav?.share) {
      try {
        await nav.share({
          title: `Playlist: ${pl.nombre}`,
          text: message,
          url: webUrl,
        });
        return { shared: true, copied: false };
      } catch (e: any) {
        if (e?.name === 'AbortError') return { shared: false, copied: false };
      }
    }
    const copied = await copiarTextoPortapapeles(webUrl);
    return { shared: false, copied };
  }

  try {
    const res = await Share.share({
      title: `Playlist: ${pl.nombre}`,
      message,
      url: webUrl,
    });
    return { shared: res.action === Share.sharedAction, copied: false };
  } catch {
    return { shared: false, copied: false };
  }
}

export async function compartirPorWhatsApp(pl: SharePlaylistPayload): Promise<void> {
  const message = buildShareMessage(pl);
  const waUrl = `https://wa.me/?text=${encodeURIComponent(message)}`;
  await Linking.openURL(waUrl);
}
