package expo.modules.qpaudio

import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.localization.ContentCountry
import org.schabi.newpipe.extractor.localization.Localization
import org.schabi.newpipe.extractor.stream.AudioStream

// Resuelve la mejor URL de audio/video de YouTube desde el propio celular.
object QpResolver {
  @Volatile
  private var initialized = false

  class Result(
    val url: String,
    val title: String,
    val bitrate: Int,
    val mime: String,
  )

  class VideoResult(
    val url: String,
    val title: String,
    val resolution: String,
    val mime: String,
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

  private fun esUrlValida(url: String?): Boolean =
    !url.isNullOrBlank() && (url.startsWith("http://") || url.startsWith("https://"))

  // @Synchronized: NewPipe guarda la localización de forma global, así que dos
  // extracciones simultáneas (playback + descarga/cast) se pisaban entre sí.
  @Synchronized
  fun resolveAudio(videoId: String): Result {
    ensureInit()
    var ultimoError: Exception? = null
    for ((loc, country) in variantes) {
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
        )
      } catch (e: Exception) {
        ultimoError = e
      }
    }
    throw ultimoError ?: IllegalStateException("sin streams de audio para $videoId")
  }

  @Synchronized
  fun resolveVideo(videoId: String): VideoResult {
    ensureInit()
    var ultimoError: Exception? = null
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
        )
      } catch (e: Exception) {
        ultimoError = e
      }
    }
    throw ultimoError ?: IllegalStateException("sin streams de video para $videoId")
  }
}
