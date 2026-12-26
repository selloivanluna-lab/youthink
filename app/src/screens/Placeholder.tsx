import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { theme } from '../theme';

export default function Placeholder({ title, emoji, nota }: { title: string; emoji: string; nota: string }) {
  return (
    <View style={s.container}>
      <View style={s.iconWrap}>
        <Text style={s.emoji}>{emoji}</Text>
      </View>
      <Text style={s.title}>{title}</Text>
      <Text style={s.nota}>{nota}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.bg, alignItems: 'center', justifyContent: 'center', padding: 32 },
  iconWrap: {
    width: 96,
    height: 96,
    borderRadius: 48,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 18,
  },
  emoji: { fontSize: 42 },
  title: { color: theme.colors.text, fontSize: 20, fontWeight: '800', marginBottom: 10, textAlign: 'center' },
  nota: { color: theme.colors.textDim, fontSize: 14, textAlign: 'center', lineHeight: 21, maxWidth: 340 },
});
