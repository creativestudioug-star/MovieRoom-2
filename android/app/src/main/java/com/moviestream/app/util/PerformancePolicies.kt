package com.moviestream.app.util

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.roundToInt

/**
 * Pure-Kotlin retry policy for idempotent HTTP GET requests on unstable or slow TV networks.
 * Never retries mutating requests (POST/PUT/DELETE) or 4xx client/auth errors.
 */
object NetworkRetryPolicy {
    const val MAX_GET_RETRIES: Int = 2

    fun isIdempotentMethod(method: String): Boolean {
        return method.equals("GET", ignoreCase = true) || method.equals("HEAD", ignoreCase = true)
    }

    fun shouldRetryHttpCode(code: Int): Boolean {
        return code == 408 || code == 429 || code == 500 || code == 502 || code == 503 || code == 504
    }

    fun backoffDelayMs(attempt: Int): Long {
        return when (attempt) {
            1 -> 350L
            2 -> 900L
            else -> 1_600L
        }
    }
}

/**
 * Coalesces concurrent identical suspending requests under the same key so duplicate
 * UI/lifecycle triggers share a single network call instead of issuing redundant HTTP traffic.
 */
class InFlightRequestDeduplicator {
    private val inFlight = ConcurrentHashMap<String, Deferred<Any?>>()

    @Suppress("UNCHECKED_CAST")
    suspend fun <T> execute(key: String, block: suspend () -> T): T {
        while (true) {
            val existing = inFlight[key]
            if (existing != null) {
                return existing.await() as T
            }

            val created = CompletableDeferred<Any?>()
            val winner = inFlight.putIfAbsent(key, created)
            if (winner != null) {
                return winner.await() as T
            }

            try {
                val result = block()
                created.complete(result)
                return result
            } catch (t: Throwable) {
                created.completeExceptionally(t)
                throw t
            } finally {
                inFlight.remove(key, created)
            }
        }
    }

    fun activeCount(): Int = inFlight.size
}

/**
 * Computes bounded target bitmap dimensions for Coil image requests so Android TV
 * never decodes oversized 1080p/4K posters or backdrops for small carousel cards.
 */
object ImageSizingPolicy {
    fun posterTargetPx(widthDp: Float, density: Float, isTvMode: Boolean): Pair<Int, Int> {
        val rawW = (widthDp * density).roundToInt()
        val maxW = if (isTvMode) 360 else 420
        val minW = 160
        val clampedW = rawW.coerceIn(minW, maxW)
        val clampedH = (clampedW * 1.5f).roundToInt()
        return clampedW to clampedH
    }

    fun backdropTargetPx(isTvMode: Boolean): Pair<Int, Int> {
        return if (isTvMode) 1280 to 720 else 1080 to 608
    }

    fun episodeThumbTargetPx(isTvMode: Boolean): Pair<Int, Int> {
        return if (isTvMode) 420 to 236 else 360 to 202
    }
}

/**
 * Media3 ExoPlayer buffering profile tuned separately for low-memory Android TV devices
 * and standard Android phones/tablets: faster playback start + capped buffer RAM on TV.
 */
data class PlaybackBufferConfig(
    val minBufferMs: Int,
    val maxBufferMs: Int,
    val bufferForPlaybackMs: Int,
    val bufferForPlaybackAfterRebufferMs: Int,
    val backBufferDurationMs: Int,
    val targetBufferBytes: Int
)

object PlaybackBufferProfile {
    fun forDevice(isLowRamOrTv: Boolean): PlaybackBufferConfig {
        return if (isLowRamOrTv) {
            PlaybackBufferConfig(
                minBufferMs = 12_000,
                maxBufferMs = 30_000,
                bufferForPlaybackMs = 350,
                bufferForPlaybackAfterRebufferMs = 900,
                backBufferDurationMs = 5_000,
                targetBufferBytes = 24 * 1024 * 1024
            )
        } else {
            PlaybackBufferConfig(
                minBufferMs = 15_000,
                maxBufferMs = 45_000,
                bufferForPlaybackMs = 400,
                bufferForPlaybackAfterRebufferMs = 1_000,
                backBufferDurationMs = 8_000,
                targetBufferBytes = 48 * 1024 * 1024
            )
        }
    }
}
