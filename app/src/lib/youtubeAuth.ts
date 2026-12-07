import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_URL } from '../config';

export const CACHE_YT_ITEMS_PREFIX = 'qp_cache_yt_items_';
export const CACHE_YT_LISTAS_KEY = 'qp_cache_yt_playlists';
export const YT_PENDING_ADDS_KEY = 'qp_yt_pending_adds';
export const YT_SCOPE_WRITE_KEY = 'qp_yt_has_write_scope';

const YOUTUBE_READWRITE_SCOPE = 'https://www.googleapis.com/auth/youtube';

export type YtAddResult = {
  ok: boolean;
  enYt: boolean;
  alreadyInYt?: boolean;
  queued?: boolean;
  needsReauth?: boolean;
  needsScopeUpgrade?: boolean;
  reason?: 'not_youtube_track' | 'api_error' | 'network_error';
  errorMessage?: string;
  playlistItemId?: string;
};

type PendingAddEntry = {
  playlistIdRaw: string;
  item: { id: string; title: string; channel?: string; thumb?: string; duration?: number };
  queuedAt: number;
};

export function extractYouTubeVideoId(rawId?: string | null, rawUrl?: string | null): string {
  const tryExtract = (val?: string | null): string => {
    if (!val) return '';
    let s = String(val).trim();
    if (s.startsWith('crew_') || s.startsWith('local_') || s.startsWith('dl_')) return '';
    if (s.includes('youtu.be/')) {
      s = s.split('youtu.be/')[1].split(/[?&#/]/)[0];
    } else if (s.includes('v=')) {
      s = s.replace(/^.*[?&]v=/, '').split('&')[0].split('?')[0].split('#')[0];
    } else if (s.includes('/shorts/')) {
      s = s.split('/shorts/')[1].split(/[?&#/]/)[0];
    }
    return /^[a-zA-Z0-9_-]{11}$/.test(s) ? s : '';
  };

  return tryExtract(rawId) || tryExtract(rawUrl);
}

function isScopeInsufficientError(status?: number, err?: any): boolean {
  if (status !== 403 && err?.code !== 403) return false;
  const msg = String(err?.message || '').toLowerCase();
  const reason = String(err?.errors?.[0]?.reason || '').toLowerCase();
  const detailsStr = JSON.stringify(err?.details || '').toLowerCase();
  return (
    msg.includes('insufficient') ||
    msg.includes('scope') ||
    reason.includes('insufficientpermissions') ||
    reason.includes('forbidden') ||
    detailsStr.includes('access_token_scope_insufficient')
  );
}

async function enqueuePendingAdd(entry: PendingAddEntry): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(YT_PENDING_ADDS_KEY);
    const list: PendingAddEntry[] = raw ? JSON.parse(raw) : [];
    const cleanNewId = extractYouTubeVideoId(entry.item.id);
    const exists = list.some(
      (x) => x.playlistIdRaw === entry.playlistIdRaw && extractYouTubeVideoId(x.item.id) === cleanNewId
    );
    if (!exists && cleanNewId) {
      list.push(entry);
      await AsyncStorage.setItem(YT_PENDING_ADDS_KEY, JSON.stringify(list.slice(-50)));
    }
  } catch {}
}

let flushingQueue = false;

/**
 * Reintenta enviar a YouTube las canciones que quedaron en cola por fallo de red.
 */
export async function procesarColaPendienteYouTube(): Promise<number> {
  if (flushingQueue) return 0;
  flushingQueue = true;
  let syncedCount = 0;
  try {
    const raw = await AsyncStorage.getItem(YT_PENDING_ADDS_KEY);
    if (!raw) return 0;
    const queue: PendingAddEntry[] = JSON.parse(raw);
    if (!Array.isArray(queue) || queue.length === 0) return 0;

    const remaining: PendingAddEntry[] = [];
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      const plId = entry.playlistIdRaw.replace(/^yt_/, '');
      const cleanId = extractYouTubeVideoId(entry.item.id);
      if (!plId || !cleanId) continue;

      const res = await ejecutarConTokenYouTube(async (tok) => {
        const r = await fetch('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + tok,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            snippet: {
              playlistId: plId,
              resourceId: { kind: 'youtube#video', videoId: cleanId },
            },
          }),
        });
        const json = await r.json().catch(() => ({}));
        return { data: json, status: r.status, error: json.error };
      });

      const alreadyExists = String(res.error?.errors?.[0]?.reason || '').toLowerCase() === 'videoalreadyinplaylist';
      if (res.data?.id || alreadyExists) {
        syncedCount++;
      } else if (isScopeInsufficientError(res.status, res.error) || String(res.error?.message || '').includes('Sin token')) {
        // Detener flush hasta que el usuario re-vincule
        remaining.push(...queue.slice(i));
        break;
      } else if (res.status && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 429) {
        // Error permanente (video eliminado, playlist inexistente, etc.): descartar
      } else {
        remaining.push(entry);
      }
    }

    if (remaining.length === 0) {
      await AsyncStorage.removeItem(YT_PENDING_ADDS_KEY);
    } else {
      await AsyncStorage.setItem(YT_PENDING_ADDS_KEY, JSON.stringify(remaining));
    }
  } catch (e) {
    console.warn('[youtubeAuth] Error procesando cola pendiente:', e);
  } finally {
    flushingQueue = false;
  }
  return syncedCount;
}

/**
 * Verifica si el access_token actual de YouTube posee permiso de escritura
 * (`https://www.googleapis.com/auth/youtube`) o solo `youtube.readonly`.
 */
export async function verificarPermisoEscrituraYouTube(): Promise<{
  hasToken: boolean;
  hasWriteScope: boolean;
  scope?: string;
}> {
  let token = await obtenerTokenYouTube();
  if (!token) return { hasToken: false, hasWriteScope: false };

  try {
    let r = await fetch(`https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(token)}`);
    if (!r.ok) {
      const nuevo = await refrescarTokenYouTube();
      if (nuevo) {
        token = nuevo;
        r = await fetch(`https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(token)}`);
      }
    }
    if (r.ok) {
      const info = await r.json();
      const scopeStr = String(info?.scope || '');
      const scopes = scopeStr.split(/\s+/).filter(Boolean);
      const hasWrite =
        scopes.includes(YOUTUBE_READWRITE_SCOPE) ||
        scopes.includes('https://www.googleapis.com/auth/youtube.force-ssl');
      await AsyncStorage.setItem(YT_SCOPE_WRITE_KEY, hasWrite ? '1' : '0').catch(() => {});
      return { hasToken: true, hasWriteScope: hasWrite, scope: scopeStr };
    }
  } catch {}

  const cached = await AsyncStorage.getItem(YT_SCOPE_WRITE_KEY).catch(() => null);
  return { hasToken: true, hasWriteScope: cached !== '0' };
}

/**
 * Obtiene las listas de reproducción de la cuenta de YouTube vinculada.
 * Retorna inmediatamente la caché local para no bloquear la UI y en segundo
 * plano refresca contra Google API con auto-renovación de token si caducó.
 */
export async function obtenerListasYouTube(onFresh?: (listas: any[]) => void): Promise<any[]> {
  let previas: any[] = [];
  try {
    const raw = await AsyncStorage.getItem(CACHE_YT_LISTAS_KEY);
    if (raw) previas = JSON.parse(raw);
  } catch {}

  const refresco = (async () => {
    try {
      const resp = await ejecutarConTokenYouTube(async (tok) => {
        let all: any[] = [];
        let pageToken = '';
        let lastError: any = null;
        let lastStatus = 200;

        do {
          const url = `https://www.googleapis.com/youtube/v3/playlists?part=snippet,contentDetails&mine=true&maxResults=50${
            pageToken ? '&pageToken=' + pageToken : ''
          }`;
          const r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
          lastStatus = r.status;
          const json = await r.json();

          if (json.error) {
            lastError = json.error;
            break;
          }

          const items = (json.items || []).map((it: any) => ({
            id: 'yt_' + it.id,
            nombre: it.snippet?.title || 'Lista de YouTube',
            user_id: 'youtube',
            created_at: it.snippet?.publishedAt || new Date().toISOString(),
            items_count: it.contentDetails?.itemCount,
          }));

          all = [...all, ...items];
          pageToken = json.nextPageToken || '';
        } while (pageToken);

        if (lastError && all.length === 0) {
          return { status: lastStatus, error: lastError };
        }

        return { data: all, status: 200 };
      });

      if (resp.data && Array.isArray(resp.data)) {
        await AsyncStorage.setItem(CACHE_YT_LISTAS_KEY, JSON.stringify(resp.data));
        if (onFresh) onFresh(resp.data);
        procesarColaPendienteYouTube().catch(() => {});
        return resp.data;
      }
    } catch (e) {
      console.warn('[youtubeAuth] Error al actualizar listas de YouTube:', e);
    }
    return previas;
  })();

  if (previas.length > 0) {
    refresco.catch(() => {});
    return previas;
  }

  return await refresco;
}

/**
 * Crea una nueva playlist real en la cuenta de YouTube del usuario.
 */
export async function crearPlaylistYouTube(
  nombre: string,
  privacyStatus: 'private' | 'unlisted' | 'public' = 'private'
): Promise<{
  ok: boolean;
  playlist?: { id: string; nombre: string; user_id: string; created_at: string; items_count: number };
  needsReauth?: boolean;
  needsScopeUpgrade?: boolean;
  errorMessage?: string;
}> {
  const titulo = nombre.trim();
  if (!titulo) return { ok: false, errorMessage: 'Nombre vacío' };

  const res = await ejecutarConTokenYouTube(async (tok) => {
    const r = await fetch('https://www.googleapis.com/youtube/v3/playlists?part=snippet,status', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + tok,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        snippet: { title: titulo, description: 'Creada desde YouThink' },
        status: { privacyStatus },
      }),
    });
    const json = await r.json().catch(() => ({}));
    return { data: json, status: r.status, error: json.error };
  });

  if (res.data?.id) {
    const nueva = {
      id: 'yt_' + res.data.id,
      nombre: res.data.snippet?.title || titulo,
      user_id: 'youtube',
      created_at: res.data.snippet?.publishedAt || new Date().toISOString(),
      items_count: 0,
    };
    await AsyncStorage.setItem(YT_SCOPE_WRITE_KEY, '1').catch(() => {});
    try {
      const raw = await AsyncStorage.getItem(CACHE_YT_LISTAS_KEY);
      const prev: any[] = raw ? JSON.parse(raw) : [];
      const updated = [nueva, ...prev.filter((p) => p.id !== nueva.id)];
      await AsyncStorage.setItem(CACHE_YT_LISTAS_KEY, JSON.stringify(updated));
    } catch {}
    return { ok: true, playlist: nueva };
  }

  if (isScopeInsufficientError(res.status, res.error)) {
    await AsyncStorage.setItem(YT_SCOPE_WRITE_KEY, '0').catch(() => {});
    return {
      ok: false,
      needsScopeUpgrade: true,
      errorMessage: 'Tu vinculación con YouTube es de solo lectura. Re-vinculá YouTube en Sesión para habilitar crear y modificar listas.',
    };
  }

  const msg = String(res.error?.message || '');
  if (res.status === 401 || msg.includes('Sin token')) {
    return { ok: false, needsReauth: true, errorMessage: 'Tu sesión de YouTube expiró o no está vinculada.' };
  }

  return { ok: false, errorMessage: msg || 'No se pudo crear la lista en YouTube' };
}

/**
 * Añade una canción a una lista de YouTube oficial.
 * Usa auto-renovación transparente del token e inserta de inmediato en la caché local
 * para que aparezca al instante sin esperar latencia de red.
 */
export async function agregarItemAPlaylistYouTube(
  playlistIdRaw: string,
  item: { id: string; title: string; url?: string; channel?: string; thumb?: string; duration?: number }
): Promise<YtAddResult> {
  const plId = playlistIdRaw.replace(/^yt_/, '');
  const cleanId = extractYouTubeVideoId(item.id, item.url);

  if (!cleanId) {
    return {
      ok: false,
      enYt: false,
      reason: 'not_youtube_track',
      errorMessage: 'Este tema es local o de Library Crew y no tiene un video de YouTube asociado.',
    };
  }

  // 1. Enviar a YouTube Data API v3 con manejo automático de token
  let enYt = false;
  let alreadyInYt = false;
  let needsScopeUpgrade = false;
  let needsReauth = false;
  let queued = false;
  let errorMessage: string | undefined;
  let playlistItemId: string | undefined;

  try {
    const res = await ejecutarConTokenYouTube(async (tok) => {
      const r = await fetch('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + tok,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          snippet: {
            playlistId: plId,
            resourceId: {
              kind: 'youtube#video',
              videoId: cleanId,
            },
          },
        }),
      });
      const json = await r.json().catch(() => ({}));
      return { data: json, status: r.status, error: json.error };
    });

    if (res.data?.id) {
      enYt = true;
      playlistItemId = res.data.id;
      await AsyncStorage.setItem(YT_SCOPE_WRITE_KEY, '1').catch(() => {});
      procesarColaPendienteYouTube().catch(() => {});
    } else if (res.error) {
      const reason = String(res.error?.errors?.[0]?.reason || '').toLowerCase();
      if (reason === 'videoalreadyinplaylist' || res.status === 409) {
        enYt = true;
        alreadyInYt = true;
      } else if (isScopeInsufficientError(res.status, res.error)) {
        needsScopeUpgrade = true;
        errorMessage = 'Tu sesión de YouTube solo tiene permisos de lectura. Re-vinculá YouTube para guardar canciones en tus listas reales.';
        await AsyncStorage.setItem(YT_SCOPE_WRITE_KEY, '0').catch(() => {});
      } else if (res.status === 401 || String(res.error?.message || '').includes('Sin token')) {
        needsReauth = true;
        errorMessage = 'Sesión de YouTube no conectada o caducada.';
      } else {
        errorMessage = String(res.error?.message || `Error HTTP ${res.status || ''}`).trim();
        console.warn('[youtubeAuth] Error API POST playlistItems:', res.status, res.error);
        if (!res.status || res.status >= 500 || res.status === 429) {
          await enqueuePendingAdd({ playlistIdRaw, item: { ...item, id: cleanId }, queuedAt: Date.now() });
          queued = true;
        }
      }
    }
  } catch (e: any) {
    console.warn('[youtubeAuth] Error de red en POST playlistItems YouTube:', e);
    errorMessage = e?.message || 'Sin conexión';
    await enqueuePendingAdd({ playlistIdRaw, item: { ...item, id: cleanId }, queuedAt: Date.now() });
    queued = true;
  }

  // Si falló por permisos o sesión caducada, NO engañar guardando solo local como si hubiera sincronizado
  if (needsScopeUpgrade || needsReauth) {
    return {
      ok: false,
      enYt: false,
      needsScopeUpgrade,
      needsReauth,
      reason: 'api_error',
      errorMessage,
    };
  }

  // 2. Guardar en la caché local de esa lista de YouTube (ya sea confirmada en YT o encolada por red)
  const cacheKey = CACHE_YT_ITEMS_PREFIX + plId;
  const localKey = 'qp_local_pl_items_' + (playlistIdRaw.startsWith('yt_') ? playlistIdRaw : 'yt_' + playlistIdRaw);
  try {
    let itemsCache: any[] = [];
    const raw = await AsyncStorage.getItem(cacheKey);
    if (raw) itemsCache = JSON.parse(raw);

    const idxExist = itemsCache.findIndex((c) => c.id === cleanId || c.yt_id === cleanId);
    if (idxExist === -1) {
      const nuevo = {
        id: cleanId,
        yt_id: cleanId,
        playlistItemId,
        title: item.title,
        channel: item.channel || '',
        thumb: item.thumb || `https://i.ytimg.com/vi/${cleanId}/mqdefault.jpg`,
        duration: item.duration || 0,
        added_at: new Date().toISOString(),
      };
      itemsCache.unshift(nuevo);
      await AsyncStorage.setItem(cacheKey, JSON.stringify(itemsCache));

      try {
        const rawYtPl = await AsyncStorage.getItem(CACHE_YT_LISTAS_KEY);
        if (rawYtPl) {
          const ytPls = JSON.parse(rawYtPl);
          const updated = ytPls.map((p: any) =>
            p.id === playlistIdRaw ? { ...p, items_count: Math.max(p.items_count ?? 0, itemsCache.length) } : p
          );
          await AsyncStorage.setItem(CACHE_YT_LISTAS_KEY, JSON.stringify(updated));
        }
      } catch (_) {}
    } else if (playlistItemId && !itemsCache[idxExist].playlistItemId) {
      itemsCache[idxExist].playlistItemId = playlistItemId;
      await AsyncStorage.setItem(cacheKey, JSON.stringify(itemsCache));
    }

    try {
      let localItems: any[] = [];
      const rawLocal = await AsyncStorage.getItem(localKey);
      if (rawLocal) localItems = JSON.parse(rawLocal);
      const existeLocal = localItems.some((c) => c.yt_id === cleanId || c.id === cleanId);
      if (!existeLocal) {
        localItems.unshift({
          id: playlistItemId || 'item_' + Date.now(),
          playlist_id: playlistIdRaw,
          yt_id: cleanId,
          playlistItemId,
          title: item.title,
          channel: item.channel || '',
          thumb: item.thumb || `https://i.ytimg.com/vi/${cleanId}/mqdefault.jpg`,
          duration: item.duration || 0,
          added_at: new Date().toISOString(),
        });
        await AsyncStorage.setItem(localKey, JSON.stringify(localItems));
      }
    } catch (_) {}
  } catch (e) {
    console.warn('[youtubeAuth] Error actualizando caché local tras agregar item:', e);
  }

  return { ok: true, enYt, alreadyInYt, queued, errorMessage, playlistItemId };
}

/**
 * Elimina un ítem de una lista real de YouTube además de la caché local.
 */
export async function eliminarItemPlaylistYouTube(
  playlistIdRaw: string,
  videoId: string,
  knownPlaylistItemId?: string
): Promise<{ ok: boolean; enYt: boolean; needsScopeUpgrade?: boolean }> {
  const plId = playlistIdRaw.replace(/^yt_/, '');
  const cleanId = extractYouTubeVideoId(videoId) || (videoId || '').trim().replace(/^.*[?&]v=/, '').split('&')[0].split('?')[0];
  const cacheKey = CACHE_YT_ITEMS_PREFIX + plId;
  const localKey = 'qp_local_pl_items_yt_' + plId;

  let playlistItemId = knownPlaylistItemId;
  try {
    const raw = await AsyncStorage.getItem(cacheKey);
    if (raw) {
      const parsed: any[] = JSON.parse(raw);
      if (!playlistItemId) {
        const found = parsed.find((it) => it.id === cleanId || it.yt_id === cleanId || it.id === videoId);
        if (found?.playlistItemId) playlistItemId = found.playlistItemId;
      }
      const filtrados = parsed.filter((it) => it.id !== cleanId && it.yt_id !== cleanId && it.id !== videoId && it.yt_id !== videoId);
      await AsyncStorage.setItem(cacheKey, JSON.stringify(filtrados));
    }
    const rawLocal = await AsyncStorage.getItem(localKey);
    if (rawLocal) {
      const parsedL: any[] = JSON.parse(rawLocal);
      const filtradoL = parsedL.filter((it) => it.id !== cleanId && it.yt_id !== cleanId && it.id !== videoId);
      await AsyncStorage.setItem(localKey, JSON.stringify(filtradoL));
    }
  } catch (_) {}

  let enYt = false;
  let needsScopeUpgrade = false;
  try {
    const res = await ejecutarConTokenYouTube(async (tok) => {
      let targetItemId = playlistItemId;
      if (!targetItemId && cleanId) {
        const findR = await fetch(
          `https://www.googleapis.com/youtube/v3/playlistItems?part=id&playlistId=${encodeURIComponent(plId)}&videoId=${encodeURIComponent(cleanId)}&maxResults=1`,
          { headers: { Authorization: 'Bearer ' + tok } }
        );
        const findJson = await findR.json().catch(() => ({}));
        targetItemId = findJson?.items?.[0]?.id;
      }
      if (!targetItemId) return { status: 404, error: { message: 'playlistItemId no encontrado' } };
      const r = await fetch(`https://www.googleapis.com/youtube/v3/playlistItems?id=${encodeURIComponent(targetItemId)}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + tok },
      });
      if (r.status === 204 || r.ok) return { data: { deleted: true }, status: r.status };
      const json = await r.json().catch(() => ({}));
      return { status: r.status, error: json.error };
    });

    if (res.data?.deleted) enYt = true;
    else if (isScopeInsufficientError((res as any).status, res.error)) needsScopeUpgrade = true;
  } catch (_) {}

  return { ok: true, enYt, needsScopeUpgrade };
}

/**
 * Renombra una playlist en YouTube real y en la caché local.
 */
export async function renombrarPlaylistYouTube(playlistIdRaw: string, nuevoNombre: string): Promise<{ ok: boolean; enYt: boolean }> {
  const plId = playlistIdRaw.replace(/^yt_/, '');
  const titulo = nuevoNombre.trim();
  let enYt = false;
  try {
    const res = await ejecutarConTokenYouTube(async (tok) => {
      const r = await fetch('https://www.googleapis.com/youtube/v3/playlists?part=snippet', {
        method: 'PUT',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: plId, snippet: { title: titulo } }),
      });
      const json = await r.json().catch(() => ({}));
      return { data: json, status: r.status, error: json.error };
    });
    if (res.data?.id) enYt = true;
  } catch {}

  try {
    const raw = await AsyncStorage.getItem(CACHE_YT_LISTAS_KEY);
    if (raw) {
      const list = JSON.parse(raw);
      const updated = list.map((p: any) => (p.id === playlistIdRaw ? { ...p, nombre: titulo } : p));
      await AsyncStorage.setItem(CACHE_YT_LISTAS_KEY, JSON.stringify(updated));
    }
  } catch {}

  return { ok: true, enYt };
}

/**
 * Elimina una playlist en YouTube real y limpia su caché local.
 */
export async function eliminarPlaylistYouTube(playlistIdRaw: string): Promise<{ ok: boolean; enYt: boolean }> {
  const plId = playlistIdRaw.replace(/^yt_/, '');
  let enYt = false;
  try {
    const res = await ejecutarConTokenYouTube(async (tok) => {
      const r = await fetch(`https://www.googleapis.com/youtube/v3/playlists?id=${encodeURIComponent(plId)}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + tok },
      });
      if (r.status === 204 || r.ok) return { data: { deleted: true }, status: r.status };
      const json = await r.json().catch(() => ({}));
      return { status: r.status, error: json.error };
    });
    if (res.data?.deleted) enYt = true;
  } catch {}

  try {
    const raw = await AsyncStorage.getItem(CACHE_YT_LISTAS_KEY);
    if (raw) {
      const list = JSON.parse(raw);
      await AsyncStorage.setItem(CACHE_YT_LISTAS_KEY, JSON.stringify(list.filter((p: any) => p.id !== playlistIdRaw)));
    }
    await AsyncStorage.removeItem(CACHE_YT_ITEMS_PREFIX + plId);
  } catch {}

  return { ok: true, enYt };
}

/**
 * Obtiene el access_token actual de YouTube guardado localmente.
 */
export async function obtenerTokenYouTube(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem('qp_yt_access_token');
  } catch {
    return null;
  }
}

/**
 * Refresca el access_token de YouTube contra el endpoint backend /oauth/refresh
 * usando el refresh_token persistido. Actualiza AsyncStorage y devuelve el nuevo token.
 */
export async function refrescarTokenYouTube(): Promise<string | null> {
  try {
    const refreshToken = await AsyncStorage.getItem('qp_yt_refresh_token');
    if (!refreshToken) return null;

    const base = API_URL.replace(/\/+$/, '');
    const res = await fetch(`${base}/oauth/refresh?refresh_token=${encodeURIComponent(refreshToken)}`);
    const data = await res.json();

    if (data.ok && data.access_token) {
      await AsyncStorage.setItem('qp_yt_access_token', data.access_token);
      return data.access_token;
    }
  } catch (e) {
    console.warn('[youtubeAuth] Error al renovar token YouTube:', e);
  }
  return null;
}

/**
 * Ejecuta una consulta a la API de YouTube. Si detecta error 401 (token expirado),
 * renueva automáticamente el token en segundo plano y reintenta la consulta una vez.
 */
export async function ejecutarConTokenYouTube<T>(
  fn: (token: string) => Promise<{ data?: T; status?: number; error?: any }>
): Promise<{ data?: T; status?: number; error?: any }> {
  let token = await obtenerTokenYouTube();
  if (!token) {
    // Intentar refrescar si existe refresh_token aunque falte el access_token
    token = await refrescarTokenYouTube();
  }
  if (!token) return { status: 401, error: new Error('Sin token de YouTube') };

  let res = await fn(token);

  // Si falló por 401 Unauthorized o credenciales inválidas, renovar y reintentar
  const es401 =
    res.status === 401 ||
    res.error?.code === 401 ||
    res.error?.status === 'UNAUTHENTICATED' ||
    String(res.error?.message || '').toLowerCase().includes('credential');

  if (es401) {
    console.log('[youtubeAuth] Token expirado (401), renovando automáticamente...');
    const nuevoToken = await refrescarTokenYouTube();
    if (nuevoToken) {
      res = await fn(nuevoToken);
    }
  }

  return res;
}

/**
 * Carga los items de una lista de YouTube con caché offline inmediato.
 * Nunca devuelve vacío si hay canciones cacheadas previamente.
 */
export async function obtenerItemsPlaylistYouTube(
  playlistIdRaw: string,
  onFresh?: (items: any[]) => void
): Promise<any[]> {
  const plId = playlistIdRaw.replace(/^yt_/, '');
  const cacheKey = CACHE_YT_ITEMS_PREFIX + plId;

  // 1. Cargar caché previo de inmediato
  let itemsPrevios: any[] = [];
  try {
    const raw = await AsyncStorage.getItem(cacheKey);
    if (raw) {
      itemsPrevios = JSON.parse(raw);
    }
  } catch {}

  // 2. Ejecutar fetch en segundo plano con renovación transparente de token
  const fetchPromesa = (async () => {
    try {
      const resp = await ejecutarConTokenYouTube(async (tok) => {
        let all: any[] = [];
        let pageToken = '';
        let lastError: any = null;
        let lastStatus = 200;

        do {
          const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=${plId}&maxResults=50${
            pageToken ? '&pageToken=' + pageToken : ''
          }`;
          const r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
          lastStatus = r.status;
          const json = await r.json();

          if (json.error) {
            lastError = json.error;
            break;
          }

          const items = (json.items || []).map((it: any) => ({
            id: it.snippet?.resourceId?.videoId || it.id,
            yt_id: it.snippet?.resourceId?.videoId || it.id,
            playlistItemId: it.id,
            title: it.snippet?.title || '(sin título)',
            channel: it.snippet?.videoOwnerChannelTitle || '',
            thumb:
              it.snippet?.thumbnails?.medium?.url ||
              it.snippet?.thumbnails?.default?.url ||
              `https://i.ytimg.com/vi/${it.snippet?.resourceId?.videoId || it.id}/mqdefault.jpg`,
            duration: 0,
          }));

          all = [...all, ...items];
          pageToken = json.nextPageToken || '';
        } while (pageToken);

        if (lastError && all.length === 0) {
          return { status: lastStatus, error: lastError };
        }

        return { data: all, status: 200 };
      });

      if (resp.data && Array.isArray(resp.data)) {
        // Fusionar con caché previo para no perder canciones recién añadidas en cola pendiente
        const ids = new Set(resp.data.map((x: any) => x.id || x.yt_id));
        const merged = [...resp.data];
        for (const prev of itemsPrevios) {
          const k = prev.id || prev.yt_id;
          if (k && !ids.has(k)) {
            ids.add(k);
            merged.push(prev);
          }
        }
        AsyncStorage.setItem(cacheKey, JSON.stringify(merged)).catch(() => {});
        if (onFresh) onFresh(merged);
        return merged;
      }
    } catch (e) {
      console.warn('[youtubeAuth] Error al actualizar items de lista YT:', e);
    }
    return itemsPrevios;
  })();

  if (itemsPrevios && itemsPrevios.length > 0) {
    fetchPromesa.catch(() => {});
    return itemsPrevios;
  }

  return await fetchPromesa;
}
