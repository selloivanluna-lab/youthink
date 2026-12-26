import React, { useEffect, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { NavigationContainer, DarkTheme, useNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { Platform, Linking, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Buscar from './src/screens/Buscar';
import Radio from './src/screens/Radio';
import LibraryCrew from './src/screens/LibraryCrew';
import TapTempo from './src/screens/TapTempo';
import Descargas from './src/screens/Descargas';
import Sesion from './src/screens/Sesion';
// MiniPlayerGlobal: solo en nativo y solo cuando NO estamos en la tab Play
// (en web el mini player vive dentro del portal de Buscar.tsx para mantener el iframe vivo)
import MiniPlayerGlobal from './src/components/MiniPlayerGlobal';
import { playerStore } from './src/lib/playerStore';
import { theme } from './src/theme';

const Tab = createBottomTabNavigator();

const navTheme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: theme.colors.bg,
    card: theme.colors.surface,
    text: theme.colors.text,
    primary: theme.colors.gold,
    border: theme.colors.border,
  },
};

export default function App() {
  const [initialTab, setInitialTab] = useState<string>('Play');
  const [currentTab, setCurrentTab] = useState<string>('Play');
  const navigationRef = useNavigationContainerRef();

  const handleSharedUrl = (rawUrl: string) => {
    if (!rawUrl) return;
    try {
      const qIdx = rawUrl.indexOf('?');
      const hIdx = rawUrl.indexOf('#');
      const queryPart = qIdx !== -1 ? rawUrl.slice(qIdx + 1, hIdx !== -1 && hIdx > qIdx ? hIdx : undefined) : '';
      const hashPart = hIdx !== -1 ? rawUrl.slice(hIdx + 1) : '';
      const params = new URLSearchParams(queryPart || hashPart);
      const pl = params.get('pl') || params.get('list');
      const crewPl = params.get('crew_pl');

      if (crewPl && navigationRef.isReady()) {
        (navigationRef as any).navigate('Library Crew', { openSharedCrewPl: crewPl });
      } else if (pl && navigationRef.isReady()) {
        (navigationRef as any).navigate('Play', { openSharedPlaylistId: pl });
      }
    } catch (_) {}
  };

  useEffect(() => {
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const hash = window.location.hash || '';
      if (hash.includes('yt_token=') || hash.includes('access_token=')) {
        const clean = hash.startsWith('#') ? hash.slice(1) : hash;
        const p = new URLSearchParams(clean);
        const yt_token = p.get('yt_token');
        const yt_refresh = p.get('yt_refresh');
        if (yt_token) {
          AsyncStorage.setItem('qp_yt_access_token', yt_token).catch(() => {});
          if (yt_refresh) AsyncStorage.setItem('qp_yt_refresh_token', yt_refresh).catch(() => {});
          fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${yt_token}` },
          }).then(r => r.json()).then(info => {
            if (info && (info.email || info.name)) {
              AsyncStorage.setItem('qp_user_profile', JSON.stringify(info)).catch(() => {});
              if (info.email) AsyncStorage.setItem('qp_user_email', info.email).catch(() => {});
            }
          }).catch(() => {});
        }
        setInitialTab('Sesión');
      }

      const search = window.location.search || '';
      if (search.includes('pl=') || search.includes('list=') || search.includes('crew_pl=')) {
        const sp = new URLSearchParams(search);
        const pl = sp.get('pl') || sp.get('list');
        const crewPl = sp.get('crew_pl');
        if (crewPl) {
          setInitialTab('Library Crew');
          setTimeout(() => {
            if (navigationRef.isReady()) {
              (navigationRef as any).navigate('Library Crew', { openSharedCrewPl: crewPl });
              window.history.replaceState(null, '', window.location.pathname);
            }
          }, 450);
        } else if (pl) {
          setInitialTab('Play');
          setTimeout(() => {
            if (navigationRef.isReady()) {
              (navigationRef as any).navigate('Play', { openSharedPlaylistId: pl });
              window.history.replaceState(null, '', window.location.pathname);
            }
          }, 450);
        }
      }
    }

    Linking.getInitialURL().then((u) => {
      if (u && (u.includes('pl=') || u.includes('list=') || u.includes('crew_pl='))) {
        setTimeout(() => handleSharedUrl(u), 500);
      }
    }).catch(() => {});

    const sub = Linking.addEventListener('url', (ev) => {
      if (ev?.url && (ev.url.includes('pl=') || ev.url.includes('list=') || ev.url.includes('crew_pl='))) {
        handleSharedUrl(ev.url);
      }
    });
    return () => sub.remove();
  }, []);

  return (
    <SafeAreaProvider>
      <NavigationContainer ref={navigationRef} theme={navTheme}>
        <StatusBar style="light" />
        <View style={{ flex: 1 }}>
          <Tab.Navigator
            key={initialTab}
            initialRouteName={initialTab}
            screenOptions={{
              headerStyle: { backgroundColor: theme.colors.surface, elevation: 0, shadowOpacity: 0, borderBottomWidth: 1, borderBottomColor: theme.colors.border },
              headerTitleStyle: { color: theme.colors.text, fontSize: 17, fontWeight: '700' },
              headerTitleAlign: 'center',
              // Sin height/paddingBottom manuales: React Navigation respeta
              // automáticamente el safe-area inferior (gestos / botones del sistema).
              tabBarStyle: {
                backgroundColor: theme.colors.surface,
                borderTopColor: theme.colors.border,
                borderTopWidth: 1,
              },
              tabBarLabelStyle: { fontSize: 11, fontWeight: '600' },
              tabBarActiveTintColor: theme.colors.gold,
              tabBarInactiveTintColor: theme.colors.textDim,
            }}
            screenListeners={{
              state: () => {
                // Registrar tab activo para ocultar MiniPlayerGlobal en tab Play
                const route = navigationRef.getCurrentRoute() as { name?: string } | undefined;
                if (route?.name) setCurrentTab(route.name);
              },
            }}
          >
            <Tab.Screen
              name="Play"
              component={Buscar}
              options={{ title: 'Play', tabBarLabel: 'Play', headerShown: false, tabBarIcon: () => <Text style={{ fontSize: 18 }}>▶️</Text> }}
            />
            <Tab.Screen name="Radio" component={Radio} options={{ tabBarIcon: () => <Text>📻</Text> }} />
            <Tab.Screen
              name="Tap Tempo"
              component={TapTempo}
              options={{ title: 'Tap Tempo', tabBarLabel: 'Tempo', tabBarIcon: () => <Text>🥁</Text> }}
            />
            <Tab.Screen
              name="Library Crew"
              component={LibraryCrew}
              options={{ tabBarIcon: () => <Text>👥</Text> }}
            />
            <Tab.Screen name="Descargas" component={Descargas} options={{ tabBarIcon: () => <Text>⬇️</Text> }} />
            <Tab.Screen name="Sesión" component={Sesion} options={{ tabBarIcon: () => <Text>👤</Text> }} />
          </Tab.Navigator>

          {/* Mini-reproductor global: visible en móvil nativo en todas las pestañas, y en web cuando suena Library Crew */}
          <MiniPlayerGlobal
            currentTab={currentTab}
            onPressExpand={() => {
              const act = playerStore.getState().actual;
              if (act?.source === 'crew') {
                try { navigationRef.navigate('Library Crew' as never); } catch (_) {}
              } else if (act?.source === 'download') {
                try { navigationRef.navigate('Descargas' as never); } catch (_) {}
              } else {
                try { navigationRef.navigate('Play' as never); } catch (_) {}
              }
            }}
          />
        </View>
      </NavigationContainer>
    </SafeAreaProvider>
  );
}
