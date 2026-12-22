import React, { useEffect, useRef, useState } from 'react';
import { Platform, View } from 'react-native';

// WebView oculto que abre Genius como un navegador real (pasa el desafío de Cloudflare,
// que bloquea los fetch comunes), busca la canción y extrae la letra de la página.
const NativeWebView: any = Platform.OS === 'web' ? null : require('react-native-webview').WebView;

// UA de Chrome móvil, sin el marcador "wv" de WebView que Cloudflare suele bloquear
const UA_MOVIL = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

type Props = {
  titulo: string;
  artista: string;
  onLetra: (texto: string, info: { titulo: string; url: string }) => void;
  onError: (motivo: string) => void;
  onCerrar: () => void;
};

export default function LetraWebView({ titulo, artista, onLetra, onError, onCerrar }: Props) {
  const q = encodeURIComponent(`${artista} ${titulo}`.trim());
  const [url, setUrl] = useState(`https://genius.com/search?q=${q}`);
  const pasoRef = useRef<'buscar' | 'cancion'>('buscar');
  const terminadoRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const terminar = (ok: boolean, motivo?: string) => {
    if (terminadoRef.current) return;
    terminadoRef.current = true;
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!ok) onError(motivo || 'sin letra');
    onCerrar();
  };

  // Límite de tiempo por paso (la página puede quedar colgada en el desafío)
  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => terminar(false, `tiempo de espera (${pasoRef.current})`), 45000);
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  const jsBuscar = `
    (function () {
      var intentos = 0;
      var t = setInterval(function () {
        intentos++;
        var links = Array.prototype.slice.call(document.querySelectorAll('a[href$="-lyrics"]'));
        var href = links.length ? links[0].href : '';
        if (href) {
          clearInterval(t);
          window.ReactNativeWebView.postMessage(JSON.stringify({ tipo: 'link', href: href }));
        } else if (intentos > 40) {
          clearInterval(t);
          window.ReactNativeWebView.postMessage(JSON.stringify({ tipo: 'error', motivo: 'sin resultado en la busqueda' }));
        }
      }, 500);
    })(); true;
  `;

  const jsCancion = `
    (function () {
      var intentos = 0;
      var t = setInterval(function () {
        intentos++;
        var conts = document.querySelectorAll('div[data-lyrics-container="true"]');
        if (conts.length) {
          var partes = [];
          for (var i = 0; i < conts.length; i++) {
            var el = conts[i];
            var html = el.innerHTML
              .replace(/<br[^>]*>/gi, '\\n')
              .replace(/<\\/(p|div)>/gi, '\\n')
              .replace(/<[^>]+>/g, '');
            var tmp = document.createElement('textarea');
            tmp.innerHTML = html;
            partes.push(tmp.value);
          }
          var texto = partes.join('\\n').split('\\n').map(function (l) { return l.trim(); })
            .filter(function (l) { return l && !/^\\d+\\s*Contributors?\\b/i.test(l) && !/\\bLyrics$/.test(l); })
            .join('\\n');
          clearInterval(t);
          window.ReactNativeWebView.postMessage(JSON.stringify({ tipo: 'letra', texto: texto, titulo: document.title, url: location.href }));
        } else if (intentos > 40) {
          clearInterval(t);
          window.ReactNativeWebView.postMessage(JSON.stringify({ tipo: 'error', motivo: 'pagina sin letra' }));
        }
      }, 500);
    })(); true;
  `;

  function onMessage(ev: any) {
    let d: any = {};
    try { d = JSON.parse(ev?.nativeEvent?.data || '{}'); } catch { return; }
    if (d.tipo === 'link' && d.href) {
      pasoRef.current = 'cancion';
      setUrl(d.href);
    } else if (d.tipo === 'letra' && d.texto) {
      onLetra(d.texto, { titulo: String(d.titulo || '').replace(/\s*\|\s*Genius Lyrics\s*$/i, ''), url: d.url || url });
      terminadoRef.current = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      onCerrar();
    } else if (d.tipo === 'error') {
      terminar(false, d.motivo || 'error en la pagina');
    }
  }

  if (!NativeWebView) return null;

  return (
    <View
      pointerEvents="none"
      style={{ position: 'absolute', top: 0, left: 0, width: 360, height: 640, opacity: 0.01, zIndex: -1 }}
    >
      <NativeWebView
        source={{ uri: url }}
        userAgent={UA_MOVIL}
        javaScriptEnabled
        domStorageEnabled
        sharedCookiesEnabled
        thirdPartyCookiesEnabled
        incognito={false}
        injectedJavaScript={pasoRef.current === 'buscar' ? jsBuscar : jsCancion}
        onMessage={onMessage}
        onError={() => terminar(false, 'el WebView no pudo cargar la página')}
      />
    </View>
  );
}
