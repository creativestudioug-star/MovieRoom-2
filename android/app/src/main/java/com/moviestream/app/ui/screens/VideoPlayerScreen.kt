package com.moviestream.app.ui.screens

import android.app.Activity
import android.content.pm.ActivityInfo
import android.media.AudioManager
import android.net.Uri
import android.util.Log
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.compose.BackHandler
import androidx.annotation.OptIn
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.displayCutoutPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.VolumeOff
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Audiotrack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ClosedCaption
import androidx.compose.material.icons.filled.ClosedCaptionDisabled
import androidx.compose.material.icons.filled.Forward10
import androidx.compose.material.icons.filled.Fullscreen
import androidx.compose.material.icons.filled.FullscreenExit
import androidx.compose.material.icons.filled.HighQuality
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.LockOpen
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Replay10
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.Speed
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.nativeKeyCode
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.TrackGroup
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import com.moviestream.app.BuildConfig
import com.moviestream.app.R
import com.moviestream.app.data.media.VideoSegmentCachePolicy
import com.moviestream.app.data.model.StreamQualityDto
import com.moviestream.app.data.model.SubtitleTrackDto
import com.moviestream.app.data.remote.ApiClient
import com.moviestream.app.ui.components.ShimmerBox
import com.moviestream.app.ui.components.SubscriptionRequiredDialog
import com.moviestream.app.ui.theme.MsBgPrimary
import com.moviestream.app.ui.theme.MsBgSecondary
import com.moviestream.app.ui.theme.MsBorder
import com.moviestream.app.ui.theme.MsCardBg
import com.moviestream.app.ui.theme.MsRed
import com.moviestream.app.ui.theme.MsTextPrimary
import com.moviestream.app.ui.theme.MsTextSecondary
import com.moviestream.app.ui.tv.LocalIsTvMode
import com.moviestream.app.ui.tv.TvRemoteAction
import com.moviestream.app.ui.tv.TvRemoteKeyMapper
import com.moviestream.app.ui.tv.isLowRamOrTvDevice
import com.moviestream.app.ui.tv.tvFocusable
import com.moviestream.app.ui.viewmodel.AppViewModel
import com.moviestream.app.util.PlaybackBufferProfile
import com.moviestream.app.util.Validators
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.max
import kotlin.math.roundToInt

internal fun formatVideoQualityLabel(height: Int, bitrate: Int): String {
    val resLabel = when {
        height >= 2160 -> "2160p 4K"
        height >= 1440 -> "1440p QHD"
        height >= 1080 -> "1080p Full HD"
        height >= 720 -> "720p HD"
        height >= 480 -> "480p SD"
        height > 0 -> "${height}p"
        else -> "Standard"
    }
    return if (bitrate > 0) {
        val mbps = bitrate / 1_000_000.0
        if (mbps >= 1.0) "$resLabel · ${String.format(java.util.Locale.US, "%.1f Mbps", mbps)}"
        else "$resLabel · ${bitrate / 1000} kbps"
    } else {
        resLabel
    }
}

private data class SelectableTrack(
    val label: String,
    val group: TrackGroup,
    val trackIndex: Int,
    val isSelected: Boolean,
    val height: Int = 0
)

/**
 * Screen E: Full-screen Media3 ExoPlayer Video Player.
 *
 * Features:
 * - Connects to `/api/mobile/stream` & `/api/mobile/preview-heartbeat` on the Movie Stream backend
 * - OkHttp-backed Media3 DataSource supporting HTTP Range requests, CDN redirects, HLS & MP4
 * - Verified offline file playback with automatic online fallback & HTTPS proxy fallback
 * - Play/Pause, -10s / +10s seek, Scrub bar, Volume/Mute, Subtitle & Audio track picker,
 *   Playback speed, Lock controls, Fullscreen Landscape toggle with immersive system bars
 * - Lifecycle-aware pause/save-progress on backgrounding and clean release on dispose
 * - Server-enforced 2-minute free preview countdown that pauses and opens Screen H at 0s
 */
@OptIn(UnstableApi::class)
@Composable
fun VideoPlayerScreen(
    contentId: String,
    isEpisode: Boolean,
    title: String,
    startPositionSec: Int = 0,
    nextEpisodeId: String? = null,
    nextEpisodeTitle: String? = null,
    viewModel: AppViewModel,
    onBack: () -> Unit,
    onOpenPlans: () -> Unit,
    onPlayNextEpisode: ((episodeId: String, title: String) -> Unit)? = null
) {
    val context = LocalContext.current
    val activity = context as? Activity
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    val autoPlayNextEpisode by remember(viewModel) {
        viewModel.uiState.map { it.autoPlayNextEpisode }.distinctUntilChanged()
    }.collectAsState(initial = true)

    var isLoading by remember { mutableStateOf(true) }
    var isBuffering by remember { mutableStateOf(false) }
    var streamError by remember { mutableStateOf<String?>(null) }
    var videoWidth by remember { mutableIntStateOf(0) }
    var videoHeight by remember { mutableIntStateOf(0) }
    var playerContainerSize by remember { mutableStateOf(IntSize.Zero) }
    var effectiveResumeSec by remember(contentId, startPositionSec) { mutableIntStateOf(startPositionSec) }
    var streamUrl by remember { mutableStateOf<String?>(null) }
    var primaryRemoteUrl by remember { mutableStateOf<String?>(null) }
    var candidateUrls by remember { mutableStateOf<List<String>>(emptyList()) }
    var triedCandidateUrls by remember { mutableStateOf<Set<String>>(emptySet()) }
    var retryNonce by remember { mutableIntStateOf(0) }
    var expiredAutoRefreshAttempts by remember(contentId) { mutableIntStateOf(0) }
    var subtitleUrl by remember { mutableStateOf<String?>(null) }
    var subtitleLabel by remember { mutableStateOf<String?>(null) }
    var captionTracks by remember { mutableStateOf<List<SubtitleTrackDto>>(emptyList()) }
    var remoteQualities by remember { mutableStateOf<List<StreamQualityDto>>(emptyList()) }
    var selectedRemoteQualityUrl by remember { mutableStateOf<String?>(null) }
    var previewRemaining by remember { mutableStateOf<Int?>(null) } // null = unlimited subscriber
    var showSubscriptionModal by remember { mutableStateOf(false) }
    var subscriptionModalVariant by remember { mutableStateOf("preview-ended") }

    var isPlaying by remember { mutableStateOf(false) }
    var currentPosMs by remember { mutableLongStateOf(startPositionSec * 1000L) }
    var durationMs by remember { mutableLongStateOf(0L) }
    var controlsVisible by remember { mutableStateOf(true) }
    var isLocked by remember { mutableStateOf(false) }
    var isMuted by remember { mutableStateOf(false) }
    var subtitlesEnabled by remember { mutableStateOf(true) }
    val isTvMode = LocalIsTvMode.current
    var isLandscape by remember { mutableStateOf(isTvMode) }
    var previewStartedOnServer by remember { mutableStateOf(false) }
    var playbackSpeed by remember { mutableFloatStateOf(1.0f) }
    var seekFeedbackLabel by remember { mutableStateOf<String?>(null) }

    var videoTracks by remember { mutableStateOf<List<SelectableTrack>>(emptyList()) }
    var selectedVideoQualityAuto by remember { mutableStateOf(true) }
    var audioTracks by remember { mutableStateOf<List<SelectableTrack>>(emptyList()) }
    var textTracks by remember { mutableStateOf<List<SelectableTrack>>(emptyList()) }
    var showTrackDialog by remember { mutableStateOf<String?>(null) } // "quality" | "audio" | "subtitles" | "speed"
    val playPauseFocusRequester = remember { FocusRequester() }

    val exoPlayer = remember(context) {
        // Application-scoped SimpleCache + OkHttp DataSource caches HLS, DASH & MP4 segments
        // locally (75 MB TV / 150 MB mobile LRU cap) to speed up startup and reduce rebuffering,
        // while bypassing the cache for already-downloaded offline files.
        val lowRamOrTv = isLowRamOrTvDevice(context)
        val bufferCfg = PlaybackBufferProfile.forDevice(lowRamOrTv)
        val dataSourceFactory = viewModel.videoSegmentCache.createDataSourceFactory(
            mediaOkHttpClient = viewModel.mediaOkHttpClient,
            userAgent = ApiClient.USER_AGENT
        )
        val mediaSourceFactory = DefaultMediaSourceFactory(dataSourceFactory)
        val renderersFactory = DefaultRenderersFactory(context)
            .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_OFF)
            .setEnableDecoderFallback(true)
            .forceEnableMediaCodecAsynchronousQueueing()
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                /* minBufferMs = */ bufferCfg.minBufferMs,
                /* maxBufferMs = */ bufferCfg.maxBufferMs,
                /* bufferForPlaybackMs = */ bufferCfg.bufferForPlaybackMs,
                /* bufferForPlaybackAfterRebufferMs = */ bufferCfg.bufferForPlaybackAfterRebufferMs
            )
            .setBackBuffer(bufferCfg.backBufferDurationMs, /* retainBackBufferFromKeyframe = */ false)
            .setTargetBufferBytes(bufferCfg.targetBufferBytes)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
        val audioAttributes = AudioAttributes.Builder()
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
            .setUsage(C.USAGE_MEDIA)
            .build()

        ExoPlayer.Builder(context, renderersFactory)
            .setMediaSourceFactory(mediaSourceFactory)
            .setLoadControl(loadControl)
            .build()
            .apply {
                setAudioAttributes(audioAttributes, true)
                setHandleAudioBecomingNoisy(true)
                playWhenReady = true
            }
    }

    fun extractTracks(tracks: Tracks) {
        val foundVideo = mutableListOf<SelectableTrack>()
        val foundAudio = mutableListOf<SelectableTrack>()
        val foundText = mutableListOf<SelectableTrack>()
        for (group in tracks.groups) {
            val type = group.type
            for (i in 0 until group.length) {
                if (!group.isTrackSupported(i)) continue
                val format = group.getTrackFormat(i)
                if (type == C.TRACK_TYPE_VIDEO && format.height > 0) {
                    foundVideo.add(
                        SelectableTrack(
                            label = formatVideoQualityLabel(format.height, format.bitrate),
                            group = group.mediaTrackGroup,
                            trackIndex = i,
                            isSelected = group.isTrackSelected(i),
                            height = format.height
                        )
                    )
                    continue
                }
                val label = listOfNotNull(
                    format.label?.takeIf { it.isNotBlank() },
                    format.language?.takeIf { it.isNotBlank() && it != "und" }?.uppercase()
                ).joinToString(" · ").ifBlank {
                    if (type == C.TRACK_TYPE_AUDIO) "Audio Track ${foundAudio.size + 1}"
                    else subtitleLabel?.takeIf { it.isNotBlank() } ?: "Subtitles ${foundText.size + 1}"
                }
                val entry = SelectableTrack(
                    label = label,
                    group = group.mediaTrackGroup,
                    trackIndex = i,
                    isSelected = group.isTrackSelected(i)
                )
                if (type == C.TRACK_TYPE_AUDIO) foundAudio.add(entry)
                else if (type == C.TRACK_TYPE_TEXT) foundText.add(entry)
            }
        }
        videoTracks = foundVideo.sortedByDescending { it.height }.distinctBy { it.label }
        audioTracks = foundAudio
        textTracks = foundText
    }

    // Authorize playback against Movie Stream backend (server-enforced access)
    LaunchedEffect(contentId, isEpisode, retryNonce) {
        isLoading = true
        isBuffering = false
        streamError = null
        videoWidth = 0
        videoHeight = 0
        streamUrl = null
        primaryRemoteUrl = null
        candidateUrls = emptyList()
        triedCandidateUrls = emptySet()
        remoteQualities = emptyList()
        selectedRemoteQualityUrl = null
        selectedVideoQualityAuto = true
        showSubscriptionModal = false
        subscriptionModalVariant = "preview-ended"
        previewStartedOnServer = false

        // Play verified completed offline download first without requiring network or /api/mobile/stream
        val localOffline = withContext(Dispatchers.IO) {
            viewModel.downloadRepository.findCompletedLocalUri(contentId)
        }
        if (!localOffline.isNullOrBlank()) {
            previewRemaining = null
            primaryRemoteUrl = null
            candidateUrls = listOf(localOffline)
            subtitleUrl = null
            subtitleLabel = null
            captionTracks = emptyList()
            remoteQualities = emptyList()
            triedCandidateUrls = setOf(localOffline)
            streamUrl = localOffline
            isLoading = false
            return@LaunchedEffect
        }

        val res = viewModel.repository.authorizeStream(
            movieId = if (!isEpisode) contentId else null,
            episodeId = if (isEpisode) contentId else null,
            forceRefresh = retryNonce > 0
        )

        res.onSuccess { auth ->
            if (!auth.ok) {
                if (auth.reason == "promo-expired") {
                    previewRemaining = 0
                    subscriptionModalVariant = "promo-expired"
                    showSubscriptionModal = true
                } else if (auth.reason == "preview-used" || auth.reason == "preview-ended") {
                    previewRemaining = 0
                    subscriptionModalVariant = "preview-ended"
                    showSubscriptionModal = true
                } else {
                    streamError = auth.message ?: "This video is currently unavailable."
                }
                isLoading = false
                return@onSuccess
            }

            // Use server resume position when caller did not pass an explicit position
            val serverResume = (auth.resumePosition ?: 0).coerceAtLeast(0)
            if (effectiveResumeSec <= 0 && serverResume > 0) {
                effectiveResumeSec = serverResume
                currentPosMs = serverResume * 1000L
            }

            previewRemaining = auth.previewRemaining

            val sortedQualities = auth.qualities
                .filter { !it.url.isNullOrBlank() }
                .sortedByDescending { it.resolution ?: 0 }

            val rawCandidates = buildList {
                Validators.resolveAbsoluteUrl(auth.url, BuildConfig.API_BASE_URL)
                    ?.takeIf { it.isNotBlank() }?.let { add(it) }
                Validators.resolveAbsoluteUrl(auth.fallbackUrl, BuildConfig.API_BASE_URL)
                    ?.takeIf { it.isNotBlank() }?.let { add(it) }
                auth.fallbackUrls.forEach { raw ->
                    Validators.resolveAbsoluteUrl(raw, BuildConfig.API_BASE_URL)
                        ?.takeIf { it.isNotBlank() }?.let { add(it) }
                }
                sortedQualities.forEach { q ->
                    Validators.resolveAbsoluteUrl(q.url, BuildConfig.API_BASE_URL)
                        ?.takeIf { it.isNotBlank() }?.let { add(it) }
                }
            }.distinct()

            // Cleartext HTTP is blocked by network_security_config.xml; prioritize local/HTTPS candidates
            val secureOrLocal = rawCandidates.filterNot { it.startsWith("http://", ignoreCase = true) }
            val orderedCandidates = if (secureOrLocal.isNotEmpty()) secureOrLocal else rawCandidates

            val resolvedSub = Validators.resolveAbsoluteUrl(auth.subtitleUrl, BuildConfig.API_BASE_URL)

            primaryRemoteUrl = orderedCandidates.firstOrNull {
                it.startsWith("https://", ignoreCase = true) || it.startsWith("http://", ignoreCase = true)
            }
            candidateUrls = orderedCandidates
            subtitleUrl = resolvedSub
            subtitleLabel = auth.subtitleLabel
            captionTracks = auth.captions
            remoteQualities = sortedQualities

            val initial = orderedCandidates.firstOrNull()
            if (initial.isNullOrBlank()) {
                streamError = "No playable source was returned for this title."
                isLoading = false
                return@onSuccess
            }

            triedCandidateUrls = setOf(initial)
            streamUrl = initial
            isLoading = false
        }.onFailure { err ->
            Log.e("VideoPlayer", "Stream authorization failed for contentId=$contentId", err)
            streamError = err.message ?: "Could not connect to streaming server."
            isLoading = false
        }
    }

    // Load MediaItem into ExoPlayer once streamUrl is ready
    LaunchedEffect(streamUrl, subtitleUrl, captionTracks) {
        val url = streamUrl ?: return@LaunchedEffect
        isBuffering = true
        streamError = null

        val parsedUri = Uri.parse(url)
        val builder = MediaItem.Builder().setUri(parsedUri)
        if (VideoSegmentCachePolicy.shouldUseSegmentCache(parsedUri.scheme, parsedUri.path)) {
            val qualityTag = remoteQualities.firstOrNull { q ->
                Validators.resolveAbsoluteUrl(q.url, BuildConfig.API_BASE_URL) == url
            }?.resolution?.let { "${it}p" } ?: "default"
            builder.setCustomCacheKey("${contentId}_$qualityTag")
        }
        when {
            url.contains(".m3u8", ignoreCase = true) -> builder.setMimeType(MimeTypes.APPLICATION_M3U8)
            url.contains(".mpd", ignoreCase = true) -> builder.setMimeType(MimeTypes.APPLICATION_MPD)
        }

        // Guide: attach .srt captions directly via Media3 SubtitleConfiguration (no headers needed).
        // Auto-select English (lan == "en" or lanName == "English"); otherwise start subtitles off.
        val multiSubs = captionTracks.mapNotNull { cap ->
            val capUrl = Validators.resolveAbsoluteUrl(cap.url, BuildConfig.API_BASE_URL)
                ?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val isEnglish = cap.isDefault ||
                cap.lan.equals("en", ignoreCase = true) ||
                cap.lanName.equals("English", ignoreCase = true)
            val mime = if (capUrl.contains(".vtt", ignoreCase = true)) {
                MimeTypes.TEXT_VTT
            } else {
                MimeTypes.APPLICATION_SUBRIP
            }
            val langCode = cap.lan?.takeIf { it.isNotBlank() }
                ?: cap.lanName?.takeIf { it.isNotBlank() }
                ?: "und"
            val labelText = cap.lanName?.takeIf { it.isNotBlank() }
                ?: cap.lan?.takeIf { it.isNotBlank() }
                ?: "Subtitles"
            MediaItem.SubtitleConfiguration.Builder(Uri.parse(capUrl))
                .setMimeType(mime)
                .setLanguage(langCode)
                .setLabel(labelText)
                .setSelectionFlags(
                    if (isEnglish) C.SELECTION_FLAG_DEFAULT or C.SELECTION_FLAG_AUTOSELECT else 0
                )
                .build()
        }

        if (multiSubs.isNotEmpty()) {
            builder.setSubtitleConfigurations(multiSubs)
            val hasEnglishDefault = captionTracks.any {
                it.isDefault ||
                    it.lan.equals("en", ignoreCase = true) ||
                    it.lanName.equals("English", ignoreCase = true)
            }
            subtitlesEnabled = hasEnglishDefault
            exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                .buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, !hasEnglishDefault)
                .build()
        } else if (!subtitleUrl.isNullOrBlank()) {
            val mime = if (subtitleUrl!!.contains(".vtt", ignoreCase = true)) {
                MimeTypes.TEXT_VTT
            } else {
                MimeTypes.APPLICATION_SUBRIP
            }
            val subConfig = MediaItem.SubtitleConfiguration.Builder(Uri.parse(subtitleUrl))
                .setMimeType(mime)
                .setLanguage("en")
                .setLabel(subtitleLabel ?: "English")
                .setSelectionFlags(C.SELECTION_FLAG_DEFAULT or C.SELECTION_FLAG_AUTOSELECT)
                .build()
            builder.setSubtitleConfigurations(listOf(subConfig))
        }
        exoPlayer.stop()
        exoPlayer.setMediaItem(builder.build())
        val resumeMs = if (currentPosMs > 0L) currentPosMs else startPositionSec * 1000L
        if (resumeMs > 0L) {
            exoPlayer.seekTo(resumeMs)
        }
        exoPlayer.playbackParameters = PlaybackParameters(playbackSpeed)
        exoPlayer.playWhenReady = !showSubscriptionModal
        exoPlayer.prepare()
    }

    // Pause safely when app goes to background
    DisposableEffect(lifecycleOwner, exoPlayer) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP) {
                if (exoPlayer.isPlaying) {
                    exoPlayer.pause()
                }
                val posSec = (exoPlayer.currentPosition / 1000L).toInt()
                val durSec = (exoPlayer.duration.coerceAtLeast(0L) / 1000L).toInt()
                if (previewRemaining != null && previewStartedOnServer) {
                    viewModel.sendPreviewBeatAsync("pause")
                }
                if (posSec > 3) {
                    viewModel.savePlaybackProgressAsync(
                        contentId = contentId,
                        isEpisode = isEpisode,
                        progressSeconds = posSec,
                        durationSeconds = durSec
                    )
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    // Auto-hide controls after 4 seconds of active playback
    LaunchedEffect(controlsVisible, isPlaying, isLocked, showTrackDialog) {
        if (controlsVisible && isPlaying && !isLocked && showTrackDialog == null) {
            delay(4000)
            controlsVisible = false
        }
    }

    // Automatic buffering step-down for multi-quality progressive MP4s in Auto mode:
    // if buffering persists > 6s on a slower network, step down to the next lighter resolution
    // and resume smoothly at the exact current position.
    LaunchedEffect(isBuffering, streamUrl, selectedVideoQualityAuto, remoteQualities) {
        if (!isBuffering || !selectedVideoQualityAuto || remoteQualities.size < 2) return@LaunchedEffect
        val currentUrl = streamUrl ?: return@LaunchedEffect
        delay(6_000L)
        if (!isBuffering || !selectedVideoQualityAuto) return@LaunchedEffect
        val currentQuality = remoteQualities.firstOrNull {
            Validators.resolveAbsoluteUrl(it.url, BuildConfig.API_BASE_URL) == currentUrl
        }
        val currentRes = currentQuality?.resolution ?: 720
        val lighter = remoteQualities
            .filter { (it.resolution ?: 0) in 1 until currentRes }
            .maxByOrNull { it.resolution ?: 0 }
            ?: return@LaunchedEffect
        val lighterUrl = Validators.resolveAbsoluteUrl(lighter.url, BuildConfig.API_BASE_URL)
            ?.takeIf { it.isNotBlank() && it != currentUrl }
            ?: return@LaunchedEffect
        val savedPos = exoPlayer.currentPosition.coerceAtLeast(currentPosMs)
        if (savedPos > 0L) {
            currentPosMs = savedPos
        }
        streamUrl = lighterUrl
        val label = lighter.label?.takeIf { it.isNotBlank() } ?: "${lighter.resolution}p"
        seekFeedbackLabel = "Switched to $label for smoother playback"
    }

    // Fast startup stall failover: if initial buffering stalls for > 5.5s before playback begins
    // and another untried candidate URL (e.g., proxy or alternate CDN) is available, switch seamlessly.
    LaunchedEffect(isBuffering, streamUrl, isPlaying) {
        val currentUrl = streamUrl ?: return@LaunchedEffect
        if (!isBuffering || isPlaying) return@LaunchedEffect
        delay(5_500L)
        if (!isBuffering || isPlaying || streamUrl != currentUrl) return@LaunchedEffect
        val nextCandidate = candidateUrls.firstOrNull { candidate ->
            candidate != currentUrl && candidate !in triedCandidateUrls
        } ?: return@LaunchedEffect
        val savedPos = exoPlayer.currentPosition.coerceAtLeast(currentPosMs)
        if (savedPos > 0L) {
            currentPosMs = savedPos
        }
        triedCandidateUrls = triedCandidateUrls + nextCandidate
        streamUrl = nextCandidate
    }

    // Listen to ExoPlayer events -> video size, track selection, auto-fallback, auto-next, preview heartbeats
    DisposableEffect(exoPlayer) {
        val listener = object : Player.Listener {
            override fun onVideoSizeChanged(videoSize: VideoSize) {
                if (videoSize.width > 0 && videoSize.height > 0) {
                    videoWidth = videoSize.width
                    videoHeight = videoSize.height
                }
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                isBuffering = playbackState == Player.STATE_BUFFERING
                if (playbackState == Player.STATE_READY) {
                    isLoading = false
                    streamError = null
                    durationMs = exoPlayer.duration.coerceAtLeast(0L)
                    val sz = exoPlayer.videoSize
                    if (sz.width > 0 && sz.height > 0) {
                        videoWidth = sz.width
                        videoHeight = sz.height
                    }
                    extractTracks(exoPlayer.currentTracks)
                } else if (playbackState == Player.STATE_ENDED) {
                    if (
                        autoPlayNextEpisode &&
                        !nextEpisodeId.isNullOrBlank() &&
                        onPlayNextEpisode != null &&
                        !showSubscriptionModal
                    ) {
                        onPlayNextEpisode(nextEpisodeId, nextEpisodeTitle ?: "Next Episode")
                    }
                }
            }

            override fun onTracksChanged(tracks: Tracks) {
                extractTracks(tracks)
            }

            override fun onPlayerError(error: PlaybackException) {
                isBuffering = false
                var cause: Throwable? = error.cause
                var httpCode = -1
                while (cause != null) {
                    if (cause is HttpDataSource.InvalidResponseCodeException) {
                        httpCode = cause.responseCode
                        break
                    }
                    cause = cause.cause
                }
                Log.e(
                    "VideoPlayer",
                    "Playback error code=${error.errorCodeName} http=$httpCode contentId=$contentId",
                    error
                )

                val savedPos = exoPlayer.currentPosition.coerceAtLeast(currentPosMs)
                if (savedPos > 0L) {
                    currentPosMs = savedPos
                }

                // 1. Advance seamlessly through the ordered HTTPS candidate queue (primary -> fallback -> fallbackUrls -> qualities)
                val nextCandidate = candidateUrls.firstOrNull { candidate ->
                    candidate != streamUrl && candidate !in triedCandidateUrls
                }
                if (!nextCandidate.isNullOrBlank()) {
                    triedCandidateUrls = triedCandidateUrls + nextCandidate
                    streamUrl = nextCandidate
                    return
                }

                // 2. After exhausting all candidates, if playback failed with an expired/throttled HTTP status,
                // request fresh authorized links from the backend and resume at the exact current position.
                if (httpCode in setOf(403, 404, 410, 429) && expiredAutoRefreshAttempts < 2) {
                    expiredAutoRefreshAttempts += 1
                    retryNonce += 1
                    return
                }
                val detail = error.cause?.localizedMessage ?: error.localizedMessage
                streamError = if (!detail.isNullOrBlank()) {
                    "Playback failed: $detail"
                } else {
                    "Unable to play this video right now. Please check your connection and retry."
                }
            }

            override fun onIsPlayingChanged(playing: Boolean) {
                isPlaying = playing
                if (previewRemaining != null) {
                    if (playing && !previewStartedOnServer) {
                        previewStartedOnServer = true
                        scope.launch {
                            viewModel.repository.sendPreviewBeat("start").onSuccess { beat ->
                                if (beat.unlimited) {
                                    previewRemaining = null
                                } else {
                                    val rem = (beat.remaining ?: 0L).coerceIn(0L, Int.MAX_VALUE.toLong()).toInt()
                                    previewRemaining = rem
                                    if (rem <= 0) {
                                        exoPlayer.pause()
                                        showSubscriptionModal = true
                                    }
                                }
                            }
                        }
                    } else if (!playing && previewStartedOnServer) {
                        scope.launch {
                            viewModel.repository.sendPreviewBeat("pause")
                        }
                    }
                }
            }
        }
        exoPlayer.addListener(listener)

        onDispose {
            val posSec = (exoPlayer.currentPosition / 1000L).toInt()
            val durSec = (exoPlayer.duration.coerceAtLeast(0L) / 1000L).toInt()
            if (previewRemaining != null && previewStartedOnServer) {
                viewModel.sendPreviewBeatAsync("pause")
            }
            if (posSec > 3) {
                viewModel.savePlaybackProgressAsync(
                    contentId = contentId,
                    isEpisode = isEpisode,
                    progressSeconds = posSec,
                    durationSeconds = durSec
                )
            }
            exoPlayer.removeListener(listener)
            exoPlayer.release()
            activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            activity?.window?.let { window ->
                WindowCompat.getInsetsController(window, window.decorView)
                    .show(WindowInsetsCompat.Type.systemBars())
            }
        }
    }

    // Immersive landscape fullscreen toggle
    LaunchedEffect(isLandscape) {
        activity?.let { act ->
            act.requestedOrientation = if (isLandscape) {
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            } else {
                ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
            val controller = WindowCompat.getInsetsController(act.window, act.window.decorView)
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            if (isLandscape) controller.hide(WindowInsetsCompat.Type.systemBars())
            else controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    // Immediately sync scrub bar timestamps whenever controls appear
    LaunchedEffect(controlsVisible) {
        if (controlsVisible) {
            currentPosMs = exoPlayer.currentPosition.coerceAtLeast(0L)
            durationMs = exoPlayer.duration.coerceAtLeast(0L)
        }
    }

    // 1-second UI progress ticker + 120s free-preview countdown + 10s server heartbeat & 15s progress sync.
    // Avoids recomposing the entire player composable every second when controls are hidden.
    LaunchedEffect(isPlaying, showSubscriptionModal) {
        var tickCounter = 0
        while (isPlaying && !showSubscriptionModal) {
            delay(1000)
            val posMs = exoPlayer.currentPosition.coerceAtLeast(0L)
            val durMs = exoPlayer.duration.coerceAtLeast(0L)
            if (controlsVisible) {
                currentPosMs = posMs
                durationMs = durMs
            }
            tickCounter++

            val remaining = previewRemaining
            if (remaining != null) {
                val next = (remaining - 1).coerceAtLeast(0)
                previewRemaining = next
                if (next <= 0) {
                    exoPlayer.pause()
                    showSubscriptionModal = true
                    viewModel.sendPreviewBeatAsync("pause")
                    break
                }
                if (tickCounter % 10 == 0) {
                    viewModel.repository.sendPreviewBeat("tick").onSuccess { beat ->
                        if (beat.unlimited) {
                            previewRemaining = null
                        } else {
                            val rem = (beat.remaining ?: 0L).coerceIn(0L, Int.MAX_VALUE.toLong()).toInt()
                            previewRemaining = rem
                            if (rem <= 0) {
                                exoPlayer.pause()
                                showSubscriptionModal = true
                            }
                        }
                    }
                }
            }

            if (tickCounter % 15 == 0 && posMs > 3000L) {
                viewModel.repository.saveProgress(
                    movieId = if (!isEpisode) contentId else null,
                    episodeId = if (isEpisode) contentId else null,
                    progressSeconds = (posMs / 1000L).toInt(),
                    durationSeconds = (durMs / 1000L).toInt()
                )
            }
        }
    }

    LaunchedEffect(seekFeedbackLabel) {
        if (seekFeedbackLabel != null) {
            delay(1_100L)
            seekFeedbackLabel = null
        }
    }

    LaunchedEffect(controlsVisible, isTvMode, isLoading, streamError) {
        if (isTvMode && controlsVisible && !isLoading && streamError == null && showTrackDialog == null && !isLocked) {
            runCatching { playPauseFocusRequester.requestFocus() }
        }
    }

    // Handle Android & Android TV Back button cleanly
    BackHandler {
        if (showTrackDialog != null) {
            showTrackDialog = null
        } else if (!isTvMode && isLandscape) {
            isLandscape = false
        } else {
            if (!isTvMode) {
                activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
            activity?.window?.let { window ->
                WindowCompat.getInsetsController(window, window.decorView)
                    .show(WindowInsetsCompat.Type.systemBars())
            }
            onBack()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black)
            .onSizeChanged { playerContainerSize = it }
            .onPreviewKeyEvent { event ->
                if (event.type != KeyEventType.KeyDown || showSubscriptionModal || showTrackDialog != null) {
                    return@onPreviewKeyEvent false
                }
                when (TvRemoteKeyMapper.mapPlayerKey(event.key.nativeKeyCode, controlsVisible)) {
                    TvRemoteAction.PLAY_PAUSE -> {
                        if (exoPlayer.isPlaying) {
                            exoPlayer.pause()
                            seekFeedbackLabel = "Paused"
                        } else {
                            exoPlayer.play()
                            seekFeedbackLabel = "Playing"
                        }
                        controlsVisible = true
                        true
                    }
                    TvRemoteAction.PLAY -> {
                        exoPlayer.play()
                        seekFeedbackLabel = "Playing"
                        controlsVisible = true
                        true
                    }
                    TvRemoteAction.PAUSE -> {
                        exoPlayer.pause()
                        seekFeedbackLabel = "Paused"
                        controlsVisible = true
                        true
                    }
                    TvRemoteAction.SEEK_FORWARD -> {
                        val cap = if (durationMs > 0L) durationMs else Long.MAX_VALUE
                        val target = (exoPlayer.currentPosition + 10_000L).coerceAtMost(cap)
                        exoPlayer.seekTo(target)
                        currentPosMs = target
                        seekFeedbackLabel = "+10s"
                        controlsVisible = true
                        true
                    }
                    TvRemoteAction.SEEK_BACKWARD -> {
                        val target = (exoPlayer.currentPosition - 10_000L).coerceAtLeast(0L)
                        exoPlayer.seekTo(target)
                        currentPosMs = target
                        seekFeedbackLabel = "-10s"
                        controlsVisible = true
                        true
                    }
                    TvRemoteAction.SHOW_CONTROLS -> {
                        controlsVisible = true
                        true
                    }
                    else -> false
                }
            }
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null
            ) { controlsVisible = !controlsVisible }
    ) {
        if (streamUrl != null) {
            AndroidView(
                factory = { ctx ->
                    PlayerView(ctx).apply {
                        player = exoPlayer
                        useController = false
                        keepScreenOn = true
                        layoutParams = FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        )
                    }
                },
                onRelease = { playerView ->
                    playerView.player = null
                },
                modifier = Modifier.fillMaxSize()
            )

            // Embedded MovieStream logo badge positioned over the top-right video picture corner
            // (covers burned-in source watermarks cleanly across 2.39:1, 16:9, and 4:3 videos)
            if (streamError == null && !isLoading) {
                VideoBrandBadgeOverlay(
                    videoWidth = videoWidth,
                    videoHeight = videoHeight,
                    containerSize = playerContainerSize,
                    isTvMode = isTvMode
                )
            }
        }

        // Dark cinema loading / buffering skeleton overlay (synced with website video player)
        if ((isLoading || isBuffering) && streamError == null && !showSubscriptionModal) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(if (isLoading) MsBgPrimary else Color.Black.copy(alpha = 0.68f))
                    .let { mod ->
                        if (isLandscape) mod.displayCutoutPadding()
                        else mod.statusBarsPadding().navigationBarsPadding()
                    }
                    .padding(16.dp)
            ) {
                // Always keep Back accessible while resolving or buffering
                IconButton(
                    onClick = onBack,
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .clip(CircleShape)
                        .background(MsCardBg.copy(alpha = 0.85f))
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Back",
                        tint = MsTextPrimary
                    )
                }

                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                    modifier = Modifier
                        .align(Alignment.Center)
                        .fillMaxWidth(0.84f)
                        .clip(RoundedCornerShape(18.dp))
                        .background(MsBgSecondary.copy(alpha = 0.92f))
                        .border(1.dp, MsBorder, RoundedCornerShape(18.dp))
                        .padding(horizontal = 22.dp, vertical = 24.dp)
                ) {
                    CircularProgressIndicator(
                        color = MsRed,
                        strokeWidth = 3.dp,
                        modifier = Modifier.size(38.dp)
                    )
                    Spacer(Modifier.height(14.dp))
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleMedium,
                        color = MsTextPrimary,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = if (isLoading) "Resolving high-speed stream…" else "Buffering video…",
                        style = MaterialTheme.typography.bodySmall,
                        color = MsTextSecondary
                    )
                    Spacer(Modifier.height(14.dp))
                    ShimmerBox(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(RoundedCornerShape(3.dp))
                    )
                    Spacer(Modifier.height(8.dp))
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        ShimmerBox(
                            modifier = Modifier
                                .weight(1f)
                                .height(10.dp)
                                .clip(RoundedCornerShape(4.dp))
                        )
                        ShimmerBox(
                            modifier = Modifier
                                .width(56.dp)
                                .height(10.dp)
                                .clip(RoundedCornerShape(4.dp))
                        )
                    }
                }
            }
        }

        if (streamError != null) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(24.dp)
            ) {
                Text(streamError!!, color = MsTextPrimary, style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(16.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Button(
                        onClick = { retryNonce++ },
                        colors = ButtonDefaults.buttonColors(containerColor = MsRed)
                    ) {
                        Text("Retry", color = MsTextPrimary, fontWeight = FontWeight.Bold)
                    }
                    Button(
                        onClick = onBack,
                        colors = ButtonDefaults.buttonColors(containerColor = MsBorder)
                    ) {
                        Text("Back", color = MsTextPrimary)
                    }
                }
            }
        }

        // Free-preview remaining badge placed TopStart (clear of the top-right MovieStream video badge)
        previewRemaining?.let { rem ->
            if (!showSubscriptionModal) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .let { mod ->
                            if (isLandscape) mod.displayCutoutPadding()
                            else mod.statusBarsPadding()
                        }
                        .padding(
                            top = if (controlsVisible && !isLocked) 58.dp else 14.dp,
                            start = 14.dp
                        )
                        .clip(RoundedCornerShape(8.dp))
                        .background(MsBgPrimary.copy(alpha = 0.88f))
                        .border(1.dp, MsRed.copy(alpha = 0.6f), RoundedCornerShape(8.dp))
                        .padding(horizontal = 10.dp, vertical = 5.dp)
                ) {
                    Text(
                        text = "Free preview · ${Validators.formatTimeMs(rem * 1000L)}",
                        style = MaterialTheme.typography.labelMedium,
                        color = MsRed,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }

        // Seek / Remote action feedback pill
        seekFeedbackLabel?.let { label ->
            Box(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 20.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(MsBgPrimary.copy(alpha = 0.88f))
                    .border(1.dp, MsRed, RoundedCornerShape(10.dp))
                    .padding(horizontal = 16.dp, vertical = 6.dp)
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.titleSmall,
                    color = MsTextPrimary,
                    fontWeight = FontWeight.Bold
                )
            }
        }

        // Custom Cinematic Playback Controls Overlay
        if (controlsVisible && streamError == null && !isLoading) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.44f))
                    .let { mod ->
                        if (isLandscape) mod.displayCutoutPadding()
                        else mod.statusBarsPadding().navigationBarsPadding()
                    }
                    .padding(horizontal = 14.dp, vertical = 14.dp)
            ) {
                // Top Bar
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .fillMaxWidth()
                ) {
                    if (!isLocked) {
                        IconButton(onClick = onBack) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back", tint = MsTextPrimary)
                        }
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = title,
                            style = MaterialTheme.typography.titleLarge,
                            color = MsTextPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                    } else {
                        Spacer(Modifier.weight(1f))
                    }
                }

                // Center Play / Rewind 10s / Forward 10s
                if (!isLocked) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(32.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.align(Alignment.Center)
                    ) {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .size(54.dp)
                                .tvFocusable(
                                    onClick = {
                                        val target = (exoPlayer.currentPosition - 10_000L).coerceAtLeast(0L)
                                        exoPlayer.seekTo(target)
                                        currentPosMs = target
                                        seekFeedbackLabel = "-10s"
                                    },
                                    shape = CircleShape,
                                    focusedScale = 1.12f,
                                    focusedBorderColor = MsTextPrimary
                                )
                                .background(MsBgPrimary.copy(alpha = 0.65f), CircleShape)
                        ) {
                            Icon(Icons.Filled.Replay10, contentDescription = "Rewind 10s", tint = MsTextPrimary, modifier = Modifier.size(32.dp))
                        }

                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .size(70.dp)
                                .focusRequester(playPauseFocusRequester)
                                .tvFocusable(
                                    onClick = {
                                        if (showSubscriptionModal) return@tvFocusable
                                        if (exoPlayer.isPlaying) exoPlayer.pause() else exoPlayer.play()
                                    },
                                    shape = CircleShape,
                                    focusedScale = 1.12f,
                                    focusedBorderColor = MsTextPrimary
                                )
                                .background(MsRed, CircleShape)
                        ) {
                            Icon(
                                imageVector = if (isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                contentDescription = if (isPlaying) "Pause" else "Play",
                                tint = MsTextPrimary,
                                modifier = Modifier.size(40.dp)
                            )
                        }

                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .size(54.dp)
                                .tvFocusable(
                                    onClick = {
                                        val cap = if (durationMs > 0L) durationMs else Long.MAX_VALUE
                                        val target = (exoPlayer.currentPosition + 10_000L).coerceAtMost(cap)
                                        exoPlayer.seekTo(target)
                                        currentPosMs = target
                                        seekFeedbackLabel = "+10s"
                                    },
                                    shape = CircleShape,
                                    focusedScale = 1.12f,
                                    focusedBorderColor = MsTextPrimary
                                )
                                .background(MsBgPrimary.copy(alpha = 0.65f), CircleShape)
                        ) {
                            Icon(Icons.Filled.Forward10, contentDescription = "Forward 10s", tint = MsTextPrimary, modifier = Modifier.size(32.dp))
                        }
                    }
                }

                // Bottom Scrub Bar + Controls
                Column(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                ) {
                    if (!isLocked) {
                        Row(
                            horizontalArrangement = Arrangement.SpaceBetween,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text(
                                text = Validators.formatTimeMs(currentPosMs),
                                style = MaterialTheme.typography.labelMedium,
                                color = MsTextPrimary
                            )
                            Text(
                                text = Validators.formatTimeMs(durationMs),
                                style = MaterialTheme.typography.labelMedium,
                                color = MsTextSecondary
                            )
                        }
                        Slider(
                            value = if (durationMs > 0L) currentPosMs.toFloat().coerceIn(0f, durationMs.toFloat()) else 0f,
                            onValueChange = { pos ->
                                currentPosMs = pos.toLong()
                                exoPlayer.seekTo(pos.toLong())
                            },
                            valueRange = 0f..(durationMs.coerceAtLeast(1L).toFloat()),
                            colors = SliderDefaults.colors(
                                thumbColor = MsRed,
                                activeTrackColor = MsRed,
                                inactiveTrackColor = MsBorder
                            ),
                            modifier = Modifier.fillMaxWidth()
                        )
                    }

                    Row(
                        horizontalArrangement = Arrangement.SpaceEvenly,
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        PlayerControlIconButton(
                            onClick = { isLocked = !isLocked },
                            isTvMode = isTvMode
                        ) {
                            Icon(
                                imageVector = if (isLocked) Icons.Filled.Lock else Icons.Filled.LockOpen,
                                contentDescription = if (isLocked) "Unlock" else "Lock",
                                tint = if (isLocked) MsRed else MsTextPrimary
                            )
                        }
                        if (!isLocked) {
                            PlayerControlIconButton(
                                onClick = {
                                    isMuted = !isMuted
                                    exoPlayer.volume = if (isMuted) 0f else 1f
                                    val audio = context.getSystemService(AudioManager::class.java)
                                    if (!isMuted && audio != null) {
                                        audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, AudioManager.ADJUST_SAME, AudioManager.FLAG_SHOW_UI)
                                    }
                                },
                                isTvMode = isTvMode
                            ) {
                                Icon(
                                    imageVector = if (isMuted) Icons.AutoMirrored.Filled.VolumeOff else Icons.AutoMirrored.Filled.VolumeUp,
                                    contentDescription = "Volume",
                                    tint = MsTextPrimary
                                )
                            }
                            PlayerControlIconButton(
                                onClick = { showTrackDialog = "quality" },
                                isTvMode = isTvMode
                            ) {
                                Icon(
                                    imageVector = Icons.Filled.HighQuality,
                                    contentDescription = "Video Quality",
                                    tint = if (!selectedVideoQualityAuto) MsRed else MsTextPrimary
                                )
                            }
                            PlayerControlIconButton(
                                onClick = { showTrackDialog = "audio" },
                                isTvMode = isTvMode
                            ) {
                                Icon(
                                    imageVector = Icons.Filled.Audiotrack,
                                    contentDescription = "Audio Track",
                                    tint = if (audioTracks.size > 1) MsRed else MsTextPrimary
                                )
                            }
                            PlayerControlIconButton(
                                onClick = { showTrackDialog = "subtitles" },
                                isTvMode = isTvMode
                            ) {
                                Icon(
                                    imageVector = if (subtitlesEnabled && textTracks.isNotEmpty()) Icons.Filled.ClosedCaption else Icons.Filled.ClosedCaptionDisabled,
                                    contentDescription = "Subtitles",
                                    tint = if (subtitlesEnabled && textTracks.isNotEmpty()) MsRed else MsTextPrimary
                                )
                            }
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .tvFocusable(
                                        onClick = { showTrackDialog = "speed" },
                                        shape = RoundedCornerShape(10.dp),
                                        focusedScale = if (isTvMode) 1.12f else 1.0f,
                                        focusedBorderColor = MsTextPrimary
                                    )
                                    .padding(horizontal = 8.dp, vertical = 6.dp)
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                                ) {
                                    Icon(
                                        imageVector = Icons.Filled.Speed,
                                        contentDescription = "Playback Speed",
                                        tint = if (playbackSpeed != 1.0f) MsRed else MsTextPrimary
                                    )
                                    if (playbackSpeed != 1.0f) {
                                        Text(
                                            text = "${playbackSpeed}x",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MsRed,
                                            fontWeight = FontWeight.Bold
                                        )
                                    }
                                }
                            }
                            if (!nextEpisodeId.isNullOrBlank() && onPlayNextEpisode != null) {
                                PlayerControlIconButton(
                                    onClick = {
                                        onPlayNextEpisode(nextEpisodeId, nextEpisodeTitle ?: "Next Episode")
                                    },
                                    isTvMode = isTvMode
                                ) {
                                    Icon(Icons.Filled.SkipNext, contentDescription = "Next Episode", tint = MsTextPrimary)
                                }
                            }
                            if (!isTvMode) {
                                PlayerControlIconButton(
                                    onClick = { isLandscape = !isLandscape },
                                    isTvMode = false
                                ) {
                                    Icon(
                                        imageVector = if (isLandscape) Icons.Filled.FullscreenExit else Icons.Filled.Fullscreen,
                                        contentDescription = "Fullscreen",
                                        tint = MsTextPrimary
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        // Video Quality / Audio Track / Subtitle Track / Speed Selection Dialogs
        when (showTrackDialog) {
            "quality" -> {
                AlertDialog(
                    onDismissRequest = { showTrackDialog = null },
                    containerColor = MsBgSecondary,
                    title = { Text("Video Quality", color = MsTextPrimary) },
                    text = {
                        Column(
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.verticalScroll(rememberScrollState())
                        ) {
                            TrackOptionRow(
                                label = "Auto (Fast Start)",
                                selected = selectedVideoQualityAuto,
                                onClick = {
                                    selectedVideoQualityAuto = true
                                    selectedRemoteQualityUrl = null
                                    if (remoteQualities.isNotEmpty() && !primaryRemoteUrl.isNullOrBlank() && streamUrl != primaryRemoteUrl) {
                                        val savedPos = exoPlayer.currentPosition.coerceAtLeast(currentPosMs)
                                        if (savedPos > 0L) currentPosMs = savedPos
                                        streamUrl = primaryRemoteUrl
                                    } else {
                                        exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                                            .buildUpon()
                                            .clearOverridesOfType(C.TRACK_TYPE_VIDEO)
                                            .build()
                                    }
                                    showTrackDialog = null
                                }
                            )
                            if (remoteQualities.isNotEmpty()) {
                                remoteQualities.forEach { q ->
                                    val resolvedQ = Validators.resolveAbsoluteUrl(q.url, BuildConfig.API_BASE_URL)
                                        ?.takeIf { it.isNotBlank() } ?: return@forEach
                                    val baseLabel = q.label?.takeIf { it.isNotBlank() }
                                        ?: q.resolution?.let { "${it}p" }
                                        ?: "HD"
                                    val sizeTag = q.sizeMb?.takeIf { it > 0 }?.let { mb ->
                                        if (mb >= 1024.0) String.format(java.util.Locale.US, " · %.1f GB", mb / 1024.0)
                                        else " · ${mb.toInt()} MB"
                                    }.orEmpty()
                                    TrackOptionRow(
                                        label = "$baseLabel$sizeTag",
                                        selected = !selectedVideoQualityAuto && selectedRemoteQualityUrl == resolvedQ,
                                        onClick = {
                                            selectedVideoQualityAuto = false
                                            selectedRemoteQualityUrl = resolvedQ
                                            if (streamUrl != resolvedQ) {
                                                val savedPos = exoPlayer.currentPosition.coerceAtLeast(currentPosMs)
                                                if (savedPos > 0L) currentPosMs = savedPos
                                                streamUrl = resolvedQ
                                                seekFeedbackLabel = "Quality: $baseLabel"
                                            }
                                            showTrackDialog = null
                                        }
                                    )
                                }
                            } else if (videoTracks.isEmpty()) {
                                Text(
                                    "Adaptive streaming is active for this video.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MsTextSecondary,
                                    modifier = Modifier.padding(top = 4.dp)
                                )
                            } else {
                                videoTracks.forEach { track ->
                                    TrackOptionRow(
                                        label = track.label,
                                        selected = !selectedVideoQualityAuto && track.isSelected,
                                        onClick = {
                                            selectedVideoQualityAuto = false
                                            exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                                                .buildUpon()
                                                .setOverrideForType(
                                                    TrackSelectionOverride(track.group, track.trackIndex)
                                                )
                                                .build()
                                            showTrackDialog = null
                                        }
                                    )
                                }
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showTrackDialog = null }) { Text("Close", color = MsRed) }
                    }
                )
            }

            "audio" -> {
                AlertDialog(
                    onDismissRequest = { showTrackDialog = null },
                    containerColor = MsBgSecondary,
                    title = { Text("Audio Track", color = MsTextPrimary) },
                    text = {
                        if (audioTracks.isEmpty()) {
                            Text("Default audio track is active for this stream.", color = MsTextSecondary)
                        } else {
                            Column(
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.verticalScroll(rememberScrollState())
                            ) {
                                audioTracks.forEach { track ->
                                    TrackOptionRow(
                                        label = track.label,
                                        selected = track.isSelected,
                                        onClick = {
                                            exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                                                .buildUpon()
                                                .setOverrideForType(
                                                    TrackSelectionOverride(track.group, track.trackIndex)
                                                )
                                                .build()
                                            showTrackDialog = null
                                        }
                                    )
                                }
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showTrackDialog = null }) { Text("Close", color = MsRed) }
                    }
                )
            }

            "subtitles" -> {
                AlertDialog(
                    onDismissRequest = { showTrackDialog = null },
                    containerColor = MsBgSecondary,
                    title = { Text("Subtitles", color = MsTextPrimary) },
                    text = {
                        Column(
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.verticalScroll(rememberScrollState())
                        ) {
                            TrackOptionRow(
                                label = "Off",
                                selected = !subtitlesEnabled || textTracks.none { it.isSelected },
                                onClick = {
                                    subtitlesEnabled = false
                                    exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                                        .buildUpon()
                                        .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                                        .build()
                                    showTrackDialog = null
                                }
                            )
                            if (textTracks.isEmpty()) {
                                Text(
                                    "No subtitle tracks are provided for this video.",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MsTextSecondary,
                                    modifier = Modifier.padding(top = 4.dp)
                                )
                            } else {
                                textTracks.forEach { track ->
                                    TrackOptionRow(
                                        label = track.label,
                                        selected = subtitlesEnabled && track.isSelected,
                                        onClick = {
                                            subtitlesEnabled = true
                                            exoPlayer.trackSelectionParameters = exoPlayer.trackSelectionParameters
                                                .buildUpon()
                                                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
                                                .setOverrideForType(
                                                    TrackSelectionOverride(track.group, track.trackIndex)
                                                )
                                                .build()
                                            showTrackDialog = null
                                        }
                                    )
                                }
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showTrackDialog = null }) { Text("Close", color = MsRed) }
                    }
                )
            }

            "speed" -> {
                val speeds = listOf(0.5f, 0.75f, 1.0f, 1.25f, 1.5f, 1.75f, 2.0f)
                AlertDialog(
                    onDismissRequest = { showTrackDialog = null },
                    containerColor = MsBgSecondary,
                    title = { Text("Playback Speed", color = MsTextPrimary) },
                    text = {
                        Column(
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.verticalScroll(rememberScrollState())
                        ) {
                            speeds.forEach { sp ->
                                TrackOptionRow(
                                    label = if (sp == 1.0f) "1.0x (Normal)" else "${sp}x",
                                    selected = playbackSpeed == sp,
                                    onClick = {
                                        playbackSpeed = sp
                                        exoPlayer.playbackParameters = PlaybackParameters(sp)
                                        seekFeedbackLabel = if (sp == 1.0f) "Speed: Normal" else "Speed: ${sp}x"
                                        showTrackDialog = null
                                    }
                                )
                            }
                        }
                    },
                    confirmButton = {
                        TextButton(onClick = { showTrackDialog = null }) { Text("Close", color = MsRed) }
                    }
                )
            }
        }

        // Screen H: Subscription / Promo Expiry Popup
        if (showSubscriptionModal) {
            SubscriptionRequiredDialog(
                title = title,
                variant = subscriptionModalVariant,
                onViewPlans = {
                    showSubscriptionModal = false
                    onOpenPlans()
                },
                onMaybeLater = {
                    showSubscriptionModal = false
                    onBack()
                }
            )
        }
    }
}

@Composable
private fun TrackOptionRow(
    label: String,
    selected: Boolean,
    onClick: () -> Unit
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier
            .fillMaxWidth()
            .tvFocusable(
                onClick = onClick,
                shape = RoundedCornerShape(10.dp),
                focusedScale = 1.03f,
                focusedBorderColor = MsTextPrimary,
                unfocusedBorderColor = if (selected) MsRed else MsBorder
            )
            .background(if (selected) MsRed.copy(alpha = 0.16f) else MsCardBg, RoundedCornerShape(10.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp)
    ) {
        Text(
            text = label,
            color = MsTextPrimary,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal
        )
        if (selected) {
            Icon(Icons.Filled.Check, contentDescription = null, tint = MsRed, modifier = Modifier.size(18.dp))
        }
    }
}

@Composable
private fun PlayerControlIconButton(
    onClick: () -> Unit,
    isTvMode: Boolean,
    content: @Composable () -> Unit
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(44.dp)
            .tvFocusable(
                onClick = onClick,
                shape = CircleShape,
                focusedScale = if (isTvMode) 1.14f else 1.0f,
                focusedBorderColor = MsTextPrimary
            )
    ) {
        content()
    }
}

/**
 * Anchors the opaque white MovieStream logo badge directly over the top-right corner of the
 * active rendered video picture (`RESIZE_MODE_FIT`) so burned-in source watermarks remain cleanly
 * covered across 2.39:1 cinemascope, 16:9 HD, and 4:3 videos on both Android Phone and Android TV.
 */
@Composable
private fun VideoBrandBadgeOverlay(
    videoWidth: Int,
    videoHeight: Int,
    containerSize: IntSize,
    isTvMode: Boolean
) {
    val cw = containerSize.width.toFloat()
    val ch = containerSize.height.toFloat()
    if (cw <= 0f || ch <= 0f) return

    val density = LocalDensity.current
    val vw = if (videoWidth > 0) videoWidth.toFloat() else 16f
    val vh = if (videoHeight > 0) videoHeight.toFloat() else 9f
    val videoAspect = vw / vh
    val containerAspect = cw / ch

    val renderW: Float
    val renderH: Float
    val offsetX: Float
    val offsetY: Float
    if (containerAspect > videoAspect) {
        renderH = ch
        renderW = ch * videoAspect
        offsetX = (cw - renderW) / 2f
        offsetY = 0f
    } else {
        renderW = cw
        renderH = cw / videoAspect
        offsetX = 0f
        offsetY = (ch - renderH) / 2f
    }

    val minW = with(density) { (if (isTvMode) 96.dp else 72.dp).toPx() }
    val minH = with(density) { (if (isTvMode) 30.dp else 24.dp).toPx() }
    val badgeW = max(minW, renderW * 0.175f)
    val badgeH = max(minH, max(badgeW / 3.05f, renderH * 0.058f))
    val leftPx = max(offsetX, offsetX + renderW - renderW * 0.002f - badgeW)
    val topPx = max(offsetY + renderH * 0.012f, offsetY + renderH * 0.086f - badgeH / 2f)

    val badgeWidthDp = with(density) { badgeW.toDp() }
    val badgeHeightDp = with(density) { badgeH.toDp() }

    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .offset { IntOffset(leftPx.roundToInt(), topPx.roundToInt()) }
            .size(width = badgeWidthDp, height = badgeHeightDp)
            .clip(RoundedCornerShape(4.dp))
            .background(Color.White)
            .padding(horizontal = 4.dp, vertical = 2.dp)
    ) {
        Image(
            painter = painterResource(id = R.drawable.moviestream_video_badge),
            contentDescription = "MovieStream",
            contentScale = ContentScale.Fit,
            modifier = Modifier.fillMaxSize()
        )
    }
}
