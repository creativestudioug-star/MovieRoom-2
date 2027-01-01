package com.moviestream.app.data.media

import android.content.Context
import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.FileDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.cache.CacheDataSink
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheKeyFactory
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.datasource.okhttp.OkHttpDataSource
import com.moviestream.app.ui.tv.isLowRamOrTvDevice
import okhttp3.OkHttpClient
import java.io.File

/**
 * Pure cache routing and key normalization rules for ExoPlayer video segment caching.
 * Kept Android-framework-free so it can be verified directly in JVM unit tests.
 */
object VideoSegmentCachePolicy {
    /** 150 MB bounded LRU disk cache for standard mobile devices (HLS/DASH chunks & MP4 byte ranges). */
    const val MAX_CACHE_BYTES: Long = 150L * 1024L * 1024L

    /** 75 MB bounded LRU disk cache for memory/storage-constrained Android TV devices. */
    const val TV_LOW_RAM_MAX_CACHE_BYTES: Long = 75L * 1024L * 1024L

    /** 5 MB cache fragment size balances progressive MP4 Range seeking with HLS/DASH segment files. */
    const val CACHE_FRAGMENT_SIZE_BYTES: Long = 5L * 1024L * 1024L

    fun maxCacheBytes(isLowRamOrTv: Boolean): Long {
        return if (isLowRamOrTv) TV_LOW_RAM_MAX_CACHE_BYTES else MAX_CACHE_BYTES
    }

    private val VOLATILE_QUERY_PARAMS = setOf(
        "token",
        "expires",
        "exp",
        "sig",
        "sign",
        "signature",
        "hdnts",
        "auth",
        "t",
        "key",
        "verify",
        "token_expire",
        "e",
        "st",
        "h",
        "x-amz-signature",
        "x-amz-credential",
        "x-amz-date",
        "x-amz-expires",
        "x-amz-security-token"
    )

    private val BYPASS_CACHE_PATH_SEGMENTS = listOf(
        "/api/munowatch/play",
        "/api/yocinema/play",
        "/api/download"
    )

    /**
     * Only remote HTTP/HTTPS video streams should go through SimpleCache.
     * Local offline downloads (`file://`, `content://`) already live on disk and bypass the cache
     * to avoid redundant I/O and double storage usage.
     */
    fun shouldUseSegmentCache(scheme: String?): Boolean {
        val normalized = scheme?.trim()?.lowercase().orEmpty()
        return normalized == "http" || normalized == "https"
    }

    /**
     * Signed backend proxy endpoints identify each movie/episode strictly by their signed `ticket`
     * query parameter and stream dynamically through our server, so they must bypass [SimpleCache]
     * and stream directly from the upstream OkHttp DataSource.
     */
    fun shouldUseSegmentCache(scheme: String?, path: String?): Boolean {
        if (!shouldUseSegmentCache(scheme)) return false
        val normalizedPath = path?.trim()?.lowercase().orEmpty()
        if (normalizedPath.isBlank()) return true
        return BYPASS_CACHE_PATH_SEGMENTS.none { normalizedPath.contains(it) }
    }

    /**
     * Produces a stable cache key for a remote stream URI so re-authorized playback sessions
     * with fresh signed URL tokens still hit previously cached video segments while keeping
     * distinct `ticket`-identified media separate.
     * Note: Access authorization is always enforced on the Movie Stream backend BEFORE any URI
     * is passed to ExoPlayer.
     */
    fun buildStableCacheKey(rawUri: String, explicitKey: String? = null): String {
        val custom = explicitKey?.trim()
        if (!custom.isNullOrBlank()) return custom

        val trimmed = rawUri.trim()
        val queryIdx = trimmed.indexOf('?')
        if (queryIdx < 0) return trimmed

        val base = trimmed.substring(0, queryIdx)
        val rawQuery = trimmed.substring(queryIdx + 1).substringBefore('#')
        if (rawQuery.isBlank()) return base

        val keptParams = rawQuery
            .split('&')
            .filter { it.isNotBlank() }
            .mapNotNull { pair ->
                val eqIdx = pair.indexOf('=')
                val name = (if (eqIdx >= 0) pair.substring(0, eqIdx) else pair).trim()
                if (name.isBlank() || name.lowercase() in VOLATILE_QUERY_PARAMS) null else pair
            }
            .sorted()

        return if (keptParams.isEmpty()) base else "$base?${keptParams.joinToString("&")}"
    }
}

/**
 * Application-scoped Media3 [SimpleCache] manager for Movie Stream's ExoPlayer video player.
 *
 * Guarantees a single [SimpleCache] instance per cache directory across the entire process
 * (required by Media3 to prevent lock collisions), applies LRU eviction (150 MB cap),
 * routes direct HTTP/HTTPS streams through [CacheDataSource] with error-resilient fallback,
 * and bypasses the cache for signed proxy endpoints and local offline files (`file://` / `content://`).
 */
@OptIn(UnstableApi::class)
class VideoSegmentCache(context: Context) {

    private val appContext = context.applicationContext
    private val cacheLock = Any()

    @Volatile
    private var simpleCacheInstance: SimpleCache? = null

    private fun getOrCreateSimpleCache(): SimpleCache {
        simpleCacheInstance?.let { return it }
        return synchronized(cacheLock) {
            simpleCacheInstance ?: run {
                // Wipe legacy v1 cache folder that could contain colliding proxy cache entries
                runCatching {
                    val legacyDir = File(appContext.cacheDir, LEGACY_CACHE_DIR_NAME)
                    if (legacyDir.exists()) legacyDir.deleteRecursively()
                }
                val cacheDir = File(appContext.cacheDir, CACHE_DIR_NAME).apply {
                    if (!exists()) mkdirs()
                }
                val maxBytes = VideoSegmentCachePolicy.maxCacheBytes(isLowRamOrTvDevice(appContext))
                val evictor = LeastRecentlyUsedCacheEvictor(maxBytes)
                val databaseProvider = StandaloneDatabaseProvider(appContext)
                SimpleCache(cacheDir, evictor, databaseProvider).also {
                    simpleCacheInstance = it
                }
            }
        }
    }

    private val stableCacheKeyFactory = CacheKeyFactory { dataSpec ->
        VideoSegmentCachePolicy.buildStableCacheKey(
            rawUri = dataSpec.uri.toString(),
            explicitKey = dataSpec.key
        )
    }

    /**
     * Builds a Media3 [DataSource.Factory] backed by [SimpleCache] + [OkHttpDataSource] for
     * direct HTTP/HTTPS streams (HLS segments and MP4 byte ranges), while streaming signed proxy
     * URLs and local offline downloads directly through [DefaultDataSource].
     */
    fun createDataSourceFactory(
        mediaOkHttpClient: OkHttpClient,
        userAgent: String
    ): DataSource.Factory {
        val okHttpFactory = OkHttpDataSource.Factory(mediaOkHttpClient)
            .setUserAgent(userAgent)
        val directDataSourceFactory = DefaultDataSource.Factory(appContext, okHttpFactory)

        val cache = runCatching { getOrCreateSimpleCache() }.getOrNull()
            ?: return directDataSourceFactory

        val cacheSinkFactory = CacheDataSink.Factory()
            .setCache(cache)
            .setFragmentSize(VideoSegmentCachePolicy.CACHE_FRAGMENT_SIZE_BYTES)

        val cacheDataSourceFactory = CacheDataSource.Factory()
            .setCache(cache)
            .setCacheKeyFactory(stableCacheKeyFactory)
            .setUpstreamDataSourceFactory(okHttpFactory)
            .setCacheReadDataSourceFactory(FileDataSource.Factory())
            .setCacheWriteDataSinkFactory(cacheSinkFactory)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)

        return SchemeAwareCacheDataSourceFactory(
            cachedRemoteFactory = cacheDataSourceFactory,
            directLocalFactory = directDataSourceFactory
        )
    }

    /**
     * Returns the current disk usage in bytes of the ExoPlayer video segment cache.
     */
    fun getCachedBytes(): Long = runCatching {
        simpleCacheInstance?.cacheSpace ?: 0L
    }.getOrDefault(0L)

    /**
     * Evicts all cached remote video segments (called on user logout to protect privacy
     * and free temporary disk space without affecting completed offline downloads).
     */
    fun clearAllSegments() {
        val cache = runCatching { getOrCreateSimpleCache() }.getOrNull() ?: return
        synchronized(cacheLock) {
            runCatching {
                cache.keys.toList().forEach { key ->
                    cache.removeResource(key)
                }
            }
        }
    }

    /**
     * Releases the underlying [SimpleCache] file locks if the process shuts down cleanly.
     */
    fun release() {
        synchronized(cacheLock) {
            runCatching { simpleCacheInstance?.release() }
            simpleCacheInstance = null
        }
    }

    companion object {
        private const val LEGACY_CACHE_DIR_NAME = "exo_video_segment_cache"
        private const val CACHE_DIR_NAME = "video_segment_cache_v2"
    }
}

/**
 * Delegates direct HTTP/HTTPS [DataSpec]s to [CacheDataSource] so remote video segments are cached
 * locally via [SimpleCache], and routes signed proxy paths and `file://` / `content://` offline
 * downloads directly to [DefaultDataSource].
 */
@OptIn(UnstableApi::class)
private class SchemeAwareCacheDataSourceFactory(
    private val cachedRemoteFactory: DataSource.Factory,
    private val directLocalFactory: DataSource.Factory
) : DataSource.Factory {

    override fun createDataSource(): DataSource = SchemeAwareCacheDataSource(
        cachedRemoteDataSource = cachedRemoteFactory.createDataSource(),
        directLocalDataSource = directLocalFactory.createDataSource()
    )
}

@OptIn(UnstableApi::class)
private class SchemeAwareCacheDataSource(
    private val cachedRemoteDataSource: DataSource,
    private val directLocalDataSource: DataSource
) : DataSource {

    private var activeDataSource: DataSource? = null

    override fun addTransferListener(transferListener: TransferListener) {
        cachedRemoteDataSource.addTransferListener(transferListener)
        directLocalDataSource.addTransferListener(transferListener)
    }

    override fun open(dataSpec: DataSpec): Long {
        val target = if (
            VideoSegmentCachePolicy.shouldUseSegmentCache(
                scheme = dataSpec.uri.scheme,
                path = dataSpec.uri.path
            )
        ) {
            cachedRemoteDataSource
        } else {
            directLocalDataSource
        }
        activeDataSource = target
        return target.open(dataSpec)
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val source = activeDataSource ?: return -1
        return source.read(buffer, offset, length)
    }

    override fun getUri(): Uri? = activeDataSource?.uri

    override fun getResponseHeaders(): Map<String, List<String>> {
        return activeDataSource?.responseHeaders ?: emptyMap()
    }

    override fun close() {
        try {
            activeDataSource?.close()
        } finally {
            activeDataSource = null
        }
    }
}
