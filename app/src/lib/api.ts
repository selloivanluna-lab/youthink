import { Platform } from 'react-native';
import { API_URL, QP_TOKEN } from '../config';
import { directInnerTubeSearch, getCachedSearch, setCachedSearch } from './directSearch';

export type YtResult = {
  id: string;
  title: string;
  url: string;
  duration: number;
  channel: string;
  thumb: string;
  /** Origen del resultado: video normal, Short o canción de YouTube Music. */
  kind?: 'video' | 'short' | 'song' | 'playlist' | 'album';
  source?: 'youtube' | 'crew' | 'download';
  itemCountText?: string;
  firstVideoId?: string;
  isAlbumVideo?: boolean;
  live?: boolean;
  views?: string;
  published?: string;
};

export type YtSearchResponse = {
  ok: boolean;
  results: YtResult[];
  /** Token para pedir la página siguiente (solo videos). */
  next?: string | null;
  counts?: { videos: number; songs: number };
};

export type CookieStatus = {
  ok: boolean;
  tiene_cookies: boolean;
  _renovado: number;
  _expira: number;
  sesiones: number;
};

export type BrowserSession = { ok: boolean; sid: string; url: string };

function authHeaders(): Record<string, string> {
  return {
    Authorization: 'Bearer ' + QP_TOKEN,
    'Content-Type': 'application/json',
  };
}

async function getJson<T>(path: string, timeoutMs = 15000, extSignal?: AbortSignal): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const cancelarExt = () => ctrl.abort();
  extSignal?.addEventListener('abort', cancelarExt);
  try {
    let r: Response;
    try {
      r = await fetch(API_URL + path, { headers: authHeaders(), signal: ctrl.signal, cache: 'no-store' });
    } catch (e: any) { throw friendlyNetError(e, !!extSignal?.aborted); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err: any = new Error((data as any)?.error || 'HTTP ' + r.status);
      err.status = r.status;
      throw err;
    }
    return data as T;
  } finally {
    clearTimeout(t);
    extSignal?.removeEventListener('abort', cancelarExt);
  }
}

async function postJson<T>(path: string, body: unknown, timeoutMs = 15000): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let r: Response;
    try {
      r = await fetch(API_URL + path, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify(body), signal: ctrl.signal, cache: 'no-store',
      });
    } catch (e: any) { throw friendlyNetError(e); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((data as any)?.error || 'HTTP ' + r.status);
    return data as T;
  } finally { clearTimeout(t); }
}

// Traduce timeouts y fallos de red a mensajes claros (evita "signal is aborted without reason").
function friendlyNetError(e: any, cancelado = false): Error {
  if (cancelado) {
    const err = new Error('Búsqueda cancelada');
    err.name = 'AbortError';
    return err;
  }
  if (e?.name === 'AbortError') {
    const err = new Error('El servidor tardó demasiado (puede estar despertando). Esperá unos segundos y reintentá.');
    err.name = 'TimeoutError';
    return err;
  }
  return new Error('No se pudo conectar con el servidor. Revisá tu conexión e intentá de nuevo.');
}

// Solo reintenta fallos transitorios: red caída, 429 y 5xx (cold start del server).
// No reintenta timeouts (duplicarían la espera), cancelaciones ni errores 4xx.
function esReintentable(e: any): boolean {
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return false;
  if (typeof e?.status === 'number') return e.status === 429 || e.status >= 500;
  return true;
}

// Reintenta con backoff progresivo. Útil para cold starts del server Fly (~3-4s de arranque).
async function withRetry<T>(fn: () => Promise<T>, tries = 3, baseMs = 1500): Promise<T> {
  let lastErr: any;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e: any) {
      lastErr = e;
      if (!esReintentable(e) || i === tries - 1) throw lastErr;
      await new Promise((r) => setTimeout(r, baseMs * (i + 1))); // 1.5s, 3s, 4.5s
    }
  }
  throw lastErr;
}

export type CrewTrack = {
  id: string;
  crew_id: string;
  uploaded_by: string;
  title: string;
  artist: string;
  audio_url: string;
  cover_url: string | null;
  duration: number | null;
  file_size: number | null;
  key: string;
  created_at: string;
};

export const api = {
  health: () => getJson<{ ok: boolean; ytdlp: boolean; ffmpeg: boolean; deno: boolean }>('/api/health', 8000),

  // Precalienta el backend de Render en frío (usado antes de OAuth / al abrir la app)
  // para evitar la pantalla "Application loading..." al volver de Google.
  wakeBackend: async (waitReady = false, maxWaitMs = 22000): Promise<boolean> => {
    const deadline = Date.now() + maxWaitMs;
    const tries = waitReady ? 4 : 1;
    for (let i = 0; i < tries; i++) {
      const remaining = deadline - Date.now();
      if (remaining <= 500) break;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.min(8000, remaining));
      try {
        const r = await fetch(`${API_URL}/api/health`, { cache: 'no-store', signal: ctrl.signal });
        if (r.ok) {
          const data = await r.json().catch(() => null);
          if (data?.ok) return true;
        }
      } catch (_) {
      } finally {
        clearTimeout(timer);
      }
      if (!waitReady || i === tries - 1) break;
      await new Promise((res) => setTimeout(res, 1200));
    }
    return false;
  },

  search: async (
    q: string,
    n = 20,
    type: 'all' | 'videos' | 'songs' | 'playlists' = 'all',
    ct?: string | null,
    signal?: AbortSignal,
    onPartial?: (partial: YtSearchResponse) => void
  ): Promise<YtSearchResponse> => {
    const cached = getCachedSearch(q, n, type, ct);
    if (cached) return cached;

    const qs = `/api/ytsearch?q=${encodeURIComponent(q)}&n=${n}&type=${encodeURIComponent(type)}${
      ct ? `&ct=${encodeURIComponent(ct)}` : ''
    }`;

    // En Android/iOS nativo: consultamos YouTube InnerTube directo desde el teléfono
    // (~0.4-1.2s, sin despertar ni pasar por Render ni Python).
    if (Platform.OS !== 'web') {
      try {
        const direct = await directInnerTubeSearch(q, n, type, ct, signal, onPartial);
        if (direct?.results?.length > 0 || ct) return direct;
      } catch (e: any) {
        if (signal?.aborted) throw e;
      }
    }

    // Fallback (y camino principal en Web donde CORS bloquea youtube.com):
    // primero serverless rápido en Vercel (~400ms, sin cold-start) y último recurso Render.
    const vercelBase =
      Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://youthink.quepensabas.mov';
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort);
      try {
        const r = await fetch(vercelBase + qs, { cache: 'no-store', signal: ctrl.signal });
        if (r.ok) {
          const data = (await r.json().catch(() => null)) as YtSearchResponse | null;
          if (data?.results && (data.results.length > 0 || ct)) {
            setCachedSearch(q, n, type, ct, data);
            return data;
          }
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    } catch (e: any) {
      if (signal?.aborted) throw friendlyNetError(e, true);
    }

    const renderRes = await withRetry(() => getJson<YtSearchResponse>(qs, 20000, signal), 2, 1200);
    if (renderRes?.results?.length) setCachedSearch(q, n, type, ct, renderRes);
    return renderRes;
  },

  // preview necesita yt-dlp + ffmpeg — puede demorar en servidor cloud.
  // Presupuesto corto: si el backend está bloqueado por YouTube, mejor fallar
  // rápido y usar el enlace directo.
  preview: (id: string) =>
    withRetry(() => getJson<{ ok: boolean; clip: string }>(`/api/ytpreview?id=${encodeURIComponent(id)}`, 22000), 1, 2000),

  // URL absoluta para expo-video. El token va en la URL (los reproductores no mandan headers).
  clipUrl: (id: string) => `${API_URL}/api/clip?id=${encodeURIComponent(id)}&token=${encodeURIComponent(QP_TOKEN)}`,

  // Modo solo audio (ahorra datos en 4G).
  previewAudio: (id: string) =>
    withRetry(() => getJson<{ ok: boolean; audio: string }>(`/api/audio?id=${encodeURIComponent(id)}`, 18000)),
  audioClipUrl: (id: string) =>
    `${API_URL}/api/aclip?id=${encodeURIComponent(id)}&token=${encodeURIComponent(QP_TOKEN)}`,

  playlist: (id: string) =>
    withRetry(() =>
      getJson<{ ok: boolean; id: string; title: string; channel?: string; tracks: YtResult[] }>(
        '/api/ytplaylist?id=' + encodeURIComponent(id),
        25000
      ), 2, 1500
    ),

  radio: (seed: string, n = 25) =>
    getJson<{ ok: boolean; tracks: YtResult[] }>(`/api/radio?seed=${encodeURIComponent(seed)}&n=${n}`),

  getCookies: () => getJson<{ ok: boolean; cookies: Record<string, unknown> }>('/api/cookies'),
  saveCookies: (youtube: string) =>
    postJson<{ ok: boolean; _renovado: number; _expira: number }>('/api/cookies', { youtube }),

  // Cookie Keeper (Plan B: navegador remoto en el backend)
  cookieStatus: () => getJson<CookieStatus>('/api/cookies/status'),
  refreshCookies: () => getJson<{ ok: boolean; cookies: number; logueado: boolean; _renovado: number; _expira: number }>('/api/cookies/refresh'),
  startBrowserSession: (url?: string) =>
    postJson<BrowserSession>('/api/browser/session', url ? { url } : {}),
  closeBrowserSession: (sid: string) => postJson<{ ok: boolean }>('/api/browser/close', { sid }),
  browserWsUrl: (sid: string) =>
    API_URL.replace(/^http/, 'ws') + '/ws/browser?sid=' + encodeURIComponent(sid) + '&token=' + encodeURIComponent(QP_TOKEN),

  // Headers para fuentes de expo-video.
  mediaHeaders: () => ({ Authorization: 'Bearer ' + QP_TOKEN }),

  // -- Crew Vault (Cloudflare R2) -------------------------------------------

  // Upload completo proxeado por el server (sin CORS issues en web/iPhone)
  crewUpload: async (params: { fileUri: string; filename: string; contentType: string; title: string; artist?: string; crew_id?: string; uploaded_by?: string; onProgress?: (pct: number) => void }) => {
    const { fileUri, filename, contentType, title, artist = '', crew_id = 'main', uploaded_by = '', onProgress } = params;
    onProgress?.(5);
    // Resolver el archivo: en Android puede ser content:// URI
    let blob: Blob;
    try {
      const fileResp = await fetch(fileUri);
      blob = await fileResp.blob();
    } catch (e: any) {
      throw new Error('No se pudo leer el archivo: ' + (e?.message || e));
    }
    onProgress?.(15);
    const form = new FormData();
    form.append('file', blob, filename);
    form.append('title', title);
    form.append('artist', artist);
    form.append('crew_id', crew_id);
    form.append('uploaded_by', uploaded_by);

    // Usar XHR para tener progreso de subida real en vez de saltar de 15% a 95%
    return new Promise<{ ok: boolean; track: CrewTrack }>((resolve, reject) => {
      const xhr = new (globalThis as any).XMLHttpRequest();
      xhr.open('POST', API_URL + '/api/crew/upload');
      xhr.setRequestHeader('Authorization', 'Bearer ' + QP_TOKEN);
      xhr.timeout = 300000; // 5 min
      xhr.upload.onprogress = (e: any) => {
        if (e.lengthComputable) {
          // 15% a 92%: progreso real de subida
          onProgress?.(15 + Math.round((e.loaded / e.total) * 77));
        }
      };
      xhr.onload = () => {
        onProgress?.(95);
        try {
          const data = JSON.parse(xhr.responseText);
          if (xhr.status >= 200 && xhr.status < 300 && data?.ok) {
            onProgress?.(100);
            resolve(data as { ok: boolean; track: CrewTrack });
          } else {
            reject(new Error(data?.error || 'HTTP ' + xhr.status));
          }
        } catch (e) {
          reject(new Error('Respuesta inválida del servidor'));
        }
      };
      xhr.onerror = () => reject(new Error('Error de red al subir el archivo'));
      xhr.ontimeout = () => reject(new Error('Tiempo agotado al subir (>5 min)'));
      xhr.send(form);
    });
  },

  crewGetUploadUrl: (params: { filename: string; contentType?: string; title: string; artist?: string; crew_id?: string; uploaded_by?: string }) =>
    withRetry(() => postJson<{ ok: boolean; uploadUrl: string; key: string; contentType: string }>('/api/crew/upload-url', params)),

  crewSaveTrack: (params: { key: string; title: string; artist?: string; cover_url?: string | null; duration?: number | null; file_size?: number | null; crew_id?: string; uploaded_by?: string }) =>
    withRetry(() => postJson<{ ok: boolean; track: CrewTrack }>('/api/crew/track', params)),

  crewListTracks: (crew_id = 'main') =>
    withRetry(() => getJson<{ ok: boolean; tracks: CrewTrack[] }>(`/api/crew/tracks?crew_id=${encodeURIComponent(crew_id)}`), 3, 2000),

  crewDeleteTrack: (id: string) =>
    fetch(API_URL + `/api/crew/track/${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: authHeaders(),
    }).then(r => r.json() as Promise<{ ok: boolean }>),
};
