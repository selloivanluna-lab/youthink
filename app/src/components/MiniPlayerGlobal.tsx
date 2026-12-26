import React, { useEffect, useState } from 'react';
import {
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { playerStore, PlayerState } from '../lib/playerStore';
import { theme } from '../theme';
import { useRatings } from '../lib/ratingsStore';
import MarqueeText from './MarqueeText';

interface MiniPlayerGlobalProps {
  onPressExpand?: () => void;
  currentTab?: string;
}

// Altura por defecto de la barra de pestañas de React Navigation (bottom-tabs v6)
const TAB_BAR_HEIGHT = 49;

export default function MiniPlayerGlobal({ onPressExpand, currentTab }: MiniPlayerGlobalProps) {
  const [state, setState] = useState<PlayerState>(playerStore.getState());
  const insets = useSafeAreaInsets();
  const { getRating } = useRatings();

  useEffect(() => {
    return playerStore.subscribe((next) => {
      setState(next);
    });
  }, []);

  const { actual, reproduciendo, playerVisible, pos, dur } = state;

  if (playerVisible || !actual) {
    return null;
  }

  const currentActiveTab = state.activeTab || currentTab;

  // Si suena Library Crew y estamos dentro de la pesta?a Library Crew,
  // la propia pantalla ya muestra su barra completa con seekbar y ecualizador.
  if (actual.source === 'crew' && currentActiveTab === 'Library Crew') {
    return null;
  }

  // En Descargas, la propia pantalla maneja la reproducci?n local.
  if (actual.source === 'download' && currentActiveTab === 'Descargas') {
    return null;
  }

  // En Web, si la fuente NO es 'crew' ni 'download', el miniplayer de YouTube lo renderiza el portal
  // persistente de Buscar.tsx para mantener el iframe montado sin duplicar la interfaz.
  // En cambio en Android nativo, MiniPlayerGlobal es el ?NICO miniplayer y debe estar visible siempre al minimizar.
  if (Platform.OS === 'web' && actual.source !== 'crew' && actual.source !== 'download') {
    return null;
  }
  // El miniplayer debe flotar POR ENCIMA de la barra de pestañas en cualquier
  // dispositivo: la tab bar mide 49px + el inset inferior del sistema (gestos
  // Android ~24-48px o home indicator de iPhone ~34px). Sin el inset, el
  // miniplayer termina pisando los botones Play/Radio/Tempo en teléfonos
  // con navegación por gestos.
  const bottomOffset = Platform.OS === 'web'
    ? 86
    : TAB_BAR_HEIGHT + insets.bottom + 12;

  const handleExpand = () => {
    if (onPressExpand) onPressExpand();
    playerStore.abrirPlayer();
  };

  const progress = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;

  return (
    <View
      style={[
        s.container,
        Platform.OS === 'web'
          ? ({
              position: 'fixed',
              bottom: bottomOffset,
              left: 12,
              right: 12,
              maxWidth: 720,
              marginHorizontal: 'auto',
              zIndex: 99999,
            } as any)
          : {
              position: 'absolute',
              bottom: bottomOffset,
              left: 10,
              right: 10,
              zIndex: 9999,
            },
      ]}
    >
      <Pressable
        focusable={Platform.isTV}
        style={s.touchable}
        onPress={handleExpand}
      >
        {actual.thumb ? (
          <Image
            source={{ uri: actual.thumb }}
            style={s.thumb}
          />
        ) : (
          <View style={[s.thumb, s.thumbFallback]}>
            <Text style={{ fontSize: 20 }}>??</Text>
          </View>
        )}

        <View style={s.info}>
          <Text style={s.nowLabel}>{reproduciendo ? 'SONANDO AHORA' : 'EN PAUSA'}</Text>
          <MarqueeText
            text={actual.title || 'Reproduciendo'}
            style={s.title}
            speed={35}
          />
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text style={[s.artist, { flexShrink: 1 }]} numberOfLines={1}>
              {actual.channel || 'YouThink Music'}
            </Text>
            {getRating(actual.id) > 0 ? (
              <Text style={{ color: theme.colors.gold, fontSize: 11, fontWeight: '700' }}>
                ? {getRating(actual.id)}
              </Text>
            ) : null}
          </View>
        </View>

        <Pressable
          focusable={Platform.isTV}
          style={s.btnPrimary}
          onPress={(e) => {
            e.stopPropagation?.();
            playerStore.togglePlay();
          }}
          hitSlop={8}
        >
          <Text style={s.btnIcon}>{reproduciendo ? '?' : '?'}</Text>
        </Pressable>

        <Pressable
          focusable={Platform.isTV}
          style={s.btn}
          onPress={(e) => {
            e.stopPropagation?.();
            playerStore.cerrar();
          }}
          hitSlop={8}
        >
          <Text style={s.closeIcon}>?</Text>
        </Pressable>
      </Pressable>
      <View style={s.progressTrack}>
        <View style={[s.progressFill, { width: `${progress * 100}%` }]} />
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  container: {
    backgroundColor: 'rgba(18, 20, 24, 0.97)',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(229, 178, 31, 0.28)',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 16,
    elevation: 10,
    overflow: 'hidden',
  },
  touchable: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 10,
    gap: 10,
  },
  thumb: {
    width: 48,
    height: 48,
    borderRadius: 10,
    backgroundColor: '#000',
  },
  thumbFallback: {
    backgroundColor: '#181e26',
    alignItems: 'center',
    justifyContent: 'center',
  },
  info: {
    flex: 1,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  nowLabel: {
    color: theme.colors.gold,
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 1,
    marginBottom: 2,
  },
  title: {
    color: theme.colors.text,
    fontSize: 13,
    fontWeight: '700',
  },
  artist: {
    color: theme.colors.textDim,
    fontSize: 11,
    marginTop: 2,
  },
  btnPrimary: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(229,178,31,0.14)',
    borderWidth: 1,
    borderColor: 'rgba(229,178,31,0.25)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  btn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    justifyContent: 'center',
    alignItems: 'center',
  },
  btnIcon: {
    color: theme.colors.gold,
    fontSize: 18,
    fontWeight: '800',
    marginLeft: 1,
  },
  closeIcon: {
    color: theme.colors.textDim,
    fontSize: 16,
    fontWeight: '700',
  },
  progressTrack: {
    height: 3,
    backgroundColor: 'rgba(255,255,255,0.08)',
    width: '100%',
  },
  progressFill: {
    height: 3,
    backgroundColor: theme.colors.gold,
  },
});