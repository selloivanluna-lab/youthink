/**
 * Descargas.tsx — Pestaña de biblioteca offline de YouThink.
 * Muestra todos los tracks descargados (YouTube + Crew) con reproducción offline.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { deleteDownload, DownloadedTrack, getDownloads } from '../lib/downloads';
import { useFocusEffect } from '@react-navigation/native';
import { theme } from '../theme';
import { playerStore } from '../lib/playerStore';
import { useNativeAudio } from '../lib/nativeAudio';

function fmtBytes(b?: number): string {
  if (!b) return '';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('es-AR', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return iso;
  }
}

export default function Descargas() {
  const [tracks, setTracks] = useState<DownloadedTrack[]>([]);
  const [loading, setLoading] = useState(true);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const native = useNativeAudio();

  const cargar = useCallback(async () => {
    setLoading(true);
    const list = await getDownloads();
    setTracks(list);
    setLoading(false);
  }, []);

  useFocusEffect(
    useCallback(() => {
      playerStore.setState({ activeTab: 'Descargas' });
    }, [])
  );

  useEffect(() => {
    cargar();
  }, [cargar]);

  async function borrar(id: string, title: string) {
    const confirmar = async (): Promise<boolean> => {
      if (Platform.OS === 'web') {
        return (globalThis as any).confirm?.(`¿Eliminar "${title}" de tus descargas?`) ?? true;
      }
      return new Promise<boolean>((resolve) =>
        Alert.alert('Eliminar descarga', `¿Eliminar "${title}"?`, [
          { text: 'Cancelar', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Eliminar', style: 'destructive', onPress: () => resolve(true) },
        ])
      );
    };

    const ok = await confirmar();
    if (!ok) return;

    await deleteDownload(id);
    setTracks((prev) => prev.filter((t) => t.id !== id));
    if (playingId === id) {
      pararAudio();
    }
  }

  function pararAudio() {
    if (Platform.OS === 'web' && audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    } else {
      native.stop();
    }
    playerStore.setState({ reproduciendo: false });
    setPlayingId(null);
  }

  function registrarControlesDescargas(getTrack: () => DownloadedTrack | null) {
    playerStore.registerControls({
      togglePlay: () => {
        const t = getTrack();
        if (!t) return;
        if (Platform.OS === 'web') {
          const a = audioRef.current;
          if (!a) return;
          if (a.paused) { a.play().catch(() => {}); playerStore.setState({ reproduciendo: true }); }
          else { a.pause(); playerStore.setState({ reproduciendo: false }); }
          return;
        }
        const st = playerStore.getState();
        if (st.reproduciendo) { native.pause(); playerStore.setState({ reproduciendo: false }); }
        else { native.resume(); playerStore.setState({ reproduciendo: true }); }
      },
      abrirPlayer: () => {
        // Descargas no tiene modal de player; llevar al usuario a la pesta?a Descargas ya es suficiente.
      },
      cerrar: () => {
        pararAudio();
      },
    });
  }

  function reproducir(track: DownloadedTrack) {
    if (Platform.OS === 'web') {
      const audioUrl = track.localPath.startsWith('http') ? track.localPath : null;
      if (audioUrl) {
        if (playingId === track.id) {
          if (audioRef.current && !audioRef.current.paused) {
            audioRef.current.pause();
            playerStore.setState({ reproduciendo: false });
          } else if (audioRef.current) {
            audioRef.current.play();
            playerStore.setState({ reproduciendo: true });
          }
          return;
        }

        if (audioRef.current) {
          audioRef.current.pause();
          audioRef.current = null;
        }

        const audio = new (globalThis as any).Audio(audioUrl) as HTMLAudioElement;
        audioRef.current = audio;
        audio.play().catch((err: any) => {
          console.warn('[Descargas] Error reproduciendo audio web:', err);
        });
        setPlayingId(track.id);
        playerStore.setState({
          actual: {
            id: track.id,
            title: track.title,
            channel: track.artist,
            thumb: track.thumb || '',
            url: audioUrl,
            kind: 'song' as const,
            source: 'download' as const,
            duration: track.duration || 0,
          },
          reproduciendo: true,
          playerVisible: false,
        });
        registrarControlesDescargas(() => track);

        audio.onended = () => {
          setPlayingId(null);
          audioRef.current = null;
          playerStore.setState({ reproduciendo: false, actual: null, playerVisible: false });
        };
        return;
      }

      if (track.source === 'youtube') {
        playerStore.setState({
          actual: {
            id: track.id,
            title: track.title,
            channel: track.artist,
            thumb: track.thumb || '',
            url: `https://www.youtube.com/watch?v=${track.id}`,
            kind: 'song' as const,
            source: 'youtube' as const,
            duration: track.duration || 0,
          },
          reproduciendo: true,
          playerVisible: true,
        });
        setPlayingId(track.id);
        return;
      }

      (globalThis as any).alert?.(
        `"${track.title}" fue descargado por tu navegador. Podés encontrar el archivo en la carpeta Descargas de tu equipo.`
      );
      return;
    }

    // Android: si ya está reproduciendo este track, toggle play/pause
    if (playingId === track.id) {
      if (playerStore.getState().reproduciendo) {
        native.pause();
        playerStore.setState({ reproduciendo: false });
      } else {
        native.resume();
        playerStore.setState({ reproduciendo: true });
      }
      return;
    }

    // Reproducir offline con ExoPlayer directamente desde track.localPath
    native.play(track.localPath, track.title, track.artist, track.thumb || '');
    registrarControlesDescargas(() => track);
    playerStore.setState({
      actual: {
        id: track.id,
        title: track.title,
        channel: track.artist,
        thumb: track.thumb || '',
        url: track.localPath,
        kind: 'song' as const,
        source: 'download' as const,
        duration: track.duration || 0,
      },
      reproduciendo: true,
      playerVisible: false,
    });
    setPlayingId(track.id);
  }

  if (loading) {
    return (
      <View style={s.center}>
        <Text style={{ fontSize: 42, marginBottom: 10 }}>??</Text>
        <Text style={s.emptyTitle}>Cargando descargas?</Text>
        <Text style={s.dimText}>Buscando tu m?sica guardada en este dispositivo.</Text>
      </View>
    );
  }

  if (tracks.length === 0) {
    return (
      <View style={s.center}>
        <View style={s.emptyIconWrap}><Text style={{ fontSize: 44 }}>??</Text></View>
        <Text style={s.emptyTitle}>Todav?a no ten?s descargas</Text>
        <Text style={s.dimText}>
          Cuando guardes canciones desde Play o Library Crew, van a aparecer ac? para escucharlas sin internet.
        </Text>
      </View>
    );
  }

  return (
    <View style={s.container}>
      <View style={s.headerRow}>
        <View>
          <Text style={s.header}>Mis descargas</Text>
          <Text style={s.headerSub}>{tracks.length} {tracks.length === 1 ? 'tema guardado' : 'temas guardados'} para escuchar offline</Text>
        </View>
      </View>
      <FlatList
        data={tracks}
        keyExtractor={(t) => t.id}
        onRefresh={cargar}
        refreshing={loading}
        contentContainerStyle={{ paddingBottom: 100 }}
        renderItem={({ item }) => {
          const isPlaying = playingId === item.id;
          return (
            <View style={[s.row, isPlaying && s.rowActive]}>
              {item.thumb ? (
                <Image source={{ uri: item.thumb }} style={s.thumb} />
              ) : (
                <View style={[s.thumb, s.thumbFallback]}>
                  <Text style={{ fontSize: 22 }}>🎵</Text>
                </View>
              )}

              <View style={s.info}>
                <Text style={s.title} numberOfLines={1}>
                  {item.title}
                </Text>
                <Text style={s.sub} numberOfLines={1}>
                  {item.artist}
                </Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 3 }}>
                  <View style={s.badge}>
                    <Text style={s.badgeText}>
                      {item.source === 'crew' ? '👥 Crew' : '▶️ YouTube'}
                    </Text>
                  </View>
                  {item.fileSize ? (
                    <Text style={s.dimTextInline}>{fmtBytes(item.fileSize)}</Text>
                  ) : null}
                  <Text style={s.dimTextInline}>{fmtDate(item.downloadedAt)}</Text>
                </View>
              </View>

              <Pressable
                focusable={true}
                style={[s.btn, s.btnPlay]}
                onPress={() => reproducir(item)}
              >
                <Text style={{ fontSize: 18, color: theme.colors.gold }}>{isPlaying ? '?' : '?'}</Text>
              </Pressable>
              <Pressable
                focusable={true}
                style={s.btn}
                onPress={() => borrar(item.id, item.title)}
              >
                <Text style={{ fontSize: 20 }}>🗑️</Text>
              </Pressable>
            </View>
          );
        }}
      />
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.bg },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 36,
    backgroundColor: theme.colors.bg,
  },
  headerRow: {
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
  },
  header: {
    color: theme.colors.text,
    fontSize: 22,
    fontWeight: '800',
  },
  headerSub: {
    color: theme.colors.textDim,
    fontSize: 12,
    marginTop: 4,
  },
  emptyIconWrap: {
    width: 88,
    height: 88,
    borderRadius: 44,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  emptyTitle: {
    color: theme.colors.text,
    fontSize: 20,
    fontWeight: '700',
    marginBottom: 10,
    textAlign: 'center',
  },
  dimText: { color: theme.colors.textDim, fontSize: 13, textAlign: 'center', lineHeight: 20, maxWidth: 320 },
  dimTextInline: { color: theme.colors.textDim, fontSize: 12 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    gap: 4,
  },
  rowActive: {
    backgroundColor: 'rgba(229,178,31,0.06)',
  },
  thumb: { width: 60, height: 45, borderRadius: 5, marginRight: 10 },
  thumbFallback: {
    backgroundColor: theme.colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  info: { flex: 1, marginRight: 4 },
  title: { color: theme.colors.text, fontSize: 13, fontWeight: '600' },
  sub: { color: theme.colors.textDim, fontSize: 11, marginTop: 2 },
  badge: {
    backgroundColor: theme.colors.surface2,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: { color: theme.colors.textDim, fontSize: 10 },
  btn: { padding: 10 },
  btnPlay: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: 'rgba(229,178,31,0.10)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
  },
});
