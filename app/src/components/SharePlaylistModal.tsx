import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { theme } from '../theme';
import {
  buildPlaylistShareUrls,
  compartirPlaylistNativo,
  compartirPorWhatsApp,
  copiarTextoPortapapeles,
  isYouTubePlaylistId,
  publicarSnapshotPlaylist,
  SharePlaylistPayload,
} from '../lib/sharePlaylist';

type Props = {
  visible: boolean;
  playlist: SharePlaylistPayload | null;
  onClose: () => void;
};

export default function SharePlaylistModal({ visible, playlist, onClose }: Props) {
  const [publishing, setPublishing] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (!visible || !playlist) {
      setFeedback(null);
      return;
    }
    if (!playlist.isCrew && !isYouTubePlaylistId(playlist.id)) {
      setPublishing(true);
      publicarSnapshotPlaylist({ id: playlist.id, nombre: playlist.nombre }, playlist.items)
        .catch(() => {})
        .finally(() => setPublishing(false));
    }
  }, [visible, playlist?.id]);

  if (!playlist) return null;

  const { webUrl, ytUrl } = buildPlaylistShareUrls(playlist);
  const esYT = isYouTubePlaylistId(playlist.id);

  async function handleCopiarWeb() {
    if (!playlist) return;
    if (Platform.OS === 'web') {
      const ok = await copiarTextoPortapapeles(webUrl);
      setFeedback(ok ? '✅ Enlace copiado al portapapeles' : 'No se pudo copiar automáticamente');
    } else {
      await compartirPlaylistNativo(playlist);
    }
  }

  async function handleCopiarYT() {
    if (!ytUrl || !playlist) return;
    if (Platform.OS === 'web') {
      const ok = await copiarTextoPortapapeles(ytUrl);
      setFeedback(ok ? '✅ Enlace de YouTube copiado' : 'No se pudo copiar');
    } else {
      await Linking.openURL(ytUrl).catch(() => {});
    }
  }

  async function handleCompartir() {
    if (!playlist) return;
    const res = await compartirPlaylistNativo(playlist);
    if (res.copied) {
      setFeedback('✅ Enlace copiado al portapapeles');
    }
  }

  async function handleWhatsApp() {
    if (!playlist) return;
    try {
      await compartirPorWhatsApp(playlist);
    } catch {
      setFeedback('No se pudo abrir WhatsApp');
    }
  }

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable focusable={Platform.isTV} style={s.backdrop} onPress={onClose}>
        <Pressable focusable={Platform.isTV} style={s.panel} onPress={() => {}}>
          <Text style={s.title}>🔗 Compartir playlist</Text>

          <View style={s.headerCard}>
            <Text style={s.plName} numberOfLines={2}>
              {esYT ? '▶️ ' : playlist.isCrew ? '👥 ' : '🎵 '}
              {playlist.nombre}
            </Text>
            <Text style={s.plMeta}>
              {esYT ? 'Lista de YouTube' : playlist.isCrew ? 'Lista de Library Crew' : 'Lista de YouThink'}
              {playlist.itemsCount !== undefined ? ` · ${playlist.itemsCount} ${playlist.itemsCount === 1 ? 'tema' : 'temas'}` : ''}
            </Text>
          </View>

          {publishing ? (
            <View style={s.pubRow}>
              <ActivityIndicator color={theme.colors.gold} size="small" />
              <Text style={s.pubText}>Preparando enlace público…</Text>
            </View>
          ) : null}

          <View style={s.urlBox}>
            <Text style={s.urlLabel}>Enlace directo de YouThink:</Text>
            <Text style={s.urlText} selectable numberOfLines={2}>{webUrl}</Text>
          </View>

          {ytUrl ? (
            <View style={s.urlBox}>
              <Text style={s.urlLabel}>Enlace oficial de YouTube:</Text>
              <Text style={s.urlText} selectable numberOfLines={2}>{ytUrl}</Text>
            </View>
          ) : null}

          {feedback ? <Text style={s.feedback}>{feedback}</Text> : null}

          <View style={s.actions}>
            <Pressable focusable={Platform.isTV} style={s.primaryBtn} onPress={handleCompartir}>
              <Text style={s.primaryBtnText}>📤 Compartir enlace</Text>
            </Pressable>

            <View style={s.rowBtns}>
              <Pressable focusable={Platform.isTV} style={[s.secondaryBtn, { flex: 1 }]} onPress={handleCopiarWeb}>
                <Text style={s.secondaryBtnText}>
                  {Platform.OS === 'web' ? '📋 Copiar URL' : '📋 Copiar / Enviar'}
                </Text>
              </Pressable>

              <Pressable focusable={Platform.isTV} style={s.waBtn} onPress={handleWhatsApp}>
                <Text style={s.waBtnText}>💬 WhatsApp</Text>
              </Pressable>
            </View>

            {ytUrl ? (
              <Pressable focusable={Platform.isTV} style={s.secondaryBtn} onPress={handleCopiarYT}>
                <Text style={s.secondaryBtnText}>
                  {Platform.OS === 'web' ? '▶️ Copiar URL de YouTube' : '▶️ Abrir en YouTube'}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <Pressable focusable={Platform.isTV} style={s.closeBtn} onPress={onClose}>
            <Text style={s.closeBtnText}>Cerrar</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.72)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 18,
  },
  panel: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: theme.colors.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: 18,
    gap: 12,
  },
  title: {
    color: theme.colors.text,
    fontSize: 18,
    fontWeight: '800',
  },
  headerCard: {
    backgroundColor: theme.colors.surface2,
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  plName: {
    color: theme.colors.gold,
    fontSize: 15,
    fontWeight: '800',
  },
  plMeta: {
    color: theme.colors.textDim,
    fontSize: 12,
    marginTop: 3,
  },
  pubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pubText: {
    color: theme.colors.textDim,
    fontSize: 12,
  },
  urlBox: {
    backgroundColor: theme.colors.bg,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: 10,
    gap: 4,
  },
  urlLabel: {
    color: theme.colors.textDim,
    fontSize: 11,
    fontWeight: '700',
  },
  urlText: {
    color: theme.colors.text,
    fontSize: 12,
    fontFamily: Platform.OS === 'web' ? 'monospace' : undefined,
  },
  feedback: {
    color: '#6fcf97',
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'center',
  },
  actions: {
    gap: 8,
  },
  rowBtns: {
    flexDirection: 'row',
    gap: 8,
  },
  primaryBtn: {
    backgroundColor: theme.colors.gold,
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: 'center',
  },
  primaryBtnText: {
    color: '#111',
    fontSize: 14,
    fontWeight: '800',
  },
  secondaryBtn: {
    backgroundColor: theme.colors.surface2,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.border,
    paddingVertical: 10,
    paddingHorizontal: 12,
    alignItems: 'center',
  },
  secondaryBtnText: {
    color: theme.colors.text,
    fontSize: 13,
    fontWeight: '700',
  },
  waBtn: {
    backgroundColor: 'rgba(37, 211, 102, 0.16)',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(37, 211, 102, 0.45)',
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  waBtnText: {
    color: '#4ade80',
    fontSize: 13,
    fontWeight: '800',
  },
  closeBtn: {
    alignSelf: 'flex-end',
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  closeBtnText: {
    color: theme.colors.textDim,
    fontSize: 13,
    fontWeight: '700',
  },
});
