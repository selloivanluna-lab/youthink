package expo.modules.qpaudio

import org.json.JSONArray
import org.json.JSONObject
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.localization.ContentCountry
import org.schabi.newpipe.extractor.localization.Localization
import org.schabi.newpipe.extractor.stream.AudioStream
import java.net.HttpURLConnection
import java.net.URL

// Resuelve la mejor URL de audio/video de YouTube desde el propio celular.
object QpResolver {
  @Volatile
  private var initialized = false

  @Volatile
  private var cachedVisitorData: String? = null

  @Volatile
  private var cachedVisitorAt: Long = 0L

  private const val VISITOR_TTL_MS = 4 * 60 * 60 * 1000L

  class Result(
    val url: String,
    val title: String,
    val bitrate: Int,
    val mime: String,
    val userAgent: String = QpDownloader.USER_AGENT,
    val needsWebHeaders: Boolean = false,
  )

  class VideoResult(
    val url: String,
    val title: String,
    val resolution: String,
    val mime: String,
    val userAgent: String = QpDownloader.USER_AGENT,
    val needsWebHeaders: Boolean = false,
  )

  private data class InnertubeClient(
    val clientName: String,
    val clientId: String,
    val clientVersion: String,
    val deviceMake: String,
    val deviceModel: String,
    val osName: String,
    val osVersion: String,
    val userAgent: String,
    val androidSdkVersion: Int? = null,
  )

  private val CLIENT_IOS_PRODUCER = InnertubeClient(
    clientName = "IOS_PRODUCER",
    clientId = "92",
    clientVersion = "0.147.945",
    deviceMake = "Apple",
    deviceModel = "iPhone16,2",
    osName = "iPhone",
    osVersion = "18.3.2.22D82",
    userAgent = "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
  )

  private val CLIENT_IOS = InnertubeClient(
    clientName = "IOS",
    clientId = "5",
    clientVersion = "20.10.4",
    deviceMake = "Apple",
    deviceModel = "iPhone16,2",
    osName = "iPhone",
    osVersion = "18.3.2.22D82",
    userAgent = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
  )

  private val CLIENT_ANDROID = InnertubeClient(
    clientName = "ANDROID",
    clientId = "3",
    clientVersion = "20.10.38",
    deviceMake = "Google",
    deviceModel = "Pixel 7",
    osName = "Android",
    osVersion = "14",
    userAgent = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
    androidSdkVersion = 34,
  )

  private val CLIENT_ANDROID_VR = InnertubeClient(
    clientName = "ANDROID_VR",
    clientId = "28",
    clientVersion = "1.65.10",
    deviceMake = "Oculus",
    deviceModel = "Quest 3",
    osName = "Android",
    osVersion = "12L",
    userAgent = "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    androidSdkVersion = 32,
  )

  // YouTube responde distinto según región/idioma y a veces una extracción
  // puntual falla; probamos varias configuraciones antes de rendirnos.
  private val variantes = listOf(
    Pair(Localization("es", "AR"), ContentCountry("AR")),
    Pair(Localization("en", "US"), ContentCountry("US")),
    Pair(Localization("es", "MX"), ContentCountry("MX")),
  )

  @Synchronized
  private fun ensureInit() {
    if (initialized) return
    NewPipe.init(QpDownloader(), Localization("es", "AR"), ContentCountry("AR"))
    initialized = true
  }

  fun invalidateSession() {
    cachedVisitorData = null
    cachedVisitorAt = 0L
  }

  private fun esUrlValida(url: String?): Boolean =
    !url.isNullOrBlank() && (url.startsWith("http://") || url.startsWith("https://"))

  private fun getVisitorData(): String? {
    val now = System.currentTimeMillis()
    val prev = cachedVisitorData
    if (!prev.isNullOrBlank() && (now - cachedVisitorAt) < VISITOR_TTL_MS) {
      return prev
    }
    var conn: HttpURLConnection? = null
    try {
      conn = URL("https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false")
        .openConnection() as HttpURLConnection
      conn.requestMethod = "POST"
      conn.connectTimeout = 5000
      conn.readTimeout = 7000
      conn.doOutput = true
      conn.setRequestProperty("Content-Type", "application/json")
      conn.setRequestProperty("User-Agent", CLIENT_IOS.userAgent)
      val body = JSONObject().apply {
        put("context", JSONObject().apply {
          put("client", JSONObject().apply {
            put("clientName", CLIENT_IOS.clientName)
            put("clientVersion", CLIENT_IOS.clientVersion)
          })
        })
      }
      conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
      val code = conn.responseCode
      if (code in 200..299) {
        val raw = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        val vd = JSONObject(raw).optJSONObject("responseContext")?.optString("visitorData", "") ?: ""
        if (vd.isNotBlank()) {
          cachedVisitorData = vd
          cachedVisitorAt = now
          return vd
        }
      }
    } catch (_: Exception) {
    } finally {
      try { conn?.disconnect() } catch (_: Throwable) {}
    }
    return prev
  }

  private fun fetchInnertubePlayer(videoId: String, client: InnertubeClient, visitorData: String?): JSONObject {
    var conn: HttpURLConnection? = null
    try {
      conn = URL("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .openConnection() as HttpURLConnection
      conn.requestMethod = "POST"
      conn.connectTimeout = 5000
      conn.readTimeout = 9000
      conn.doOutput = true
      conn.setRequestProperty("Content-Type", "application/json")
      conn.setRequestProperty("User-Agent", client.userAgent)
      conn.setRequestProperty("X-YouTube-Client-Name", client.clientId)
      conn.setRequestProperty("X-YouTube-Client-Version", client.clientVersion)
      if (!visitorData.isNullOrBlank()) {
        conn.setRequestProperty("X-Goog-Visitor-Id", visitorData)
      }

      val clientObj = JSONObject().apply {
        put("clientName", client.clientName)
        put("clientVersion", client.clientVersion)
        put("deviceMake", client.deviceMake)
        put("deviceModel", client.deviceModel)
        put("osName", client.osName)
        put("osVersion", client.osVersion)
        put("userAgent", client.userAgent)
        put("hl", "es")
        put("gl", "AR")
        if (!visitorData.isNullOrBlank()) put("visitorData", visitorData)
        if (client.androidSdkVersion != null) put("androidSdkVersion", client.androidSdkVersion)
      }
      val payload = JSONObject().apply {
        put("videoId", videoId)
        put("context", JSONObject().apply { put("client", clientObj) })
        put("contentCheckOk", true)
        put("racyCheckOk", true)
      }

      conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
      val code = conn.responseCode
      val stream = if (code >= 400) conn.errorStream else conn.inputStream
      val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
      if (code !in 200..299 || text.isBlank()) {
        throw IllegalStateException("InnerTube ${client.clientName} HTTP $code")
      }
      return JSONObject(text)
    } finally {
      try { conn?.disconnect() } catch (_: Throwable) {}
    }
  }

  private fun parseAudioFromPlayerJson(
    json: JSONObject,
    videoId: String,
    client: InnertubeClient,
    allowMuxedFallback: Boolean = false
  ): Result? {
    val playStatus = json.optJSONObject("playabilityStatus")
    val status = playStatus?.optString("status", "") ?: ""
    if (status != "OK" && status != "LIVE_STREAM_OFFLINE") {
      return null
    }

    val title = json.optJSONObject("videoDetails")?.optString("title", "") ?: ""
    val streamingData = json.optJSONObject("streamingData") ?: return null

    val adaptive = streamingData.optJSONArray("adaptiveFormats") ?: JSONArray()
    var bestM4aUrl: String? = null
    var bestM4aBitrate = -1
    var bestM4aMime = "audio/mp4"
    var bestAnyUrl: String? = null
    var bestAnyBitrate = -1
    var bestAnyMime = "audio/mp4"

    for (i in 0 until adaptive.length()) {
      val f = adaptive.optJSONObject(i) ?: continue
      val mime = f.optString("mimeType", "")
      if (!mime.startsWith("audio/", ignoreCase = true)) continue
      val url = f.optString("url", "")
      if (!esUrlValida(url)) continue
      val br = f.optInt("bitrate", f.optInt("averageBitrate", 0))
      if (mime.contains("mp4", ignoreCase = true) || mime.contains("m4a", ignoreCase = true)) {
        if (br > bestM4aBitrate) {
          bestM4aBitrate = br
          bestM4aUrl = url
          bestM4aMime = mime
        }
      }
      if (br > bestAnyBitrate) {
        bestAnyBitrate = br
        bestAnyUrl = url
        bestAnyMime = mime
      }
    }

    if (!bestM4aUrl.isNullOrBlank()) {
      return Result(
        url = bestM4aUrl,
        title = title,
        bitrate = bestM4aBitrate.coerceAtLeast(0),
        mime = bestM4aMime,
        userAgent = client.userAgent,
        needsWebHeaders = false,
      )
    }
    if (!bestAnyUrl.isNullOrBlank()) {
      return Result(
        url = bestAnyUrl,
        title = title,
        bitrate = bestAnyBitrate.coerceAtLeast(0),
        mime = bestAnyMime,
        userAgent = client.userAgent,
        needsWebHeaders = false,
      )
    }

    if (allowMuxedFallback) {
      val formats = streamingData.optJSONArray("formats") ?: JSONArray()
      var bestMuxUrl: String? = null
      var bestMuxBr = -1
      var bestMuxMime = "video/mp4"
      for (i in 0 until formats.length()) {
        val f = formats.optJSONObject(i) ?: continue
        val url = f.optString("url", "")
        if (!esUrlValida(url)) continue
        val br = f.optInt("bitrate", 0)
        if (br > bestMuxBr) {
          bestMuxBr = br
          bestMuxUrl = url
          bestMuxMime = f.optString("mimeType", "video/mp4")
        }
      }
      if (!bestMuxUrl.isNullOrBlank()) {
        return Result(
          url = bestMuxUrl,
          title = title,
          bitrate = bestMuxBr.coerceAtLeast(0),
          mime = bestMuxMime,
          userAgent = client.userAgent,
          needsWebHeaders = false,
        )
      }
    }

    return null
  }

  private fun parseVideoFromPlayerJson(json: JSONObject, client: InnertubeClient): VideoResult? {
    val playStatus = json.optJSONObject("playabilityStatus")
    val status = playStatus?.optString("status", "") ?: ""
    if (status != "OK") return null

    val title = json.optJSONObject("videoDetails")?.optString("title", "") ?: ""
    val streamingData = json.optJSONObject("streamingData") ?: return null
    val formats = streamingData.optJSONArray("formats") ?: JSONArray()

    var bestUrl: String? = null
    var bestHeight = -1
    var bestRes = "360p"
    var bestMime = "video/mp4"

    for (i in 0 until formats.length()) {
      val f = formats.optJSONObject(i) ?: continue
      val url = f.optString("url", "")
      if (!esUrlValida(url)) continue
      val h = f.optInt("height", 360)
      if (h > bestHeight) {
        bestHeight = h
        bestUrl = url
        bestRes = f.optString("qualityLabel", "${h}p")
        bestMime = f.optString("mimeType", "video/mp4")
      }
    }

    return if (!bestUrl.isNullOrBlank()) {
      VideoResult(
        url = bestUrl,
        title = title,
        resolution = bestRes,
        mime = bestMime,
        userAgent = client.userAgent,
        needsWebHeaders = false,
      )
    } else {
      null
    }
  }

  // @Synchronized: NewPipe guarda la localización de forma global, así que dos
  // extracciones simultáneas (playback + descarga/cast) se pisaban entre sí.
  @Synchronized
  fun resolveAudio(videoId: String): Result {
    val t0 = System.currentTimeMillis()
    var ultimoError: Exception? = null
    val vd = getVisitorData()

    // 1) Vía principal rápida e inmune a cambios web/PO-token: InnerTube IOS_PRODUCER.
    try {
      val json = fetchInnertubePlayer(videoId, CLIENT_IOS_PRODUCER, vd)
      val res = parseAudioFromPlayerJson(json, videoId, CLIENT_IOS_PRODUCER, allowMuxedFallback = false)
      if (res != null) return res
      val reason = json.optJSONObject("playabilityStatus")?.optString("reason", "") ?: ""
      if (reason.isNotBlank()) ultimoError = IllegalStateException("IOS_PRODUCER: $reason")
    } catch (e: Exception) {
      ultimoError = e
    }

    // 2) Fallback NewPipeExtractor (útil si el video tiene restricción específica de cliente iOS).
    ensureInit()
    for ((loc, country) in variantes) {
      if (System.currentTimeMillis() - t0 > 14000) break
      try {
        NewPipe.init(QpDownloader(), loc, country)
        val extractor = ServiceList.YouTube.getStreamExtractor("https://www.youtube.com/watch?v=$videoId")
        extractor.fetchPage()

        val best = extractor.audioStreams
          .filter { esUrlValida(it.content) }
          // Preferimos m4a/AAC (reproduce en Android y iOS), luego el de mayor bitrate.
          .sortedWith(
            compareByDescending<AudioStream> { it.format?.name?.contains("M4A", ignoreCase = true) == true }
              .thenByDescending { it.averageBitrate }
          )
          .firstOrNull()
          ?: throw IllegalStateException("sin streams de audio para $videoId")

        return Result(
          url = best.content,
          title = extractor.name,
          bitrate = best.averageBitrate,
          mime = best.format?.mimeType ?: "audio/mp4",
          userAgent = QpDownloader.USER_AGENT,
          needsWebHeaders = true,
        )
      } catch (e: Exception) {
        ultimoError = e
      }
    }

    // 3) Último recurso InnerTube: ANDROID / IOS (incluyendo itag 18 muxed si no hay audio directo).
    for (client in listOf(CLIENT_ANDROID_VR, CLIENT_ANDROID, CLIENT_IOS)) {
      try {
        val json = fetchInnertubePlayer(videoId, client, vd)
        val res = parseAudioFromPlayerJson(json, videoId, client, allowMuxedFallback = true)
        if (res != null) return res
      } catch (e: Exception) {
        ultimoError = e
      }
    }

    throw ultimoError ?: IllegalStateException("sin streams de audio para $videoId")
  }

  @Synchronized
  fun resolveVideo(videoId: String): VideoResult {
    var ultimoError: Exception? = null
    val vd = getVisitorData()

    // 1) InnerTube directo para streams muxed (video + audio en un solo MP4).
    for (client in listOf(CLIENT_ANDROID, CLIENT_IOS, CLIENT_ANDROID_VR)) {
      try {
        val json = fetchInnertubePlayer(videoId, client, vd)
        val res = parseVideoFromPlayerJson(json, client)
        if (res != null) return res
      } catch (e: Exception) {
        ultimoError = e
      }
    }

    // 2) Fallback NewPipeExtractor.
    ensureInit()
    for ((loc, country) in variantes) {
      try {
        NewPipe.init(QpDownloader(), loc, country)
        val extractor = ServiceList.YouTube.getStreamExtractor("https://www.youtube.com/watch?v=$videoId")
        extractor.fetchPage()

        // Sólo streams que ya traen video + audio (muxed): un videoOnly se
        // reproduciría sin sonido. Si no hay, es mejor que el JS use el embed.
        val best = extractor.videoStreams
          .filter { esUrlValida(it.content) && !it.isVideoOnly }
          .sortedByDescending { it.resolution }
          .firstOrNull()
          ?: throw IllegalStateException("sin streams de video con audio para $videoId")

        return VideoResult(
          url = best.content,
          title = extractor.name,
          resolution = best.resolution ?: "360p",
          mime = best.format?.mimeType ?: "video/mp4",
          userAgent = QpDownloader.USER_AGENT,
          needsWebHeaders = true,
        )
      } catch (e: Exception) {
        ultimoError = e
      }
    }

    throw ultimoError ?: IllegalStateException("sin streams de video para $videoId")
  }
}
