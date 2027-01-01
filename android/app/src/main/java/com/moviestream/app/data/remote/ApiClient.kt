package com.moviestream.app.data.remote

import android.content.Context
import com.google.gson.Gson
import com.moviestream.app.BuildConfig
import com.moviestream.app.data.local.DeviceIdentityProvider
import com.moviestream.app.data.local.TokenStore
import com.moviestream.app.data.model.AuthRequest
import com.moviestream.app.data.model.AuthResponse
import com.moviestream.app.util.NetworkRetryPolicy
import okhttp3.Authenticator
import okhttp3.Cache
import okhttp3.CacheControl
import okhttp3.ConnectionPool
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.Route
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

class ApiClient(
    context: Context,
    private val tokenStore: TokenStore,
    private val deviceIdentityProvider: DeviceIdentityProvider,
    private val onDeviceRevoked: (String) -> Unit = {},
    private val onSessionExpired: (String) -> Unit = onDeviceRevoked
) {
    private val appContext = context.applicationContext
    private val gson by lazy { Gson() }
    private val refreshLock = Any()

    // Dedicated HTTP disk cache for public catalog responses (ETag / 304 Not Modified revalidation).
    // Lazily created so disk I/O never touches the main thread during startup.
    private val apiHttpCacheLazy = lazy {
        Cache(
            File(appContext.cacheDir, "http_api_cache"),
            20L * 1024 * 1024 // 20 MB
        )
    }
    private val apiHttpCache: Cache by apiHttpCacheLazy

    // Dedicated HTTP cache for poster/backdrop/thumbnail image fetches used by Coil.
    private val imageHttpCache: Cache by lazy {
        Cache(
            File(appContext.cacheDir, "http_image_cache"),
            60L * 1024 * 1024 // 60 MB
        )
    }

    private val sharedConnectionPool by lazy { ConnectionPool(8, 5, TimeUnit.MINUTES) }

    // Dedicated client without Authenticator to execute token refresh safely without recursion
    private val refreshClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectionPool(sharedConnectionPool)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(12, TimeUnit.SECONDS)
            .callTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    private fun isPublicCacheableApiRequest(request: Request): Boolean {
        if (!request.method.equals("GET", ignoreCase = true)) return false
        val path = request.url.encodedPath
        return path.endsWith("/api/mobile/catalog") || path.endsWith("/api/mobile/app-update")
    }

    private fun isPublicUnauthenticatedRoute(request: Request): Boolean {
        if (!request.method.equals("GET", ignoreCase = true)) return false
        val path = request.url.encodedPath
        return path.endsWith("/api/mobile/catalog") ||
            path.endsWith("/api/mobile/app-update") ||
            path.endsWith("/api/mobile/health")
    }

    /**
     * Controlled retry with exponential backoff strictly for idempotent GET requests facing
     * transient network failures or 502/503/504 upstream hiccups. When a public cacheable GET
     * still fails on a slow/offline TV network, gracefully falls back to OkHttp's cached response.
     */
    private val idempotentRetryInterceptor = Interceptor { chain ->
        val request = chain.request()
        if (!NetworkRetryPolicy.isIdempotentMethod(request.method)) {
            return@Interceptor chain.proceed(request)
        }

        var attempt = 0
        var lastException: IOException? = null
        while (attempt <= NetworkRetryPolicy.MAX_GET_RETRIES) {
            try {
                val response = chain.proceed(request)
                if (!NetworkRetryPolicy.shouldRetryHttpCode(response.code) ||
                    attempt == NetworkRetryPolicy.MAX_GET_RETRIES
                ) {
                    return@Interceptor response
                }
                response.close()
            } catch (ioe: IOException) {
                lastException = ioe
                if (attempt == NetworkRetryPolicy.MAX_GET_RETRIES) {
                    break
                }
            }
            attempt++
            try {
                Thread.sleep(NetworkRetryPolicy.backoffDelayMs(attempt))
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            }
        }

        // Graceful offline/slow-network fallback for public cacheable catalog reads
        if (isPublicCacheableApiRequest(request)) {
            val staleRequest = request.newBuilder()
                .cacheControl(
                    CacheControl.Builder()
                        .onlyIfCached()
                        .maxStale(7, TimeUnit.DAYS)
                        .build()
                )
                .build()
            val cachedResponse = runCatching { chain.proceed(staleRequest) }.getOrNull()
            if (cachedResponse != null && cachedResponse.isSuccessful) {
                return@Interceptor cachedResponse
            }
            cachedResponse?.close()
        }

        throw lastException ?: IOException("Network request failed after retries")
    }

    private val authInterceptor = Interceptor { chain ->
        val original = chain.request()
        val builder = original.newBuilder()
            .header("Accept", "application/json")
            .header("User-Agent", USER_AGENT)

        // Never attach Authorization or X-Device-Id headers to public catalog/update/health GET requests
        // so Bunny CDN and local HTTP caches stay safe and user JWTs only hit private endpoints.
        if (!isPublicUnauthenticatedRoute(original)) {
            val token = tokenStore.accessToken
            if (!token.isNullOrBlank() && original.header("Authorization").isNullOrBlank()) {
                builder.header("Authorization", "Bearer $token")
            }
            if (original.header("X-Device-Id").isNullOrBlank()) {
                builder.header("X-Device-Id", deviceIdentityProvider.getDeviceId())
            }
        }

        // Enforce strict no-cache on all non-public/authenticated requests (auth, account,
        // subscription status, payments, stream tickets, download links, preview heartbeats,
        // referrals, and device management).
        if (!isPublicCacheableApiRequest(original)) {
            builder.cacheControl(CacheControl.FORCE_NETWORK)
        }

        val response = chain.proceed(builder.build())

        // If the backend rejects this device because it was remotely logged out or blocked,
        // immediately clear the local session and notify the ViewModel.
        if (response.code == 403 && !isPublicUnauthenticatedRoute(original)) {
            val peeked = runCatching { response.peekBody(8192).string() }.getOrNull().orEmpty()
            if (peeked.contains("DEVICE_REVOKED") || peeked.contains("DEVICE_BLOCKED")) {
                tokenStore.clearSession()
                val errMsg = runCatching {
                    val map = gson.fromJson(peeked, Map::class.java)
                    (map?.get("error") as? String) ?: "This device was logged out remotely."
                }.getOrDefault("This device was logged out remotely.")
                onDeviceRevoked(errMsg)
            }
        }

        response
    }

    /**
     * Network interceptor guaranteeing private/auth/payment/streaming responses are NEVER persisted
     * in OkHttp's HTTP disk cache, while allowing public GET /api/mobile/catalog and
     * /api/mobile/app-update responses to leverage Bunny CDN Cache-Control + ETag / 304 revalidation.
     */
    private val cachePolicyNetworkInterceptor = Interceptor { chain ->
        val request = chain.request()
        val response = chain.proceed(request)

        if (!isPublicCacheableApiRequest(request)) {
            return@Interceptor response.newBuilder()
                .header("Cache-Control", "private, no-store, no-cache, must-revalidate")
                .header("CDN-Cache-Control", "no-store")
                .removeHeader("Pragma")
                .build()
        }

        // Preserve Bunny CDN / origin Cache-Control & ETag headers for public cacheable routes;
        // remove legacy Pragma header so OkHttp honors Cache-Control cleanly.
        val existingCc = response.header("Cache-Control")
        if (existingCc.isNullOrBlank() && response.isSuccessful) {
            return@Interceptor response.newBuilder()
                .header("Cache-Control", "public, max-age=60, stale-while-revalidate=300")
                .removeHeader("Pragma")
                .build()
        }

        response.newBuilder()
            .removeHeader("Pragma")
            .build()
    }

    /**
     * Automatically refreshes expired Supabase JWTs on HTTP 401 across every authenticated endpoint
     * (account, stream, preview beat, downloads, watchlist, progress, referrals, devices, and MarzPay payments).
     */
    private val tokenAuthenticator = Authenticator { _: Route?, response: Response ->
        val path = response.request.url.encodedPath
        if (
            path.endsWith("/api/mobile/auth") ||
            isPublicUnauthenticatedRoute(response.request) ||
            response.request.header(HEADER_AUTH_RETRY) != null
        ) {
            return@Authenticator null
        }

        val failedToken = response.request.header("Authorization")?.removePrefix("Bearer ")?.trim()

        synchronized(refreshLock) {
            val currentToken = tokenStore.accessToken
            if (!currentToken.isNullOrBlank() && currentToken != failedToken) {
                return@synchronized response.request.newBuilder()
                    .header("Authorization", "Bearer $currentToken")
                    .header(HEADER_AUTH_RETRY, "1")
                    .build()
            }

            val refreshToken = tokenStore.refreshToken
            if (refreshToken.isNullOrBlank()) {
                return@synchronized null
            }

            val newToken = performTokenRefresh(refreshToken)
            if (newToken.isNullOrBlank()) {
                return@synchronized null
            }

            response.request.newBuilder()
                .header("Authorization", "Bearer $newToken")
                .header(HEADER_AUTH_RETRY, "1")
                .build()
        }
    }

    private fun performTokenRefresh(refreshToken: String): String? {
        return runCatching {
            val payload = gson.toJson(
                AuthRequest(
                    action = "refresh",
                    refreshToken = refreshToken,
                    deviceId = deviceIdentityProvider.getDeviceId(),
                    deviceName = deviceIdentityProvider.getDeviceName(),
                    deviceType = deviceIdentityProvider.getDeviceType()
                )
            )
            val req = Request.Builder()
                .url("${BuildConfig.API_BASE_URL}api/mobile/auth")
                .header("Accept", "application/json")
                .header("User-Agent", USER_AGENT)
                .header("X-Device-Id", deviceIdentityProvider.getDeviceId())
                .cacheControl(CacheControl.FORCE_NETWORK)
                .post(payload.toRequestBody(JSON_MEDIA_TYPE))
                .build()

            refreshClient.newCall(req).execute().use { res ->
                if (!res.isSuccessful) {
                    if (res.code == 401) {
                        tokenStore.clearSession()
                        onSessionExpired("Your session expired. Please sign in again.")
                    }
                    return null
                }
                val body = res.body?.string() ?: return null
                val parsed = gson.fromJson(body, AuthResponse::class.java)
                if (parsed != null && parsed.accessToken.isNotBlank()) {
                    tokenStore.saveSession(parsed.accessToken, parsed.refreshToken.ifBlank { refreshToken })
                    parsed.accessToken
                } else {
                    null
                }
            }
        }.getOrNull()
    }

    private val okHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .cache(apiHttpCache)
            .connectionPool(sharedConnectionPool)
            .addInterceptor(authInterceptor)
            .addInterceptor(idempotentRetryInterceptor)
            .addNetworkInterceptor(cachePolicyNetworkInterceptor)
            .authenticator(tokenAuthenticator)
            .apply {
                if (BuildConfig.DEBUG) {
                    addInterceptor(HttpLoggingInterceptor().apply {
                        redactHeader("Authorization")
                        redactHeader("Cookie")
                        redactHeader("X-Device-Id")
                        level = HttpLoggingInterceptor.Level.BASIC
                    })
                }
            }
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .callTimeout(40, TimeUnit.SECONDS)
            .build()
    }

    /**
     * Network interceptor for public poster/backdrop/thumbnail image fetches.
     * Respects Bunny CDN Cache-Control and ETag headers and applies a safe 7-day cache fallback
     * only when an upstream image omits Cache-Control. Never caches error responses.
     */
    private val cdnImageCacheNetworkInterceptor = Interceptor { chain ->
        val response = chain.proceed(chain.request())
        if (!response.isSuccessful) {
            return@Interceptor response.newBuilder()
                .header("Cache-Control", "no-store")
                .build()
        }

        val existingCc = response.header("Cache-Control")
        val builder = response.newBuilder().removeHeader("Pragma")
        if (existingCc.isNullOrBlank() || existingCc.contains("no-cache", ignoreCase = true)) {
            builder.header("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400")
        }
        builder.build()
    }

    /**
     * Public image HTTP client for Coil (posters, backdrops, episode thumbnails).
     * Never sends Authorization or Cookie headers and caches Bunny CDN-backed images on disk.
     */
    val imageOkHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .cache(imageHttpCache)
            .connectionPool(sharedConnectionPool)
            .addInterceptor { chain ->
                val req = chain.request().newBuilder()
                    .removeHeader("Authorization")
                    .removeHeader("Cookie")
                    .header("User-Agent", USER_AGENT)
                    .header("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8")
                    .build()
                chain.proceed(req)
            }
            .addNetworkInterceptor(cdnImageCacheNetworkInterceptor)
            .followRedirects(true)
            .followSslRedirects(true)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .callTimeout(18, TimeUnit.SECONDS)
            .build()
    }

    /**
     * Streaming HTTP client used by Media3 ExoPlayer (supports HTTP Range requests,
     * cross-protocol CDN redirects, Referer stripping for direct BunnyCDN/edge links,
     * and generous read timeouts for TV & mobile networks).
     */
    val mediaOkHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectionPool(sharedConnectionPool)
            .addInterceptor { chain ->
                val original = chain.request()
                val req = original.newBuilder()
                    .removeHeader("Referer")
                    .removeHeader("Origin")
                    .header("User-Agent", USER_AGENT)
                    .build()
                chain.proceed(req)
            }
            .followRedirects(true)
            .followSslRedirects(true)
            .retryOnConnectionFailure(true)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(35, TimeUnit.SECONDS)
            .build()
    }

    val api: MovieStreamApi by lazy {
        Retrofit.Builder()
            .baseUrl(BuildConfig.API_BASE_URL)
            .client(okHttpClient)
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(MovieStreamApi::class.java)
    }

    fun clearHttpCache() {
        if (apiHttpCacheLazy.isInitialized()) {
            runCatching { apiHttpCache.evictAll() }
        }
    }

    companion object {
        private const val HEADER_AUTH_RETRY = "X-MovieStream-Auth-Retry"
        const val USER_AGENT = "MovieStreamAndroid/2.3 (Linux; Android)"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}
