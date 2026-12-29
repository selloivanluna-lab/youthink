import React, { useCallback, useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  ActivityIndicator, AppState, Image, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { supabase } from '../lib/supabase';
import { api } from '../lib/api';
import { theme } from '../theme';
import { getPlaylists, getPlaylistItemsDetailed, createPlaylist, deletePlaylist, removeFromPlaylist, Playlist, PlaylistItem } from '../lib/playlists';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { obtenerItemsPlaylistYouTube, obtenerListasYouTubeDetallado, crearPlaylistYouTube, eliminarItemPlaylistYouTube, verificarPermisoEscrituraYouTube, procesarColaPendienteYouTube, refrescarTokenYouTube, mensajeAmigableErrorYT } from '../lib/youtubeAuth';
import SharePlaylistModal from '../components/SharePlaylistModal';
import { SharePlaylistPayload } from '../lib/sharePlaylist';

type UserInfo = {
  id: string;
  email?: string;
  full_name?: string;
  avatar_url?: string;
};

// Los mensajes de error de Google/Supabase son técnicos y en inglés.
// En la app solo mostramos copia clara en español.
function mensajeAmigable(err: any, fallback: string): string {
  const raw = String(err?.message || err || '').toLowerCase();
  if (!raw || raw.includes('network request failed') || raw.includes('fetch failed')) {
    return 'No pudimos conectar. Revisá tu internet e intentá de nuevo.';
  }
  if (/credential|authentication|unauthenticated|oauth|token|401|invalid_grant/.test(raw)) {
    return 'Tu sesión venció. Volvé a iniciar sesión para continuar.';
  }
  return fallback;
}

export default function Sesion() {
  const navigation = useNavigation();
  const [user, setUser] = useState<UserInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState('');
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [cargandoPlaylists, setCargandoPlaylists] = useState(false);
  const [listaSeleccionada, setListaSeleccionada] = useState<Playlist | null>(null);
  const [itemsLista, setItemsLista] = useState<PlaylistItem[]>([]);
  const [cargandoItems, setCargandoItems] = useState(false);
  const [errorItems, setErrorItems] = useState('');
  const [itemsOffline, setItemsOffline] = useState(false);
  // Evita que la respuesta de una lista lenta pise la lista que el usuario abrió después.
  const itemsReqRef = useRef(0);

  const [nuevaLista, setNuevaLista] = useState('');
  const [creandoLista, setCreandoLista] = useState(false);
  const [errorMisListas, setErrorMisListas] = useState('');
  const [errorListasYT, setErrorListasYT] = useState('');
  const [vinculandoYT, setVinculandoYT] = useState(false);
  const [ytToken, setYtToken] = useState<string | null>(null);
  const [ytTokenExpirado, setYtTokenExpirado] = useState(false);
  const [ytSoloLectura, setYtSoloLectura] = useState(false);
  const [listasYT, setListasYT] = useState<Playlist[]>([]);
  const [cargandoYT, setCargandoYT] = useState(false);
  const [ytListaSeleccionada, setYtListaSeleccionada] = useState<Playlist | null>(null);
  const [ytItems, setYtItems] = useState<any[]>([]);
  const [cargandoYTItems, setCargandoYTItems] = useState(false);
  const [shareTarget, setShareTarget] = useState<SharePlaylistPayload | null>(null);
  const [crearEnYouTube, setCrearEnYouTube] = useState(true);

  const cargarPerfilGoogle = async (tok: string) => {
    try {
      const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: 'Bearer ' + tok },
      });
      const info = await res.json();
      if (info && (info.email || info.name)) {
        setUser((prev) => ({
          id: info.sub || prev?.id || 'google_yt',
          email: info.email || prev?.email || '',
          full_name: info.name || prev?.full_name || '',
          avatar_url: info.picture || prev?.avatar_url || '',
        }));
        AsyncStorage.setItem('qp_user_profile', JSON.stringify(info)).catch(() => {});
        if (info.email) AsyncStorage.setItem('qp_user_email', info.email).catch(() => {});
      }
    } catch (e) {}
  };

  // Cargar token guardado de YouTube y perfil al iniciar
  useEffect(() => {
    AsyncStorage.getItem('qp_user_profile').then((raw) => {
      if (raw) {
        try {
          const info = JSON.parse(raw);
          setUser((prev) => prev || {
            id: info.sub || 'google_yt',
            email: info.email,
            full_name: info.name,
            avatar_url: info.picture,
          });
        } catch (e) {}
      }
    });

    AsyncStorage.getItem('qp_yt_access_token').then((token) => {
      if (token) {
        setYtToken(token);
        cargarListasYouTube(token);
        cargarPerfilGoogle(token);
      }
    });

    // En web (iPhone Safari): capturar tokens de YouTube que vienen en el hash de la URL
    // después del redirect OAuth (youthink.quepensabas.mov/#yt_token=...&yt_refresh=...)
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const hash = window.location.hash;
      if (hash && hash.includes('yt_token=')) {
        const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
        const yt_token = params.get('yt_token');
        const yt_refresh = params.get('yt_refresh');
        if (yt_token) {
          AsyncStorage.setItem('qp_yt_access_token', yt_token).catch(() => {});
          if (yt_refresh) AsyncStorage.setItem('qp_yt_refresh_token', yt_refresh).catch(() => {});
          setYtToken(yt_token);
          setYtTokenExpirado(false);
          cargarListasYouTube(yt_token);
          cargarPerfilGoogle(yt_token);
          window.history.replaceState(null, '', window.location.pathname);
        }
      }
    }
  }, []);

  const GOOGLE_CLIENT_ID = '74282824783-2r4cqfks9u5vgpmgap09o7jk0dvpq622.apps.googleusercontent.com';

  const conectarYouTubeDirecto = async () => {
    setVinculandoYT(true);
    setErrorListasYT('');
    try {
      // Despertar el callback OAuth en Render ANTES de abrir Google: evita la
      // pantalla de carga de Render ("Application loading") cuando Google vuelve.
      await api.wakeBackend(true, 22000).catch(() => false);
      const redirectUri = 'https://youthink-1.onrender.com/oauth/callback';
      // Permiso completo de YouTube + perfil básico para mostrar usuario conectado
      const scope = encodeURIComponent('https://www.googleapis.com/auth/youtube openid email profile');
      // En web: pasamos state=web para que el server redirija a youthink.quepensabas.mov en vez de youthink://
      const isWeb = Platform.OS === 'web';
      const state = isWeb ? encodeURIComponent('web') : encodeURIComponent('native');
      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}&access_type=offline&prompt=consent&state=${state}`;
      await Linking.openURL(authUrl);
    } catch (e: any) {
      setErrorListasYT(mensajeAmigable(e, 'No se pudo conectar con YouTube.'));
    } finally {
      setVinculandoYT(false);
    }
  };

  // Renovación en un toque: primero intenta renovar el token sin abrir navegador;
  // si no se puede, abre el login de Google para volver a vincular la cuenta.
  const renovarYouTube = async () => {
    const nuevo = await refrescarTokenYouTube();
    if (nuevo) {
      setYtToken(nuevo);
      await cargarListasYouTube(nuevo, true);
      return;
    }
    await conectarYouTubeDirecto();
  };

  const desconectarYouTube = async () => {
    await AsyncStorage.multiRemove(['qp_yt_access_token', 'qp_yt_refresh_token', 'qp_yt_has_write_scope']);
    setYtToken(null);
    setYtTokenExpirado(false);
    setYtSoloLectura(false);
    setListasYT([]);
    setYtListaSeleccionada(null);
    setYtItems([]);
  };

  const verItemsYT = async (lista: Playlist) => {
    // Toggle: si ya estaba abierta, cerrar
    if (ytListaSeleccionada?.id === lista.id) {
      setYtListaSeleccionada(null);
      setYtItems([]);
      return;
    }
    setYtListaSeleccionada(lista);
    setYtItems([]);
    if (!ytToken) return;
    setCargandoYTItems(true);
    try {
      // Usar obtenerItemsPlaylistYouTube: carga caché offline inmediato y refresca en fondo
      const items = await obtenerItemsPlaylistYouTube(lista.id, (frescos) => {
        setYtItems(frescos);
      });
      setYtItems(items);
    } catch (e) {
      console.warn('[YT Items]', e);
    }
    setCargandoYTItems(false);
  };

  // Carga las listas de YouTube del usuario con el access_token directo
  const cargarListasYouTube = async (token: string, force = false) => {
    setCargandoYT(true);
    setYtTokenExpirado(false);
    setErrorListasYT('');
    cargarPerfilGoogle(token);
    try {
      const res = await obtenerListasYouTubeDetallado({ force });
      if (res.error) {
        console.warn('[YT Playlists]', res.error);
        setErrorListasYT(res.error);
        setYtTokenExpirado(!!res.expirado);
      }
      setListasYT(res.listas as Playlist[]);
      verificarPermisoEscrituraYouTube()
        .then((info) => {
          setYtSoloLectura(info.hasToken && !info.hasWriteScope);
          if (info.hasWriteScope) {
            procesarColaPendienteYouTube().catch(() => {});
          }
        })
        .catch(() => {});
    } catch (e: any) {
      console.warn('[YT Playlists] Error:', e);
      setErrorListasYT(mensajeAmigableErrorYT(e));
    }
    setCargandoYT(false);
  };

  const handleCrearLista = async () => {
    const nom = nuevaLista.trim();
    if (!nom) return;
    setCreandoLista(true);
    try {
      if (ytToken && crearEnYouTube) {
        const ytRes = await crearPlaylistYouTube(nom);
        if (ytRes.ok && ytRes.playlist) {
          setListasYT((prev) => [ytRes.playlist as Playlist, ...prev.filter((p) => p.id !== ytRes.playlist!.id)]);
          setNuevaLista('');
          setCreandoLista(false);
          return;
        }
        if (ytRes.needsScopeUpgrade) {
          setYtSoloLectura(true);
        }
      }
      const pl = await createPlaylist(nom);
      pl.items_count = 0;
      setPlaylists((prev) => [pl, ...prev.filter((p) => p.id !== pl.id)]);
      setNuevaLista('');
    } catch {}
    setCreandoLista(false);
  };

  const cargarMisListas = async () => {
    setCargandoPlaylists(true);
    setErrorMisListas('');
    try {
      const data = await getPlaylists();
      setPlaylists(data);
    } catch (e: any) {
      setErrorMisListas(mensajeAmigable(e, 'No se pudieron cargar tus listas.'));
    }
    setCargandoPlaylists(false);
  };

  const verItems = async (p: Playlist, force = false) => {
    const req = ++itemsReqRef.current;
    setListaSeleccionada(p);
    setItemsLista([]);
    setErrorItems('');
    setCargandoItems(true);
    try {
      const { items, remoteOk } = await getPlaylistItemsDetailed(p.id, { force });
      if (req !== itemsReqRef.current) return;
      setItemsLista(items);
      setItemsOffline(!remoteOk);
      if (items.length === 0 && !remoteOk) {
        setErrorItems('No pudimos conectar con el servidor. Las canciones guardadas en este teléfono siguen acá.');
      }
    } catch (e: any) {
      if (req !== itemsReqRef.current) return;
      setErrorItems(mensajeAmigable(e, 'No se pudieron cargar las canciones'));
    }
    if (req === itemsReqRef.current) setCargandoItems(false);
  };

  const cerrarLista = () => {
    itemsReqRef.current++;
    setListaSeleccionada(null);
    setItemsLista([]);
    setErrorItems('');
  };

  const borrarItem = async (ytId: string) => {
    if (!listaSeleccionada) return;
    await removeFromPlaylist(listaSeleccionada.id, ytId);
    setItemsLista((prev) => prev.filter((it) => it.yt_id !== ytId));
    setPlaylists((prev) =>
      prev.map((p) =>
        p.id === listaSeleccionada.id
          ? { ...p, items_count: Math.max(0, (p.items_count ?? 1) - 1) }
          : p
      )
    );
  };

  const borrarItemYT = async (videoId: string) => {
    if (!ytListaSeleccionada) return;
    const cleanId = (videoId || '').trim().replace(/^.*[?&]v=/, '').split('&')[0].split('?')[0];
    const targetItem = ytItems.find((it) => it.id === cleanId || it.yt_id === cleanId || it.id === videoId);

    // 1. Eliminar inmediatamente del estado visual
    setYtItems((prev) => prev.filter((it) => it.id !== cleanId && it.yt_id !== cleanId && it.id !== videoId));
    setListasYT((prev) =>
      prev.map((p) =>
        p.id === ytListaSeleccionada.id
          ? { ...p, items_count: Math.max(0, (p.items_count ?? 1) - 1) }
          : p
      )
    );

    // 2. Eliminar de YouTube real y caché local
    try {
      const res = await eliminarItemPlaylistYouTube(ytListaSeleccionada.id, cleanId || videoId, targetItem?.playlistItemId);
      if (res.needsScopeUpgrade) setYtSoloLectura(true);
    } catch (_) {}
  };

  const borrarLista = async (pId: string) => {
    await deletePlaylist(pId);
    setPlaylists((prev) => prev.filter((p) => p.id !== pId));
    if (listaSeleccionada?.id === pId) setListaSeleccionada(null);
  };

  // Carga la sesión actual al montar.
  useEffect(() => {
    // Primero resolvemos la sesión, luego cargamos las listas (evita race condition)
    supabase.auth.getUser().then(({ data }: any) => {
      if (data?.user) {
        const m = data.user.user_metadata || {};
        setUser({
          id: data.user.id,
          email: data.user.email,
          full_name: m.full_name || m.name || '',
          avatar_url: m.avatar_url || m.picture || '',
        });
      }
      setLoading(false);
      // Cargar listas DESPUÉS de conocer el estado de sesión
      cargarMisListas();
    });

    // Escucha cambios de sesión (por ejemplo, después del redirect OAuth).
    const { data: sub } = supabase.auth.onAuthStateChange((_event: any, session: any) => {
      if (session?.user) {
        const m = session.user.user_metadata || {};
        setUser({
          id: session.user.id,
          email: session.user.email,
          full_name: m.full_name || m.name || '',
          avatar_url: m.avatar_url || m.picture || '',
        });
        // Al completar el login OAuth, recargar listas con el usuario ya autenticado
        cargarMisListas();
        // Capturar provider_token (access token de Google/YouTube)
        const tok = session.provider_token;
        if (tok) {
          AsyncStorage.setItem('qp_yt_access_token', tok).catch(() => {});
          if (session.provider_refresh_token) {
            AsyncStorage.setItem('qp_yt_refresh_token', session.provider_refresh_token).catch(() => {});
          }
          setYtToken(tok);
          cargarListasYouTube(tok);
          cargarPerfilGoogle(tok);
        }
      } else {
        // Si no hay sesión de Supabase, verificar si hay perfil o token de YouTube guardado localmente
        AsyncStorage.getItem('qp_user_profile').then((raw) => {
          if (raw) {
            try {
              const info = JSON.parse(raw);
              setUser({
                id: info.sub || 'google_yt',
                email: info.email,
                full_name: info.name,
                avatar_url: info.picture,
              });
            } catch (e) {}
          } else {
            setUser(null);
          }
        });
        AsyncStorage.getItem('qp_yt_access_token').then((tok) => {
          if (tok) {
            setYtToken(tok);
            cargarListasYouTube(tok);
          }
        });
      }
    });
    // Escucha de Deep Links cuando el navegador externo vuelve a la app
    const handleUrl = (event: { url: string }) => {
      const url = event.url;
      if (!url) return;

      // Retorno de YouTube OAuth directo (youthink://oauth2redirect#access_token=...&refresh_token=...)
      if (url.includes('oauth2redirect')) {
        const hashIdx = url.indexOf('#');
        const queryIdx = url.indexOf('?');
        const paramsStr = hashIdx !== -1 ? url.substring(hashIdx + 1) : queryIdx !== -1 ? url.substring(queryIdx + 1) : '';
        const params = new URLSearchParams(paramsStr);
        const access_token = params.get('access_token');
        const refresh_token = params.get('refresh_token');
        if (access_token) {
          AsyncStorage.setItem('qp_yt_access_token', access_token).catch(() => {});
          AsyncStorage.setItem('qp_yt_has_write_scope', '1').catch(() => {});
          if (refresh_token) {
            AsyncStorage.setItem('qp_yt_refresh_token', refresh_token).catch(() => {});
          }
          setYtToken(access_token);
          setYtTokenExpirado(false);
          setYtSoloLectura(false);
          setVinculandoYT(false);
          cargarListasYouTube(access_token, true);
        }
        return;
      }

      // Retorno de Supabase Auth (youthink://auth/callback)
      if (url.includes('auth/callback')) {
        const hashIdx = url.indexOf('#');
        const queryIdx = url.indexOf('?');
        const paramsStr = hashIdx !== -1 ? url.substring(hashIdx + 1) : queryIdx !== -1 ? url.substring(queryIdx + 1) : '';
        const params = new URLSearchParams(paramsStr);
        const access_token = params.get('access_token');
        const refresh_token = params.get('refresh_token');
        const provider_token = params.get('provider_token');
        if (access_token && refresh_token) {
          supabase.auth.setSession({ access_token, refresh_token }).then((res: any) => {
            const tok = provider_token || res.data?.session?.provider_token;
            if (tok) {
              AsyncStorage.setItem('qp_yt_access_token', tok).catch(() => {});
              setYtToken(tok);
              cargarListasYouTube(tok);
            }
            setSigning(false);
          }).catch(() => setSigning(false));
        } else {
          setSigning(false);
        }
      }
    };
    const linkingSub = Linking.addEventListener('url', handleUrl);
    Linking.getInitialURL().then((url) => { if (url) handleUrl({ url }); });

    return () => {
      sub.subscription.unsubscribe();
      linkingSub.remove();
    };
  }, []);

  // Refrescar listas propias y re-sincronizar tokens capturados cada vez que la pestaña vuelve al foco o la app regresa del navegador
  const sincronizarDesdeStorage = useCallback(() => {
    api.wakeBackend(false).catch(() => {});
    AsyncStorage.getItem('qp_yt_access_token').then((tok) => {
      if (tok && tok !== ytToken) {
        setYtToken(tok);
        setYtTokenExpirado(false);
        cargarListasYouTube(tok, true);
      }
    }).catch(() => {});
    AsyncStorage.getItem('qp_user_profile').then((raw) => {
      if (raw) {
        try {
          const info = JSON.parse(raw);
          setUser((prev) => prev || {
            id: info.sub || 'google_yt',
            email: info.email,
            full_name: info.name,
            avatar_url: info.picture,
          });
        } catch (_) {}
      }
    }).catch(() => {});
  }, [ytToken]);

  useEffect(() => {
    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') sincronizarDesdeStorage();
    });
    return () => appSub.remove();
  }, [sincronizarDesdeStorage]);

  useFocusEffect(
    useCallback(() => {
      cargarMisListas();
      sincronizarDesdeStorage();
    }, [sincronizarDesdeStorage])
  );

  const loginGoogle = async () => {
    setSigning(true);
    setError('');
    try {
      // Scheme oficial en app.json es "youthink"
      // En web: usamos el origen (raíz del dominio) para que Supabase redirija limpio
      // con el hash #access_token=... que detectSessionInUrl captura automáticamente.
      // En nativo (Android): deep link youthink://auth/callback
      const redirectTo =
        Platform.OS === 'web' && typeof window !== 'undefined'
          ? window.location.origin + '/'
          : 'youthink://auth/callback';

      const { data, error: e } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          skipBrowserRedirect: false,
          // Pedimos acceso completo de YouTube para ver, crear y modificar listas del usuario
          scopes: 'openid email profile https://www.googleapis.com/auth/youtube',
          queryParams: { access_type: 'offline', prompt: 'consent' },
        },
      });
      if (e) throw e;
      // En nativo, data.url contiene la URL de Google → la abrimos en el navegador del sistema.
      if (Platform.OS !== 'web' && data?.url) await Linking.openURL(data.url);
    } catch (e: any) {
      setError(mensajeAmigable(e, 'No se pudo iniciar sesión con Google'));
      setSigning(false);
    }
  };

  const logout = async () => {
    setSigning(true);
    await supabase.auth.signOut();
    setUser(null);
    setSigning(false);
  };

  if (loading) {
    return (
      <View style={s.center}>
        <ActivityIndicator color={theme.colors.gold} size="large" />
      </View>
    );
  }

  return (
    <ScrollView style={s.root} contentContainerStyle={s.content}>
      {/* Header */}
      <View style={s.hero}>
        <Text style={s.heroIcon}>🎵</Text>
        <Text style={s.heroTitle}>YouThink</Text>
        <Text style={s.heroSub}>Tu cuenta para guardar listas y descubrir música</Text>
      </View>

      {user ? (
        /* ── SESIÓN ACTIVA ── */
        <View style={s.card}>
          <View style={s.profileRow}>
            {user.avatar_url ? (
              <Image source={{ uri: user.avatar_url }} style={s.avatar} />
            ) : (
              <View style={s.avatarPlaceholder}>
                <Text style={s.avatarLetter}>{(user.full_name || user.email || '?')[0].toUpperCase()}</Text>
              </View>
            )}
            <View style={{ flex: 1 }}>
              {user.full_name ? <Text style={s.userName}>{user.full_name}</Text> : null}
              <Text style={s.userEmail}>{user.email}</Text>
            </View>
          </View>

          <View style={s.divider} />

          <View style={s.infoRow}>
            <Text style={s.infoIcon}>✅</Text>
            <Text style={s.infoText}>Sesión activa con Google</Text>
          </View>
          <View style={s.infoRow}>
            <Text style={s.infoIcon}>🎵</Text>
            <Text style={s.infoText}>Tus listas de reproducción se sincronizan automáticamente</Text>
          </View>

          <Pressable style={[s.btn, { backgroundColor: theme.colors.surface2, marginTop: 20 }]} onPress={logout} disabled={signing}>
            <Text style={[s.btnText, { color: theme.colors.textDim }]}>
              {signing ? 'Cerrando…' : 'Cerrar sesión'}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* ── SECCIÓN DE LISTAS DE REPRODUCCIÓN ── */}
      <View style={s.card}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <Text style={s.cardTitle}>📋 Mis listas de reproducción</Text>
          <Pressable onPress={cargarMisListas} style={{ padding: 4 }}>
            <Text style={{ color: theme.colors.gold, fontSize: 13, fontWeight: '700' }}>🔄 Actualizar</Text>
          </Pressable>
        </View>

        {/* Creador de nueva lista */}
        <View style={{ flexDirection: 'row', gap: 8, marginBottom: ytToken ? 8 : 14 }}>
          <TextInput
            style={{
              flex: 1,
              backgroundColor: theme.colors.surface2,
              color: theme.colors.text,
              borderRadius: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
              fontSize: 14,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
            placeholder="Nombre de nueva lista…"
            placeholderTextColor={theme.colors.textDim}
            value={nuevaLista}
            onChangeText={setNuevaLista}
            autoCorrect={false}
          />
          <Pressable
            style={{
              backgroundColor: theme.colors.gold,
              borderRadius: 8,
              paddingHorizontal: 14,
              justifyContent: 'center',
              alignItems: 'center',
              opacity: !nuevaLista.trim() || creandoLista ? 0.4 : 1,
            }}
            onPress={handleCrearLista}
            disabled={!nuevaLista.trim() || creandoLista}
          >
            {creandoLista ? (
              <ActivityIndicator color="#111" size="small" />
            ) : (
              <Text style={{ color: '#111', fontWeight: '800', fontSize: 13 }}>➕ Crear</Text>
            )}
          </Pressable>
        </View>

        {ytToken ? (
          <Pressable
            onPress={() => setCrearEnYouTube((v) => !v)}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 14 }}
          >
            <Text style={{ color: crearEnYouTube ? theme.colors.gold : theme.colors.textDim, fontSize: 12, fontWeight: '700' }}>
              {crearEnYouTube ? '☑️ Crear directamente en mi cuenta de YouTube' : '⬜ Crear solo en YouThink (local)'}
            </Text>
          </Pressable>
        ) : null}

        {cargandoPlaylists ? (
          <ActivityIndicator color={theme.colors.gold} style={{ marginVertical: 16 }} />
        ) : errorMisListas ? (
          <Text style={[s.err, { marginBottom: 8 }]}>⚠️ {errorMisListas}</Text>
        ) : playlists.length === 0 ? (
          <Text style={s.hint}>Todavía no tenés listas. Escribí un nombre arriba y tocá "➕ Crear" para armar tu primera lista.</Text>
        ) : (
          <View style={{ gap: 8 }}>
            {playlists.map((p) => {
              const estaAbierta = listaSeleccionada?.id === p.id;
              return (
                <View key={p.id} style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, padding: 12, backgroundColor: theme.colors.surface2 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Pressable style={{ flex: 1 }} onPress={() => estaAbierta ? cerrarLista() : verItems(p)}>
                      <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '700' }}>🎵 {p.nombre}</Text>
                      <Text style={{ color: theme.colors.textDim, fontSize: 12, marginTop: 2 }}>
                        {estaAbierta
                          ? (itemsLista.length > 0 ? `${itemsLista.length} canciones · Tocar para cerrar` : 'Tocar para cerrar')
                          : (p.items_count !== undefined ? `${p.items_count} ${p.items_count === 1 ? 'canción' : 'canciones'} · Tocar para ver` : 'Tocar para ver canciones')}
                      </Text>
                    </Pressable>
                    <Pressable
                      onPress={() => setShareTarget({ id: p.id, nombre: p.nombre, itemsCount: p.items_count, items: estaAbierta ? itemsLista as any : undefined })}
                      style={{ padding: 6 }}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.gold, fontSize: 15 }}>🔗</Text>
                    </Pressable>
                    <Pressable onPress={() => borrarLista(p.id)} style={{ padding: 6 }}>
                      <Text style={{ color: theme.colors.danger, fontSize: 14 }}>🗑️</Text>
                    </Pressable>
                  </View>

                  {estaAbierta ? (
                    <View style={{ marginTop: 12, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}>
                      {cargandoItems ? (
                        <ActivityIndicator color={theme.colors.gold} size="small" style={{ marginVertical: 8 }} />
                      ) : itemsLista.length === 0 ? (
                        <View style={{ gap: 8 }}>
                          <Text style={{ color: errorItems ? theme.colors.danger : theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>
                            {errorItems || 'Esta lista está vacía.'}
                          </Text>
                          <Pressable
                            style={{ alignSelf: 'flex-start', backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingVertical: 6, paddingHorizontal: 12 }}
                            onPress={() => verItems(p, true)}
                          >
                            <Text style={{ color: theme.colors.gold, fontSize: 12, fontWeight: '700' }}>🔄 Reintentar</Text>
                          </Pressable>
                        </View>
                      ) : (
                        <View style={{ gap: 8 }}>
                          {itemsLista.length > 0 && (
                            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 6 }}>
                              <Pressable
                                style={{ flex: 1, backgroundColor: theme.colors.gold, borderRadius: 8, paddingVertical: 8, alignItems: 'center' }}
                                onPress={() => {
                                  const queue = itemsLista.map((song) => ({
                                    id: song.yt_id,
                                    title: song.title,
                                    channel: song.channel,
                                    thumb: song.thumb,
                                    duration: song.duration || 0,
                                    kind: 'song' as const,
                                  }));
                                  (navigation.navigate as any)('Play', {
                                    autoPlayId: queue[0]?.id,
                                    autoPlayTitle: queue[0]?.title,
                                    autoPlayQueue: queue,
                                    autoPlayIndex: 0,
                                    autoShuffle: false,
                                  });
                                }}
                              >
                                <Text style={{ color: '#001b1f', fontWeight: '800', fontSize: 13 }}>▶ Reproducir todo</Text>
                              </Pressable>
                              <Pressable
                                style={{ backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.gold, borderRadius: 8, paddingVertical: 8, paddingHorizontal: 16, alignItems: 'center' }}
                                onPress={() => {
                                  const queue = itemsLista.map((song) => ({
                                    id: song.yt_id,
                                    title: song.title,
                                    channel: song.channel,
                                    thumb: song.thumb,
                                    duration: song.duration || 0,
                                    kind: 'song' as const,
                                  }));
                                  const rndIdx = Math.floor(Math.random() * queue.length);
                                  (navigation.navigate as any)('Play', {
                                    autoPlayId: queue[rndIdx]?.id,
                                    autoPlayTitle: queue[rndIdx]?.title,
                                    autoPlayQueue: queue,
                                    autoPlayIndex: rndIdx,
                                    autoShuffle: true,
                                  });
                                }}
                              >
                                <Text style={{ color: theme.colors.gold, fontWeight: '800', fontSize: 13 }}>🔀 Aleatorio</Text>
                              </Pressable>
                              <Pressable
                                style={{ backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: '#4CAF50', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 16, alignItems: 'center' }}
                                onPress={() => {
                                  const queue = itemsLista.map((song) => ({
                                    id: song.yt_id,
                                    title: song.title,
                                    channel: song.channel,
                                    thumb: song.thumb,
                                    duration: song.duration || 0,
                                    kind: 'song' as const,
                                  }));
                                  (navigation.navigate as any)('Play', {
                                    autoPlayId: queue[0]?.id,
                                    autoPlayTitle: queue[0]?.title,
                                    autoPlayQueue: queue,
                                    autoPlayIndex: 0,
                                    autoRadio: true,
                                  });
                                }}
                              >
                                <Text style={{ color: '#4CAF50', fontWeight: '800', fontSize: 13 }}>📻 Radio</Text>
                              </Pressable>
                            </View>
                          )}
                          {itemsLista.map((it, idx) => (
                            <Pressable
                              key={it.id}
                              style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 }}
                              onPress={() => {
                                const queue = itemsLista.map((song) => ({
                                  id: song.yt_id,
                                  title: song.title,
                                  channel: song.channel,
                                  thumb: song.thumb,
                                  duration: song.duration || 0,
                                    kind: 'song' as const,
                                }));
                                (navigation.navigate as any)('Play', {
                                  autoPlayId: it.yt_id,
                                  autoPlayTitle: it.title,
                                  autoPlayQueue: queue,
                                  autoPlayIndex: idx,
                                });
                              }}
                            >
                              <Image source={{ uri: it.thumb }} style={{ width: 44, height: 26, borderRadius: 4, backgroundColor: '#000' }} />
                              <View style={{ flex: 1 }}>
                                <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }} numberOfLines={1}>{it.title}</Text>
                                <Text style={{ color: theme.colors.textDim, fontSize: 11 }} numberOfLines={1}>{it.channel}</Text>
                              </View>
                              <Text style={{ color: theme.colors.gold, fontSize: 16 }}>▶</Text>
                              <Pressable onPress={(e) => { e.stopPropagation?.(); borrarItem(it.yt_id); }} style={{ padding: 4 }}>
                                <Text style={{ color: theme.colors.textDim, fontSize: 13 }}>✕</Text>
                              </Pressable>
                            </Pressable>
                          ))}
                        </View>
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* ── LISTAS DE YOUTUBE ── */}
      <View style={s.card}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <Text style={s.cardTitle}>▶️ Mis listas de YouTube</Text>
          {ytToken && (
            <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
              <Pressable onPress={() => cargarListasYouTube(ytToken, true)} style={{ padding: 4 }}>
                <Text style={{ color: theme.colors.gold, fontSize: 13, fontWeight: '700' }}>🔄</Text>
              </Pressable>
              <Pressable onPress={desconectarYouTube} style={{ padding: 4 }}>
                <Text style={{ color: theme.colors.danger, fontSize: 12 }}>Desconectar</Text>
              </Pressable>
            </View>
          )}
        </View>

        {ytSoloLectura && !ytTokenExpirado && (
          <View style={{ backgroundColor: 'rgba(212, 175, 55, 0.14)', borderWidth: 1, borderColor: theme.colors.gold, borderRadius: 8, padding: 10, marginBottom: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text style={{ color: theme.colors.gold, fontWeight: '700', fontSize: 13 }}>🔒 Permiso de solo lectura</Text>
              <Text style={{ color: theme.colors.textDim, fontSize: 11, marginTop: 2 }}>
                Re-vinculá una vez para habilitar guardar canciones en tus listas reales de YouTube.
              </Text>
            </View>
            <Pressable
              style={{ backgroundColor: theme.colors.gold, paddingVertical: 6, paddingHorizontal: 12, borderRadius: 6 }}
              onPress={conectarYouTubeDirecto}
            >
              <Text style={{ color: '#111', fontWeight: '800', fontSize: 12 }}>Habilitar</Text>
            </Pressable>
          </View>
        )}

        {ytTokenExpirado && (
          <View style={{ backgroundColor: 'rgba(212, 175, 55, 0.15)', borderWidth: 1, borderColor: theme.colors.gold, borderRadius: 8, padding: 10, marginBottom: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text style={{ color: theme.colors.gold, fontWeight: '700', fontSize: 13 }}>🔄 Volvé a conectar YouTube</Text>
              <Text style={{ color: theme.colors.textDim, fontSize: 11, marginTop: 2 }}>Un toque renueva tu sesión y actualiza tus listas.</Text>
            </View>
            <Pressable
              style={{ backgroundColor: theme.colors.gold, paddingVertical: 6, paddingHorizontal: 12, borderRadius: 6 }}
              onPress={renovarYouTube}
            >
              <Text style={{ color: '#111', fontWeight: '800', fontSize: 12 }}>Renovar</Text>
            </Pressable>
          </View>
        )}

        {!!errorListasYT && !ytTokenExpirado ? (
          <Text style={[s.err, { marginBottom: 8 }]}>⚠️ {errorListasYT}</Text>
        ) : null}

        {!ytToken ? (
          <View>
            <Text style={s.hint}>
              Conectá tu cuenta de YouTube directamente para ver y reproducir todas tus listas guardadas.
            </Text>
            <Pressable
              style={[s.googleBtn, { backgroundColor: '#FF0000', marginBottom: 6 }, vinculandoYT && { opacity: 0.7 }]}
              onPress={conectarYouTubeDirecto}
              disabled={vinculandoYT}
            >
              {vinculandoYT ? (
                <>
                  <ActivityIndicator color="#fff" size="small" />
                  <Text style={{ color: '#fff', fontSize: 15, fontWeight: '700' }}>Preparando conexión…</Text>
                </>
              ) : (
                <>
                  <Text style={{ color: '#fff', fontSize: 18, fontWeight: '900' }}>▶</Text>
                  <Text style={{ color: '#fff', fontSize: 15, fontWeight: '700' }}>Vincular cuenta de YouTube</Text>
                </>
              )}
            </Pressable>
          </View>
        ) : cargandoYT ? (
          <ActivityIndicator color={theme.colors.gold} style={{ marginVertical: 16 }} />
        ) : listasYT.length === 0 ? (
          <Text style={s.hint}>No se encontraron listas en tu cuenta de YouTube.</Text>
        ) : (
          <View style={{ gap: 8 }}>
            {listasYT.map((p) => {
              const abierta = ytListaSeleccionada?.id === p.id;
              return (
                <View key={p.id} style={{ borderWidth: 1, borderColor: abierta ? theme.colors.gold : theme.colors.border, borderRadius: 10, padding: 12, backgroundColor: theme.colors.surface2 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Pressable style={{ flex: 1 }} onPress={() => verItemsYT(p)}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <View style={{ flex: 1 }}>
                          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '700' }}>🎵 {p.nombre}</Text>
                          {p.items_count !== undefined && (
                            <Text style={{ color: theme.colors.textDim, fontSize: 12, marginTop: 2 }}>
                              {p.items_count} canciones · {abierta ? 'Tocar para cerrar' : 'Tocar para ver'}
                            </Text>
                          )}
                        </View>
                        <Text style={{ color: theme.colors.gold, fontSize: 18, marginRight: 8 }}>{abierta ? '▲' : '▼'}</Text>
                      </View>
                    </Pressable>
                    <Pressable
                      onPress={() => setShareTarget({ id: p.id, nombre: p.nombre, itemsCount: p.items_count })}
                      style={{ padding: 6 }}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.gold, fontSize: 16 }}>🔗</Text>
                    </Pressable>
                  </View>

                  {abierta && (
                    <View style={{ marginTop: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}>
                      {cargandoYTItems ? (
                        <ActivityIndicator color={theme.colors.gold} size="small" />
                      ) : ytItems.length === 0 ? (
                        <Text style={{ color: theme.colors.textDim, fontSize: 12, fontStyle: 'italic' }}>Lista vacía.</Text>
                      ) : (
                        <View style={{ gap: 8 }}>
                          {ytItems.length > 0 && (
                            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 6 }}>
                              <Pressable
                                style={{ flex: 1, backgroundColor: theme.colors.gold, borderRadius: 8, paddingVertical: 8, alignItems: 'center' }}
                                onPress={() => {
                                  const queue = ytItems.map((song) => ({
                                    id: song.id,
                                    title: song.title,
                                    channel: song.channel,
                                    thumb: song.thumb,
                                    duration: song.duration || 0,
                                    kind: 'song' as const,
                                  }));
                                  (navigation.navigate as any)('Play', {
                                    autoPlayId: queue[0]?.id,
                                    autoPlayTitle: queue[0]?.title,
                                    autoPlayQueue: queue,
                                    autoPlayIndex: 0,
                                    autoShuffle: false,
                                  });
                                }}
                              >
                                <Text style={{ color: '#001b1f', fontWeight: '800', fontSize: 13 }}>▶ Reproducir todo</Text>
                              </Pressable>
                              <Pressable
                                style={{ backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.gold, borderRadius: 8, paddingVertical: 8, paddingHorizontal: 16, alignItems: 'center' }}
                                onPress={() => {
                                  const queue = ytItems.map((song) => ({
                                    id: song.id,
                                    title: song.title,
                                    channel: song.channel,
                                    thumb: song.thumb,
                                    duration: song.duration || 0,
                                    kind: 'song' as const,
                                  }));
                                  const rndIdx = Math.floor(Math.random() * queue.length);
                                  (navigation.navigate as any)('Play', {
                                    autoPlayId: queue[rndIdx]?.id,
                                    autoPlayTitle: queue[rndIdx]?.title,
                                    autoPlayQueue: queue,
                                    autoPlayIndex: rndIdx,
                                    autoShuffle: true,
                                  });
                                }}
                              >
                                <Text style={{ color: theme.colors.gold, fontWeight: '800', fontSize: 13 }}>🔀 Aleatorio</Text>
                              </Pressable>
                              <Pressable
                                style={{ backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: '#4CAF50', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 16, alignItems: 'center' }}
                                onPress={() => {
                                  const queue = ytItems.map((song) => ({
                                    id: song.id,
                                    title: song.title,
                                    channel: song.channel,
                                    thumb: song.thumb,
                                    duration: song.duration || 0,
                                    kind: 'song' as const,
                                  }));
                                  (navigation.navigate as any)('Play', {
                                    autoPlayId: queue[0]?.id,
                                    autoPlayTitle: queue[0]?.title,
                                    autoPlayQueue: queue,
                                    autoPlayIndex: 0,
                                    autoRadio: true,
                                  });
                                }}
                              >
                                <Text style={{ color: '#4CAF50', fontWeight: '800', fontSize: 13 }}>📻 Radio</Text>
                              </Pressable>
                            </View>
                          )}
                          {ytItems.map((it, idx) => (
                            <Pressable
                              key={it.id}
                              style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
                              onPress={() => {
                                const queue = ytItems.map((song) => ({
                                  id: song.id,
                                  title: song.title,
                                  channel: song.channel,
                                  thumb: song.thumb,
                                  duration: song.duration || 0,
                                    kind: 'song' as const,
                                }));
                                (navigation.navigate as any)('Play', {
                                  autoPlayId: it.id,
                                  autoPlayTitle: it.title,
                                  autoPlayQueue: queue,
                                  autoPlayIndex: idx,
                                });
                              }}
                            >
                              {it.thumb ? (
                                <Image source={{ uri: it.thumb }} style={{ width: 56, height: 32, borderRadius: 4, backgroundColor: '#000' }} />
                              ) : (
                                <View style={{ width: 56, height: 32, borderRadius: 4, backgroundColor: theme.colors.surface }} />
                              )}
                              <View style={{ flex: 1 }}>
                                <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }} numberOfLines={1}>{it.title}</Text>
                                {it.channel ? <Text style={{ color: theme.colors.textDim, fontSize: 11 }} numberOfLines={1}>{it.channel}</Text> : null}
                              </View>
                              <Text style={{ color: theme.colors.gold, fontSize: 18 }}>▶</Text>
                              <Pressable onPress={(e) => { e.stopPropagation?.(); borrarItemYT(it.id); }} style={{ padding: 4 }}>
                                <Text style={{ color: theme.colors.textDim, fontSize: 13 }}>✕</Text>
                              </Pressable>
                            </Pressable>
                          ))}
                        </View>
                      )}
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        )}
      </View>

      {!user && (
        /* ── SIN SESIÓN ── */
        <View style={s.card}>
          <Text style={s.cardTitle}>Iniciá sesión</Text>
          <Text style={s.hint}>
            Usá tu cuenta de Google para guardar listas de reproducción y acceder desde cualquier dispositivo.
          </Text>

          {error ? <Text style={s.err}>{error}</Text> : null}

          <Pressable
            style={[s.googleBtn, signing && { opacity: 0.6 }]}
            onPress={loginGoogle}
            disabled={signing}
          >
            {signing ? (
              <ActivityIndicator color="#111" size="small" />
            ) : (
              <>
                <Text style={s.googleLetter}>G</Text>
                <Text style={s.googleText}>Continuar con Google</Text>
              </>
            )}
          </Pressable>

          <Text style={s.legal}>
            Al iniciar sesión aceptás los términos de uso. No compartimos tus datos con terceros.
          </Text>
        </View>
      )}

      {/* Info sobre la cuenta */}
      <View style={s.card}>
        <Text style={s.cardTitle}>¿Para qué sirve la cuenta?</Text>
        <View style={s.infoRow}><Text style={s.infoIcon}>📋</Text><Text style={s.infoText}>Guardar listas de reproducción personalizadas</Text></View>
        <View style={s.infoRow}><Text style={s.infoIcon}>⬇️</Text><Text style={s.infoText}>Historial de descargas sincronizado</Text></View>
        <View style={s.infoRow}><Text style={s.infoIcon}>🔄</Text><Text style={s.infoText}>Accedé desde cualquier dispositivo</Text></View>
        <View style={s.infoRow}><Text style={s.infoIcon}>⭐</Text><Text style={s.infoText}>Canciones favoritas siempre disponibles</Text></View>
      </View>

      <SharePlaylistModal
        visible={!!shareTarget}
        playlist={shareTarget}
        onClose={() => setShareTarget(null)}
      />
    </ScrollView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.colors.bg },
  content: { padding: 16, gap: 14, paddingBottom: 110 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.bg },

  hero: { alignItems: 'center', paddingVertical: 20 },
  heroIcon: { fontSize: 40, marginBottom: 6 },
  heroTitle: { color: theme.colors.gold, fontSize: 26, fontWeight: '900', letterSpacing: 0.5 },
  heroSub: { color: theme.colors.textDim, fontSize: 13, marginTop: 6, textAlign: 'center', lineHeight: 19 },

  card: {
    backgroundColor: theme.colors.surface,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: 18,
  },
  cardTitle: { color: theme.colors.text, fontSize: 16, fontWeight: '700', marginBottom: 8 },
  hint: { color: theme.colors.textDim, fontSize: 13, marginBottom: 18, lineHeight: 20 },
  err: { color: theme.colors.danger, fontSize: 13, marginBottom: 12 },

  profileRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  avatar: { width: 56, height: 56, borderRadius: 28, backgroundColor: theme.colors.surface2 },
  avatarPlaceholder: {
    width: 56, height: 56, borderRadius: 28,
    backgroundColor: theme.colors.gold,
    alignItems: 'center', justifyContent: 'center',
  },
  avatarLetter: { color: '#111', fontSize: 24, fontWeight: '900' },
  userName: { color: theme.colors.text, fontSize: 16, fontWeight: '700' },
  userEmail: { color: theme.colors.textDim, fontSize: 13, marginTop: 2 },

  divider: { height: 1, backgroundColor: theme.colors.border, marginVertical: 14 },

  infoRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 5 },
  infoIcon: { fontSize: 16, width: 22, textAlign: 'center' },
  infoText: { color: theme.colors.text, fontSize: 14, flex: 1, lineHeight: 20 },

  googleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    backgroundColor: '#fff',
    borderRadius: 10,
    paddingVertical: 13,
    paddingHorizontal: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 3,
    marginBottom: 14,
  },
  googleLetter: {
    color: '#4285F4',
    fontSize: 20,
    fontWeight: '900',
    fontStyle: 'italic',
    letterSpacing: -1,
  },
  googleText: { color: '#111', fontSize: 16, fontWeight: '700' },

  btn: { paddingVertical: 12, paddingHorizontal: 16, borderRadius: 10, alignItems: 'center' },
  btnText: { fontSize: 14, fontWeight: '600' },

  legal: { color: theme.colors.textDim, fontSize: 11, textAlign: 'center', lineHeight: 16 },
});
