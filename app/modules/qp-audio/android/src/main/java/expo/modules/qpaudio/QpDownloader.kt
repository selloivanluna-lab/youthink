package expo.modules.qpaudio

import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request
import org.schabi.newpipe.extractor.downloader.Response
import java.net.HttpURLConnection
import java.net.URL

// HTTP que usa NewPipeExtractor para pedir páginas de YouTube desde el propio celular.
// La IP es la del operador móvil del dispositivo (no de un datacenter).
class QpDownloader : Downloader() {

  override fun execute(request: Request): Response {
    val conn = URL(request.url()).openConnection() as HttpURLConnection
    try {
      conn.requestMethod = request.httpMethod()
      // Tiempos acotados: una extracción colgada no debe bloquear el hilo de
      // reproducción (antes 8s + 15s podían superar el timeout de la app).
      conn.connectTimeout = 5000
      conn.readTimeout = 9000
      conn.instanceFollowRedirects = true
      conn.useCaches = false

      for ((key, values) in request.headers()) {
        // Dejamos que HttpURLConnection negocie y descomprima gzip por su cuenta.
        if (key.equals("Accept-Encoding", ignoreCase = true)) continue
        for (value in values) conn.addRequestProperty(key, value)
      }
      if (conn.getRequestProperty("User-Agent") == null) {
        conn.setRequestProperty("User-Agent", USER_AGENT)
      }

      val data = request.dataToSend()
      if (data != null) {
        conn.doOutput = true
        conn.outputStream.use { it.write(data) }
      }

      val code = conn.responseCode
      val stream = if (code >= 400) conn.errorStream else conn.inputStream
      val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
      val headers = conn.headerFields.filterKeys { it != null }

      return Response(code, conn.responseMessage, headers, body, conn.url.toString())
    } finally {
      try { conn.disconnect() } catch (_: Throwable) {}
    }
  }

  companion object {
    const val USER_AGENT =
      "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36"
  }
}
