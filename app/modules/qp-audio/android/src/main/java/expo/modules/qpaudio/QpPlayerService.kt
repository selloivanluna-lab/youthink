package expo.modules.qpaudio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.media.audiofx.Equalizer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import androidx.core.app.NotificationCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

// Servicio de reproducci��n: mantiene el audio sonando en segundo plano con
// notificaci��n y controles, y aplica el ecualizador sobre la sesi��n de audio.
class QpPlayerService : MediaSessionService() {

  private var player: ExoPlayer? = null
  private var session: MediaSession? = null
  private var equalizer: Equalizer? = null

  private val main = Handler(Looper.getMainLooper())
  private val io = Executors.newSingleThreadExecutor()

  private val ticker = object : Runnable {
    override fun run() {
      pushState()
      if (player?.isPlaying == true) main.postDelayed(this, 500)
    }
  }

  // Detección de doble-click en botón Play de parlantes Bluetooth / auriculares
  private var hookCount = 0
  private val hookRunnable = Runnable {
    val count = hookCount
    hookCount = 0
    if (count == 1) {
      togglePlay()
    } else if (count == 2) {
      QpEvents.push(mapOf("action" to "next"))
    } else if (count >= 3) {
      QpEvents.push(mapOf("action" to "prev"))
    }
  }

  private fun handleHeadsetHook() {
    hookCount++
    main.removeCallbacks(hookRunnable)
    if (hookCount >= 2) {
      main.postDelayed(hookRunnable, 250)
    } else {
      main.postDelayed(hookRunnable, 350)
    }
  }

  override fun onCreate() {
    super.onCreate()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel("qp_audio", "YouThink Audio", NotificationManager.IMPORTANCE_DEFAULT).apply {
        description = "Controles de reproducción YouThink"
        setShowBadge(false)
        setSound(null, null)
      }
      val nm = getSystemService(NotificationManager::class.java)
      nm?.createNotificationChannel(channel)
    }
    val notif = NotificationCompat.Builder(this, "qp_audio")
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle("YouThink")
      .setContentText("Reproduciendo audio")
      .setOngoing(true)
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .build()
    try {
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(1001, notif, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
      } else {
        startForeground(1001, notif)
      }
    } catch (_: Throwable) {}

    val httpFactory = DataSource.Factory {
      val f = DefaultHttpDataSource.Factory()
        .setUserAgent(currentStreamUserAgent)
        .setAllowCrossProtocolRedirects(true)
        .setConnectTimeoutMs(8000)
        .setReadTimeoutMs(15000)
      if (currentNeedsWebHeaders) {
        f.setDefaultRequestProperties(
          mapOf(
            "Referer" to "https://www.youtube.com/",
            "Origin" to "https://www.youtube.com"
          )
        )
      }
      val upstream = f.createDataSource()
      if (currentRequiresChunkedRange) {
        ChunkedRangeDataSource(upstream)
      } else {
        upstream
      }
    }

    val exo = ExoPlayer.Builder(this)
      .setMediaSourceFactory(DefaultMediaSourceFactory(httpFactory))
      .setHandleAudioBecomingNoisy(true)
      .build()

    exo.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        if (isPlaying) {
          // La música suena: si se mantiene estable, renovamos el presupuesto de
          // reintentos (un corte tras varios minutos merece un reintento nuevo).
          main.removeCallbacks(resetRetriesRunnable)
          if (playerErrorRetries > 0) main.postDelayed(resetRetriesRunnable, 20000)
          ticker.run()
        } else { main.removeCallbacks(ticker); pushState() }
      }
      override fun onPlaybackStateChanged(playbackState: Int) { pushState() }
      override fun onAudioSessionIdChanged(audioSessionId: Int) { attachEq(audioSessionId) }
      override fun onPlayerError(error: PlaybackException) {
        // Un stream puede devolver 403/410 aunque se haya resuelto hace segundos
        // (enlace vencido o bloqueado). Re-resolvemos y reintentamos, pero con un
        // presupuesto ACOTADO: antes playVideo() reseteaba el contador y el
        // reproductor entraba en un bucle infinito que nunca avisaba a la app.
        val req = lastPlayRequest
        val reqId = currentRequestId.get()
        if (req != null && playerErrorRetries < MAX_PLAYER_ERROR_RETRIES) {
          playerErrorRetries++
          val posSec = ((player?.currentPosition ?: 0L).coerceAtLeast(0L)) / 1000.0
          val resumeAt = if (posSec > 1.0) posSec else req.startPositionSeconds
          QpEvents.push(
            mapOf(
              "resolving" to true,
              "buffering" to true,
              "isPlaying" to false,
              "mediaId" to req.videoId,
              "error" to null
            )
          )
          val delayMs = if (playerErrorRetries <= 1) 600L else 1500L
          main.postDelayed({
            // Si el usuario ya pidió otro tema, este reintento se descarta.
            if (reqId == currentRequestId.get()) {
              playVideo(req.videoId, req.title, req.artist, req.artworkUri, resumeAt, isRetry = true)
            }
          }, delayMs)
          return
        }
        QpEvents.push(
          mapOf(
            "resolving" to false,
            "buffering" to false,
            "isPlaying" to false,
            "mediaId" to (req?.videoId ?: ""),
            "error" to mensajeErrorReproduccion(error)
          )
        )
      }
    })

    player = exo
    exo.setPlaybackSpeed(QpBridge.playbackSpeed)

    val sessionCallback = object : MediaSession.Callback {
      override fun onConnect(
        session: MediaSession,
        controller: MediaSession.ControllerInfo
      ): MediaSession.ConnectionResult {
        val connectionResult = super.onConnect(session, controller)
        val availablePlayerCommands = connectionResult.availablePlayerCommands
          .buildUpon()
          .add(Player.COMMAND_SEEK_TO_NEXT)
          .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
          .add(Player.COMMAND_SEEK_TO_PREVIOUS)
          .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
          .build()
        return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
          .setAvailableSessionCommands(connectionResult.availableSessionCommands)
          .setAvailablePlayerCommands(availablePlayerCommands)
          .build()
      }

      override fun onPlayerCommandRequest(
        session: MediaSession,
        controller: MediaSession.ControllerInfo,
        playerCommand: Int
      ): Int {
        when (playerCommand) {
          Player.COMMAND_SEEK_TO_NEXT,
          Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM -> {
            QpEvents.push(mapOf("action" to "next"))
            return SessionResult.RESULT_SUCCESS
          }
          Player.COMMAND_SEEK_TO_PREVIOUS,
          Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM -> {
            QpEvents.push(mapOf("action" to "prev"))
            return SessionResult.RESULT_SUCCESS
          }
        }
        return super.onPlayerCommandRequest(session, controller, playerCommand)
      }

      override fun onMediaButtonEvent(
        session: MediaSession,
        controller: MediaSession.ControllerInfo,
        intent: Intent
      ): Boolean {
        val ke = if (Build.VERSION.SDK_INT >= 33) {
          intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT) as? KeyEvent
        }
        if (ke != null && ke.action == KeyEvent.ACTION_DOWN) {
          when (ke.keyCode) {
            KeyEvent.KEYCODE_MEDIA_NEXT,
            KeyEvent.KEYCODE_MEDIA_STEP_FORWARD,
            KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD -> {
              QpEvents.push(mapOf("action" to "next"))
              return true
            }
            KeyEvent.KEYCODE_MEDIA_PREVIOUS,
            KeyEvent.KEYCODE_MEDIA_STEP_BACKWARD,
            KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD -> {
              QpEvents.push(mapOf("action" to "prev"))
              return true
            }
            KeyEvent.KEYCODE_HEADSETHOOK,
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
              handleHeadsetHook()
              return true
            }
          }
        }
        return super.onMediaButtonEvent(session, controller, intent)
      }
    }

    val sessionBuilder = MediaSession.Builder(this, exo)
      .setCallback(sessionCallback)
    launchIntent()?.let { sessionBuilder.setSessionActivity(it) }
    session = sessionBuilder.build()

    QpBridge.service = this
    applyEq(QpBridge.pendingGains)
  }

  private fun launchIntent(): PendingIntent? {
    val i = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    return PendingIntent.getActivity(
      this,
      0,
      i,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

  override fun onDestroy() {
    main.removeCallbacks(ticker)
    try { equalizer?.release() } catch (_: Exception) {}
    equalizer = null
    QpBridge.service = null
    player?.release()
    session?.release()
    session = null
    player = null
    io.shutdownNow()
    super.onDestroy()
  }

  private companion object {
    const val MAX_PLAYER_ERROR_RETRIES = 2
  }

  private val currentRequestId = java.util.concurrent.atomic.AtomicLong(0)
  private data class PlayRequest(
    val videoId: String, val title: String, val artist: String,
    val artworkUri: String, val startPositionSeconds: Double
  )
  private var lastPlayRequest: PlayRequest? = null
  private var playerErrorRetries = 0
  private val resetRetriesRunnable = Runnable { playerErrorRetries = 0 }

  @Volatile
  private var currentStreamUserAgent: String = QpDownloader.USER_AGENT

  @Volatile
  private var currentNeedsWebHeaders: Boolean = false

  @Volatile
  private var currentRequiresChunkedRange: Boolean = false

  /**
   * DataSource por bloques acotados (512 KiB) estilo Metrolist: evita que
   * clientes como ANDROID / ANDROID_VR / IOS devuelvan HTTP 403 al pedir el
   * stream completo con Range: bytes=0-.
   */
  private class ChunkedRangeDataSource(
    private val upstream: HttpDataSource,
    private val chunkSize: Long = 512L * 1024L,
  ) : DataSource {
    private var baseSpec: DataSpec? = null
    private var resolvedUri: android.net.Uri? = null
    private var currentPos: Long = 0L
    private var totalRemaining: Long = C.LENGTH_UNSET.toLong()
    private var chunkRequested: Long = 0L
    private var lastOpenedBytes: Long = C.LENGTH_UNSET.toLong()
    private var chunkReadSoFar: Long = 0L
    private var upstreamOpened: Boolean = false

    override fun addTransferListener(transferListener: TransferListener) {
      upstream.addTransferListener(transferListener)
    }

    private fun parseTotalLength(headers: Map<String, List<String>>, uri: android.net.Uri): Long? {
      for ((k, vals) in headers) {
        if (k.equals("Content-Range", ignoreCase = true)) {
          val cr = vals.firstOrNull() ?: continue
          val slash = cr.lastIndexOf('/')
          if (slash > 0) {
            val parsed = cr.substring(slash + 1).trim().toLongOrNull()
            if (parsed != null && parsed > 0L) return parsed
          }
        }
      }
      return uri.getQueryParameter("clen")?.toLongOrNull()?.takeIf { it > 0L }
    }

    private fun openChunk(spec: DataSpec, pos: Long, maxRemaining: Long): Long {
      val len = if (maxRemaining > 0L) minOf(chunkSize, maxRemaining) else chunkSize
      val nextSpec = spec.buildUpon()
        .setUri(resolvedUri ?: spec.uri)
        .setPosition(pos)
        .setLength(len)
        .build()
      val opened = upstream.open(nextSpec)
      upstreamOpened = true
      resolvedUri = upstream.uri ?: resolvedUri ?: spec.uri
      chunkRequested = len
      lastOpenedBytes = opened
      chunkReadSoFar = 0L
      return opened
    }

    override fun open(dataSpec: DataSpec): Long {
      close()
      baseSpec = dataSpec
      resolvedUri = dataSpec.uri
      currentPos = dataSpec.position
      val reqLen = dataSpec.length
      val opened = openChunk(dataSpec, currentPos, reqLen)
      val totalSize = parseTotalLength(upstream.responseHeaders, resolvedUri ?: dataSpec.uri)
      totalRemaining = when {
        reqLen != C.LENGTH_UNSET.toLong() -> reqLen
        totalSize != null && totalSize > currentPos -> totalSize - currentPos
        totalSize != null -> 0L
        else -> C.LENGTH_UNSET.toLong()
      }
      return totalRemaining
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
      if (length == 0) return 0
      if (totalRemaining == 0L) return C.RESULT_END_OF_INPUT
      val spec = baseSpec ?: return C.RESULT_END_OF_INPUT

      while (true) {
        val allowedTotal = if (totalRemaining > 0L) totalRemaining else length.toLong()
        val toRead = minOf(length.toLong(), allowedTotal).toInt()
        if (toRead <= 0) return C.RESULT_END_OF_INPUT

        val n = upstream.read(buffer, offset, toRead)
        if (n > 0) {
          currentPos += n
          chunkReadSoFar += n
          if (totalRemaining > 0L) totalRemaining -= n
          return n
        }
        if (n != C.RESULT_END_OF_INPUT) return n

        val hitRealEof =
          totalRemaining == 0L ||
            (lastOpenedBytes >= 0L && lastOpenedBytes < chunkRequested) ||
            chunkReadSoFar < chunkRequested
        if (hitRealEof) return C.RESULT_END_OF_INPUT

        try {
          if (upstreamOpened) upstream.close()
        } catch (_: Throwable) {}
        upstreamOpened = false

        try {
          openChunk(spec, currentPos, totalRemaining)
        } catch (e: HttpDataSource.InvalidResponseCodeException) {
          if (e.responseCode == 416) {
            totalRemaining = 0L
            return C.RESULT_END_OF_INPUT
          }
          throw e
        }
      }
    }

    override fun getUri(): android.net.Uri? = resolvedUri ?: upstream.uri

    override fun getResponseHeaders(): Map<String, List<String>> = upstream.responseHeaders

    override fun close() {
      if (upstreamOpened) {
        try { upstream.close() } finally { upstreamOpened = false }
      }
      baseSpec = null
    }
  }

  private fun compactarDetalle(rawMsg: String?, maxLen: Int = 52): String {
    val clean = (rawMsg ?: "")
      .replace('\n', ' ')
      .replace('\r', ' ')
      .replace(Regex("\\s+"), " ")
      .replace(Regex("https?://\\S+"), "")
      .trim()
    if (clean.isBlank()) return ""
    return if (clean.length > maxLen) clean.take(maxLen - 1) + "…" else clean
  }

  // Convierte un error técnico de Media3 en un motivo corto y entendible.
  private fun mensajeErrorReproduccion(error: PlaybackException): String {
    val code = error.errorCode
    val httpCode = (error.cause as? HttpDataSource.InvalidResponseCodeException)?.responseCode
    val raw = ((error.cause?.message ?: "") + " " + (error.message ?: "")).lowercase()
    return when {
      httpCode == 403 || httpCode == 410 ||
        code == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS ||
        raw.contains("403") || raw.contains("410") || raw.contains("forbidden") ->
        if (httpCode != null) "stream rechazado (HTTP $httpCode)" else "enlace de audio caducado"
      code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
        code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
        raw.contains("timeout") || raw.contains("timed out") || raw.contains("failed to connect") ->
        "conexión inestable con YouTube"
      httpCode == 404 || code == PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND || raw.contains("404") ->
        "audio no disponible"
      code == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED ||
        code == PlaybackException.ERROR_CODE_DECODING_FAILED ->
        "formato de audio no compatible"
      raw.contains("cleartext") && raw.contains("not permitted") ->
        "conexión no permitida"
      else -> {
        val det = compactarDetalle(error.cause?.message ?: error.message, 42)
        if (det.isNotBlank()) "error del reproductor ($det)" else "error del reproductor"
      }
    }
  }

  // Motivo corto y diagnóstico real para fallos de extracción (InnerTube / NewPipe / red).
  private fun mensajeErrorExtraccion(e: Exception): String {
    val raw = (e.message ?: "").lowercase()
    return when {
      raw.contains("captcha") || raw.contains("rechaz") || raw.contains("sign in") ||
        raw.contains("inicia sesión") || raw.contains("bot") ->
        "verificación antibot de YouTube"
      raw.contains("403") || raw.contains("forbidden") ->
        "YouTube bloqueó el stream (403)"
      raw.contains("404") || raw.contains("not found") || raw.contains("unavailable") ||
        raw.contains("no está disponible") || raw.contains("no disponible") ||
        raw.contains("sin streams") || raw.contains("private") || raw.contains("privado") ->
        "tema no disponible en YouTube"
      raw.contains("age") || raw.contains("edad") || raw.contains("restricted") || raw.contains("restring") ->
        "tema con restricción de edad"
      raw.contains("country") || raw.contains("region") || raw.contains("región") ||
        raw.contains("país") || raw.contains("blocked") || raw.contains("bloquead") ||
        raw.contains("not available in your") ->
        "no disponible en tu región"
      raw.contains("timeout") || raw.contains("timed out") || raw.contains("connect") ||
        raw.contains("network") || raw.contains("unable to resolve") || raw.contains("host") ->
        "sin conexión con YouTube"
      else -> {
        val det = compactarDetalle(e.message, 48)
        if (det.isNotBlank()) "error al extraer ($det)" else "error al extraer el audio"
      }
    }
  }

  fun playVideo(videoId: String, title: String, artist: String = "", artworkUri: String? = "", startPositionSeconds: Double = 0.0, isRetry: Boolean = false) {
    val reqId = currentRequestId.incrementAndGet()
    lastPlayRequest = PlayRequest(videoId, title, artist, artworkUri ?: "", startPositionSeconds)
    if (!isRetry) {
      // Nueva reproducción pedida por el usuario/app: presupuesto de reintentos limpio.
      playerErrorRetries = 0
      main.removeCallbacks(resetRetriesRunnable)
    }
    val startMs = if (startPositionSeconds > 0) (startPositionSeconds * 1000).toLong() else 0L
    // Detener y limpiar inmediatamente cualquier reproducción previa para evitar audios simultáneos
    main.post {
      player?.stop()
      player?.clearMediaItems()
      pushState()
    }

    // Si ya es una URL directa (ej: Cloudflare R2, HTTP stream, archivo local offline), reproducir sin pasar por NewPipe
    if (videoId.startsWith("http://") || videoId.startsWith("https://") || videoId.startsWith("file://") || videoId.startsWith("/")) {
      currentStreamUserAgent = QpDownloader.USER_AGENT
      currentNeedsWebHeaders = false
      currentRequiresChunkedRange = false
      main.post {
        if (reqId != currentRequestId.get()) return@post
        val p = player ?: return@post
        val item = MediaItem.Builder()
          .setUri(videoId)
          .setMediaId(videoId)
          .setMediaMetadata(
            MediaMetadata.Builder()
              .setTitle(title)
              .setArtist(artist)
              .setArtworkUri(if (!artworkUri.isNullOrEmpty()) android.net.Uri.parse(artworkUri) else null)
              .build()
          )
          .build()
        if (startMs > 0) {
          p.setMediaItem(item, startMs)
        } else {
          p.setMediaItem(item)
        }
        p.setPlaybackSpeed(QpBridge.playbackSpeed)
        p.prepare()
        QpEvents.push(mapOf("resolving" to false, "buffering" to true, "isPlaying" to false, "error" to null))
        p.play()
        updateForegroundNotification(title, artist)
        pushState()
      }
      return
    }

    val timedOut = AtomicBoolean(false)
    QpEvents.push(mapOf("resolving" to true, "buffering" to true, "isPlaying" to false, "error" to null, "mediaId" to videoId))

    val timeout = Runnable {
      if (timedOut.compareAndSet(false, true)) {
        if (reqId == currentRequestId.get()) {
          QpEvents.push(
            mapOf(
              "resolving" to false,
              "buffering" to false,
              "isPlaying" to false,
              "mediaId" to videoId,
              "error" to "tiempo de espera agotado"
            )
          )
        }
      }
    }
    main.postDelayed(timeout, 25000)

    io.execute {
      try {
        // Si mientras tanto el usuario pidió otro tema, no gastamos una extracción.
        if (reqId != currentRequestId.get() || timedOut.get()) return@execute
        if (isRetry) QpResolver.invalidateSession()
        val r = QpResolver.resolveAudio(videoId)
        if (timedOut.get() || reqId != currentRequestId.get()) return@execute
        currentStreamUserAgent = r.userAgent
        currentNeedsWebHeaders = r.needsWebHeaders
        currentRequiresChunkedRange = r.requiresChunkedRange
        main.post {
          main.removeCallbacks(timeout)
          if (reqId != currentRequestId.get()) return@post
          val p = player ?: return@post
          val item = MediaItem.Builder()
            .setUri(r.url)
            .setMediaId(videoId)
            .setMediaMetadata(
            MediaMetadata.Builder()
              .setTitle(title.ifEmpty { r.title })
              .setArtist(artist)
              .setArtworkUri(if (!artworkUri.isNullOrEmpty()) android.net.Uri.parse(artworkUri) else null)
              .build()
          )
            .build()
          if (startMs > 0) {
            p.setMediaItem(item, startMs)
          } else {
            p.setMediaItem(item)
          }
          p.setPlaybackSpeed(QpBridge.playbackSpeed)
          p.prepare()
          QpEvents.push(mapOf("resolving" to false, "mediaId" to videoId))
          p.play()
          updateForegroundNotification(title.ifEmpty { r.title }, artist)
          pushState()
        }
      } catch (e: Exception) {
        if (timedOut.get() || reqId != currentRequestId.get()) return@execute
        main.post { main.removeCallbacks(timeout) }
        QpEvents.push(
          mapOf(
            "resolving" to false,
            "buffering" to false,
            "isPlaying" to false,
            "mediaId" to videoId,
            "error" to mensajeErrorExtraccion(e)
          )
        )
      }
    }
  }

  fun togglePlay() {
    main.post {
      val p = player ?: return@post
      if (p.isPlaying) p.pause()
      else { if (p.playbackState == Player.STATE_IDLE) p.prepare(); p.play() }
    }
  }

  fun pause() { main.post { player?.pause() } }

  fun resume() {
    main.post {
      val p = player ?: return@post
      if (p.playbackState == Player.STATE_IDLE) p.prepare()
      p.play()
    }
  }

  fun seek(seconds: Double) { main.post { player?.seekTo((seconds * 1000).toLong()) } }

  fun setSpeed(speed: Double) {
    val s = speed.toFloat()
    QpBridge.playbackSpeed = s
    main.post {
      player?.setPlaybackSpeed(s)
      pushState()
    }
  }

  fun stopPlayback() {
    main.post {
      player?.run { stop(); clearMediaItems() }
      equalizer?.enabled = false
      QpEvents.push(mapOf("resolving" to false, "buffering" to false))
    }
  }

  fun applyEq(gains: IntArray) { main.post { applyEqInternal(gains) } }

  fun updateForegroundNotification(trackTitle: String, trackArtist: String) {
    try {
      val notif = NotificationCompat.Builder(this, "qp_audio")
        .setSmallIcon(android.R.drawable.ic_media_play)
        .setContentTitle(trackTitle.ifEmpty { "YouThink" })
        .setContentText(trackArtist.ifEmpty { "Reproduciendo audio" })
        .setOngoing(true)
        .setPriority(NotificationCompat.PRIORITY_MAX)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setContentIntent(launchIntent())
        .build()
      val nm = getSystemService(NotificationManager::class.java)
      nm?.notify(1001, notif)
    } catch (_: Throwable) {}
  }

  // Cambia el texto de la notificación: mientras se castea, el servicio sigue
  // en primer plano para que el servidor local del teléfono no se congele.
  fun setCastMode(activo: Boolean) {
    try {
      val notif = NotificationCompat.Builder(this, "qp_audio")
        .setSmallIcon(android.R.drawable.ic_media_play)
        .setContentTitle("YouThink")
        .setContentText(if (activo) "Transmitiendo al TV" else "Reproduciendo audio")
        .setOngoing(true)
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .build()
      val nm = getSystemService(NotificationManager::class.java)
      nm?.notify(1001, notif)
    } catch (_: Throwable) {
    }
  }

  private fun applyEqInternal(gains: IntArray) {
    val eq = equalizer ?: return
    try {
      val range = eq.bandLevelRange
      val min = range[0].toInt()
      val max = range[1].toInt()
      val bands = eq.numberOfBands.toInt()
      for (i in 0 until minOf(bands, gains.size)) {
        val level = gains[i].coerceIn(min, max)
        eq.setBandLevel(i.toShort(), level.toShort())
      }
      eq.enabled = gains.any { it != 0 }
    } catch (_: Exception) {
    }
  }

  private fun attachEq(sessionId: Int) {
    if (sessionId == 0) return
    try { equalizer?.release() } catch (_: Exception) {}
    equalizer = try { Equalizer(0, sessionId) } catch (_: Exception) { null }
    applyEqInternal(QpBridge.pendingGains)
  }

  private fun pushState() {
    val p = player ?: return
    QpEvents.push(
      mapOf(
        "isPlaying" to p.isPlaying,
        "position" to p.currentPosition / 1000.0,
        "duration" to if (p.duration > 0) p.duration / 1000.0 else 0.0,
        "mediaId" to (p.currentMediaItem?.mediaId ?: ""),
        "buffering" to (p.playbackState == Player.STATE_BUFFERING),
        "ended" to (p.playbackState == Player.STATE_ENDED),
      )
    )
  }
}
