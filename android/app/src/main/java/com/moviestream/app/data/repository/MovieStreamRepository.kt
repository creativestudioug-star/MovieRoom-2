package com.moviestream.app.data.repository

import com.google.gson.Gson
import com.moviestream.app.data.local.DeviceIdentityProvider
import com.moviestream.app.data.local.MovieStreamLocalDb
import com.moviestream.app.data.local.TokenStore
import com.moviestream.app.data.model.AccountActionRequest
import com.moviestream.app.data.model.AccountActionResponse
import com.moviestream.app.data.model.AccountResponse
import com.moviestream.app.data.model.AppUpdateResponse
import com.moviestream.app.data.model.AuthRequest
import com.moviestream.app.data.model.AuthResponse
import com.moviestream.app.data.model.CatalogResponse
import com.moviestream.app.data.model.DeviceActionRequest
import com.moviestream.app.data.model.DeviceLimitBlockedError
import com.moviestream.app.data.model.DevicesListResponse
import com.moviestream.app.data.model.DownloadAuthResponse
import com.moviestream.app.data.model.HealthResponse
import com.moviestream.app.data.model.MovieDto
import com.moviestream.app.data.model.PaymentActionRequest
import com.moviestream.app.data.model.PaymentActionResponse
import com.moviestream.app.data.model.PreviewBeatRequest
import com.moviestream.app.data.model.PreviewBeatResponse
import com.moviestream.app.data.model.ReferralActionRequest
import com.moviestream.app.data.model.ReferralDashboardResponse
import com.moviestream.app.data.model.ReferralWithdrawResponse
import com.moviestream.app.data.model.SeriesDto
import com.moviestream.app.data.model.StreamRequest
import com.moviestream.app.data.model.StreamResponse
import com.moviestream.app.data.model.ViewingAccessStatusDto
import com.moviestream.app.data.remote.MovieStreamApi
import com.moviestream.app.util.InFlightRequestDeduplicator
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import retrofit2.Response

private class TtlLruCache<V>(
    private val maxEntries: Int,
    private val ttlMs: Long
) {
    private data class Entry<V>(val value: V, val expiresAt: Long)

    private val map = object : LinkedHashMap<String, Entry<V>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry<V>>?): Boolean {
            return size > maxEntries
        }
    }

    @Synchronized
    fun get(key: String): V? {
        val entry = map[key] ?: return null
        if (System.currentTimeMillis() > entry.expiresAt) {
            map.remove(key)
            return null
        }
        return entry.value
    }

    @Synchronized
    fun put(key: String, value: V) {
        map[key] = Entry(value, System.currentTimeMillis() + ttlMs)
    }

    @Synchronized
    fun clear() {
        map.clear()
    }
}

class DeviceLimitException(
    val blockInfo: DeviceLimitBlockedError
) : IllegalStateException(blockInfo.error)

class MovieStreamRepository(
    private val api: MovieStreamApi,
    private val tokenStore: TokenStore,
    private val localDb: MovieStreamLocalDb,
    private val deviceIdentityProvider: DeviceIdentityProvider,
    private val clearHttpCache: () -> Unit = {}
) {
    private val gson = Gson()
    private val deduplicator = InFlightRequestDeduplicator()

    // Bounded in-memory TTL caches strictly for public catalog reads (search, paginated browse,
    // movie/series details).
    private val catalogQueryCache = TtlLruCache<CatalogResponse>(maxEntries = 32, ttlMs = 180_000L)
    private val movieDetailCache = TtlLruCache<MovieDto>(maxEntries = 48, ttlMs = 240_000L)
    private val seriesDetailCache = TtlLruCache<SeriesDto>(maxEntries = 48, ttlMs = 240_000L)

    // Short-TTL cache strictly for active unlimited stream tickets (prevents repeated /api/mobile/stream
    // requests on player recomposition/rotation; bypassed on forceRefresh or preview-limited sessions).
    private val streamAuthCache = TtlLruCache<StreamResponse>(maxEntries = 10, ttlMs = 45_000L)

    private fun extractError(response: Response<*>): String {
        val raw = runCatching { response.errorBody()?.string() }.getOrNull()
        if (!raw.isNullOrBlank()) {
            val map = runCatching { gson.fromJson(raw, Map::class.java) }.getOrNull()
            val err = map?.get("error") as? String ?: map?.get("message") as? String
            if (!err.isNullOrBlank()) return err
        }
        return "Request failed (HTTP ${response.code()})"
    }

    suspend fun checkHealth(): Result<HealthResponse> = runCatching {
        val res = api.getHealth()
        val body = res.body()
        if (!res.isSuccessful || body == null) error(extractError(res))
        body
    }

    suspend fun checkForAppUpdate(
        currentVersionCode: Int,
        currentVersionName: String
    ): Result<AppUpdateResponse> = runCatching {
        val res = api.checkAppUpdate(
            versionCode = currentVersionCode,
            versionName = currentVersionName
        )
        val body = res.body()
        if (!res.isSuccessful || body == null) error(extractError(res))
        body
    }

    suspend fun login(identifier: String, password: String): Result<AuthResponse> = runCatching {
        val res = api.auth(
            AuthRequest(
                action = "login",
                identifier = identifier.trim(),
                password = password,
                deviceId = deviceIdentityProvider.getDeviceId(),
                deviceName = deviceIdentityProvider.getDeviceName(),
                deviceType = deviceIdentityProvider.getDeviceType()
            )
        )
        if (res.code() == 403) {
            val raw = runCatching { res.errorBody()?.string() }.getOrNull()
            if (!raw.isNullOrBlank()) {
                val blocked = runCatching { gson.fromJson(raw, DeviceLimitBlockedError::class.java) }.getOrNull()
                if (blocked != null && blocked.code == "DEVICE_LIMIT_REACHED") {
                    throw DeviceLimitException(blocked)
                }
                val map = runCatching { gson.fromJson(raw, Map::class.java) }.getOrNull()
                val err = map?.get("error") as? String
                if (!err.isNullOrBlank()) error(err)
            }
        }
        val body = res.body()
        if (!res.isSuccessful || body == null || body.accessToken.isBlank()) {
            error(body?.error ?: extractError(res))
        }
        tokenStore.saveSession(body.accessToken, body.refreshToken)
        body
    }

    suspend fun signUp(
        fullName: String,
        email: String,
        phone: String,
        password: String,
        referralCode: String? = null,
        whatsappOptIn: Boolean = true,
        acceptedTerms: Boolean = true
    ): Result<AuthResponse> = runCatching {
        val cleanRef = referralCode?.trim()?.uppercase()?.takeIf { it.isNotBlank() }
        val res = api.auth(
            AuthRequest(
                action = "signup",
                fullName = fullName.trim(),
                email = email.trim(),
                phone = phone.trim(),
                password = password,
                referralCode = cleanRef,
                whatsappOptIn = whatsappOptIn,
                acceptedTerms = acceptedTerms,
                deviceId = deviceIdentityProvider.getDeviceId(),
                deviceName = deviceIdentityProvider.getDeviceName(),
                deviceType = deviceIdentityProvider.getDeviceType()
            )
        )
        val body = res.body()
        if (!res.isSuccessful || body == null) {
            error(body?.error ?: extractError(res))
        }
        if (body.accessToken.isNotBlank()) {
            tokenStore.saveSession(body.accessToken, body.refreshToken)
        }
        body
    }

    suspend fun forgotPassword(identifier: String): Result<String> = runCatching {
        val res = api.auth(AuthRequest(action = "forgot-password", identifier = identifier.trim()))
        val body = res.body()
        if (!res.isSuccessful || body == null) error(body?.error ?: extractError(res))
        body.message ?: "If an account exists, a password reset link has been sent."
    }

    suspend fun changePassword(currentPassword: String, newPassword: String): Result<String> =
        runCatching {
            val res = api.auth(
                AuthRequest(
                    action = "change-password",
                    currentPassword = currentPassword,
                    newPassword = newPassword
                )
            )
            val body = res.body()
            if (!res.isSuccessful || body == null || !body.ok) {
                error(body?.error ?: extractError(res))
            }
            body.message ?: "Your password has been updated."
        }

    suspend fun logout() {
        runCatching {
            api.auth(
                AuthRequest(
                    action = "logout",
                    deviceId = deviceIdentityProvider.getDeviceId()
                )
            )
        }
        tokenStore.clearSession()
        streamAuthCache.clear()
        withContext(Dispatchers.IO) {
            runCatching { localDb.clearAccountCache() }
        }
    }

    fun isLoggedIn(): Boolean = tokenStore.hasSession()

    fun clearCatalogCaches() {
        catalogQueryCache.clear()
        movieDetailCache.clear()
        seriesDetailCache.clear()
        streamAuthCache.clear()
        clearHttpCache()
    }

    /**
     * Releases in-memory LRU caches in response to Android TV onTrimMemory / onLowMemory signals.
     */
    fun trimMemoryCaches(aggressive: Boolean = false) {
        catalogQueryCache.clear()
        if (aggressive) {
            movieDetailCache.clear()
            seriesDetailCache.clear()
            streamAuthCache.clear()
        }
    }

    suspend fun loadCachedCatalog(catalogue: String = "translated"): CatalogResponse? = withContext(Dispatchers.IO) {
        runCatching { localDb.loadCachedCatalog(catalogue) }.getOrNull()
    }

    suspend fun isCatalogCacheFresh(
        maxAgeMs: Long = 120_000L,
        catalogue: String = "translated"
    ): Boolean = withContext(Dispatchers.IO) {
        runCatching { localDb.isCatalogFresh(maxAgeMs, catalogue) }.getOrDefault(false)
    }

    suspend fun loadCachedAccount(): AccountResponse? = withContext(Dispatchers.IO) {
        runCatching { localDb.loadCachedAccount() }.getOrNull()
    }

    suspend fun loadCatalog(
        query: String? = null,
        genre: String? = null,
        category: String? = null,
        vj: String? = null,
        year: Int? = null,
        catalogue: String = "translated",
        page: Int = 1,
        limit: Int = 40,
        forceRefresh: Boolean = false
    ): Result<CatalogResponse> = runCatching {
        val normalizedCatalogue = catalogue.trim().lowercase().ifBlank { "translated" }
        val isHome = query.isNullOrBlank() &&
            genre.isNullOrBlank() &&
            category.isNullOrBlank() &&
            vj.isNullOrBlank() &&
            year == null &&
            page == 1
        val normalizedKey = "cat:${if (isHome) "home" else "search"}:$normalizedCatalogue:${query.orEmpty().trim().lowercase()}:${genre.orEmpty().lowercase()}:${category.orEmpty().lowercase()}:${vj.orEmpty().lowercase()}:${year ?: ""}:$page:$limit"

        if (forceRefresh) {
            clearCatalogCaches()
        } else {
            catalogQueryCache.get(normalizedKey)?.let { cached ->
                return@runCatching cached
            }
        }

        deduplicator.execute(normalizedKey) {
            val res = api.getCatalog(
                type = if (isHome) "home" else "search",
                query = query?.takeIf { it.isNotBlank() },
                genre = genre?.takeIf { it.isNotBlank() },
                category = category?.takeIf { it.isNotBlank() },
                vj = vj?.takeIf { it.isNotBlank() },
                year = year,
                catalogue = normalizedCatalogue,
                page = page,
                limit = limit
            )
            val body = res.body()
            if (!res.isSuccessful || body == null) error(extractError(res))
            catalogQueryCache.put(normalizedKey, body)

            if (isHome) {
                withContext(Dispatchers.IO) {
                    runCatching { localDb.saveCatalog(body, normalizedCatalogue) }
                }
            }
            body
        }
    }

    suspend fun loadMoviesPage(
        page: Int,
        limit: Int = 24,
        genre: String? = null,
        category: String? = null,
        vj: String? = null,
        year: Int? = null,
        sort: String? = null,
        catalogue: String = "translated",
        forceRefresh: Boolean = false
    ): Result<CatalogResponse> = runCatching {
        val normalizedCatalogue = catalogue.trim().lowercase().ifBlank { "translated" }
        val normalizedGenre = genre?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
        val normalizedCategory = category?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
        val normalizedVj = vj?.trim()?.takeIf { it.isNotBlank() }
        val normalizedSort = sort?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
        val cacheKey = "movies:$normalizedCatalogue:${normalizedGenre.orEmpty()}:${normalizedCategory.orEmpty()}:${normalizedVj.orEmpty().lowercase()}:${year ?: ""}:${normalizedSort.orEmpty()}:$page:$limit"
        if (!forceRefresh) {
            catalogQueryCache.get(cacheKey)?.let { cached ->
                return@runCatching cached
            }
        }

        deduplicator.execute(cacheKey) {
            val res = api.getCatalog(
                type = "movies",
                genre = normalizedGenre,
                category = normalizedCategory,
                vj = normalizedVj,
                year = year,
                sort = normalizedSort,
                catalogue = normalizedCatalogue,
                page = page,
                limit = limit
            )
            val body = res.body()
            if (!res.isSuccessful || body == null) error(extractError(res))
            catalogQueryCache.put(cacheKey, body)

            if (normalizedGenre == null && normalizedCategory == null && normalizedVj == null && year == null && normalizedSort == null && body.movies.isNotEmpty()) {
                val offset = (page - 1) * limit
                withContext(Dispatchers.IO) {
                    runCatching { localDb.appendMovies(body.movies, offset) }
                }
            }
            body
        }
    }

    suspend fun loadSeriesPage(
        page: Int,
        limit: Int = 24,
        genre: String? = null,
        vj: String? = null,
        year: Int? = null,
        sort: String? = null,
        catalogue: String = "translated",
        forceRefresh: Boolean = false
    ): Result<CatalogResponse> = runCatching {
        val normalizedCatalogue = catalogue.trim().lowercase().ifBlank { "translated" }
        val normalizedGenre = genre?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
        val normalizedVj = vj?.trim()?.takeIf { it.isNotBlank() }
        val normalizedSort = sort?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
        val cacheKey = "series:$normalizedCatalogue:${normalizedGenre.orEmpty()}:${normalizedVj.orEmpty().lowercase()}:${year ?: ""}:${normalizedSort.orEmpty()}:$page:$limit"
        if (!forceRefresh) {
            catalogQueryCache.get(cacheKey)?.let { cached ->
                return@runCatching cached
            }
        }

        deduplicator.execute(cacheKey) {
            val res = api.getCatalog(
                type = "series",
                genre = normalizedGenre,
                vj = normalizedVj,
                year = year,
                sort = normalizedSort,
                catalogue = normalizedCatalogue,
                page = page,
                limit = limit
            )
            val body = res.body()
            if (!res.isSuccessful || body == null) error(extractError(res))
            catalogQueryCache.put(cacheKey, body)

            if (normalizedGenre == null && normalizedVj == null && year == null && normalizedSort == null && body.series.isNotEmpty()) {
                val offset = (page - 1) * limit
                withContext(Dispatchers.IO) {
                    runCatching { localDb.appendSeries(body.series, offset) }
                }
            }
            body
        }
    }

    suspend fun loadPlans(): Result<List<com.moviestream.app.data.model.SubscriptionPlanDto>> = runCatching {
        deduplicator.execute("plans") {
            val res = api.getCatalog(type = "plans")
            val body = res.body()
            if (!res.isSuccessful || body == null) error(extractError(res))
            body.plans
        }
    }

    suspend fun loadMovieDetail(slugOrId: String, forceRefresh: Boolean = false): Result<MovieDto> = runCatching {
        if (!forceRefresh) {
            movieDetailCache.get(slugOrId)?.let { cached ->
                return@runCatching cached
            }
        }

        deduplicator.execute("movie:$slugOrId") {
            val res = api.getMovieDetail(slug = slugOrId)
            val movie = res.body()?.movie
            if (res.isSuccessful && movie != null) {
                movieDetailCache.put(slugOrId, movie)
                movieDetailCache.put(movie.slug, movie)
                withContext(Dispatchers.IO) {
                    runCatching { localDb.upsertMovie(movie) }
                }
                return@execute movie
            }
            val cached = withContext(Dispatchers.IO) {
                runCatching { localDb.getMovieBySlugOrId(slugOrId) }.getOrNull()
            }
            if (cached != null) return@execute cached
            error(res.body()?.error ?: extractError(res))
        }
    }

    suspend fun loadSeriesDetail(slugOrId: String, forceRefresh: Boolean = false): Result<SeriesDto> = runCatching {
        if (!forceRefresh) {
            seriesDetailCache.get(slugOrId)?.let { cached ->
                return@runCatching cached
            }
        }

        deduplicator.execute("series:$slugOrId") {
            val res = api.getSeriesDetail(slug = slugOrId)
            val show = res.body()?.series
            if (res.isSuccessful && show != null) {
                seriesDetailCache.put(slugOrId, show)
                seriesDetailCache.put(show.slug, show)
                withContext(Dispatchers.IO) {
                    runCatching { localDb.upsertSeries(show) }
                }
                return@execute show
            }
            val cached = withContext(Dispatchers.IO) {
                runCatching { localDb.getSeriesBySlugOrId(slugOrId) }.getOrNull()
            }
            if (cached != null) return@execute cached
            error(res.body()?.error ?: extractError(res))
        }
    }

    suspend fun loadAccount(): Result<AccountResponse> = runCatching {
        deduplicator.execute("account") {
            val res = api.getAccount()
            val body = res.body()
            if (!res.isSuccessful || body == null) error(extractError(res))
            withContext(Dispatchers.IO) {
                runCatching { localDb.saveAccount(body) }
            }
            body
        }
    }

    suspend fun getViewingAccess(): Result<ViewingAccessStatusDto> = runCatching {
        val res = api.getViewingAccess()
        val body = res.body()
        if (!res.isSuccessful || body == null) error(extractError(res))
        body
    }

    suspend fun authorizeStream(
        movieId: String? = null,
        episodeId: String? = null,
        forceRefresh: Boolean = false
    ): Result<StreamResponse> =
        runCatching {
            val streamKey = "stream:${movieId.orEmpty()}:${episodeId.orEmpty()}"
            if (!forceRefresh) {
                streamAuthCache.get(streamKey)?.let { cached ->
                    return@runCatching cached
                }
            }

            deduplicator.execute(streamKey) {
                val res = api.authorizeStream(
                    StreamRequest(
                        movieId = movieId,
                        episodeId = episodeId,
                        forceRefresh = if (forceRefresh) true else null
                    )
                )
                val body = res.body()
                if (body != null) {
                    // Cache only verified unlimited stream tickets for 45s to avoid duplicate playback URL calls
                    val hasPlayableSource = !body.url.isNullOrBlank() || !body.embedUrl.isNullOrBlank()
                    val isUnlimited = body.ok && hasPlayableSource && body.previewRemaining == null
                    if (isUnlimited) {
                        streamAuthCache.put(streamKey, body)
                    }
                    return@execute body
                }
                val rawError = runCatching { res.errorBody()?.string() }.getOrNull()
                if (!rawError.isNullOrBlank()) {
                    val parsed = runCatching { gson.fromJson(rawError, StreamResponse::class.java) }.getOrNull()
                    val map = runCatching { gson.fromJson(rawError, Map::class.java) }.getOrNull()
                    val mapError = map?.get("error") as? String ?: map?.get("message") as? String
                    if (
                        parsed != null &&
                        (res.code() == 402 || res.code() == 403 || !parsed.reason.isNullOrBlank() || !parsed.message.isNullOrBlank())
                    ) {
                        val normalizedReason = parsed.reason?.takeIf { it.isNotBlank() }
                            ?: if (res.code() == 402) "preview-ended" else null
                        return@execute parsed.copy(
                            ok = false,
                            reason = normalizedReason,
                            message = parsed.message?.takeIf { it.isNotBlank() } ?: mapError
                        )
                    }
                    if (!mapError.isNullOrBlank()) error(mapError)
                }
                error("Stream request failed (HTTP ${res.code()})")
            }
        }

    suspend fun sendPreviewBeat(action: String): Result<PreviewBeatResponse> = runCatching {
        val res = api.previewBeat(PreviewBeatRequest(action = action))
        val body = res.body()
        if (!res.isSuccessful || body == null) error(extractError(res))
        body
    }

    suspend fun authorizeDownload(movieId: String? = null, episodeId: String? = null): Result<DownloadAuthResponse> =
        runCatching {
            val res = api.authorizeDownload(StreamRequest(movieId = movieId, episodeId = episodeId))
            val body = res.body()
            if (body != null) return@runCatching body
            val rawError = runCatching { res.errorBody()?.string() }.getOrNull()
            if (!rawError.isNullOrBlank()) {
                val parsed = runCatching { gson.fromJson(rawError, DownloadAuthResponse::class.java) }.getOrNull()
                if (parsed != null && (!parsed.reason.isNullOrBlank() || !parsed.error.isNullOrBlank() || !parsed.message.isNullOrBlank())) {
                    return@runCatching parsed
                }
                val map = runCatching { gson.fromJson(rawError, Map::class.java) }.getOrNull()
                val err = map?.get("error") as? String ?: map?.get("message") as? String
                if (!err.isNullOrBlank()) error(err)
            }
            error("Download request failed (HTTP ${res.code()})")
        }

    suspend fun toggleWatchlist(movieId: String): Result<AccountActionResponse> = runCatching {
        val res = api.accountAction(AccountActionRequest(action = "toggle-watchlist", movieId = movieId))
        val body = res.body()
        if (!res.isSuccessful || body == null) error(extractError(res))
        body
    }

    suspend fun setContentPreference(preference: String): Result<AccountActionResponse> = runCatching {
        val res = api.accountAction(
            AccountActionRequest(action = "set-content-preference", contentPreference = preference)
        )
        val body = res.body()
        if (!res.isSuccessful || body == null) error(extractError(res))
        body
    }

    suspend fun saveProgress(
        movieId: String? = null,
        episodeId: String? = null,
        progressSeconds: Int,
        durationSeconds: Int
    ) {
        runCatching {
            api.accountAction(
                AccountActionRequest(
                    action = "save-progress",
                    movieId = movieId,
                    episodeId = episodeId,
                    progressSeconds = progressSeconds,
                    durationSeconds = durationSeconds
                )
            )
        }
    }

    suspend fun updateProfile(fullName: String, phone: String): Result<Unit> = runCatching {
        val res = api.accountAction(
            AccountActionRequest(action = "update-profile", fullName = fullName, phone = phone)
        )
        if (!res.isSuccessful) error(extractError(res))
    }

    suspend fun redeemPromoCode(code: String): Result<AccountActionResponse> = runCatching {
        val res = api.accountAction(
            AccountActionRequest(action = "redeem-promo", code = code.trim().uppercase())
        )
        val body = res.body()
        if (res.isSuccessful && body != null && body.ok) {
            return@runCatching body
        }
        val rawError = runCatching { res.errorBody()?.string() }.getOrNull()
        if (!rawError.isNullOrBlank()) {
            val parsed = runCatching { gson.fromJson(rawError, AccountActionResponse::class.java) }.getOrNull()
            val msg = parsed?.error ?: parsed?.message
            if (!msg.isNullOrBlank()) error(msg)
        }
        error(body?.error ?: body?.message ?: extractError(res))
    }

    suspend fun dismissPromoPopup(): Result<Unit> = runCatching {
        val res = api.accountAction(AccountActionRequest(action = "dismiss-promo-popup"))
        if (!res.isSuccessful) error(extractError(res))
    }

    suspend fun initiatePayment(planCode: String, phone: String): Result<PaymentActionResponse> =
        runCatching {
            val res = api.paymentAction(
                PaymentActionRequest(action = "initiate", planCode = planCode, phone = phone)
            )
            val body = res.body()
            if (!res.isSuccessful || body == null || body.paymentId.isNullOrBlank()) {
                error(body?.error ?: extractError(res))
            }
            body
        }

    suspend fun pollPaymentStatus(paymentId: String): Result<PaymentActionResponse> = runCatching {
        val res = api.paymentAction(PaymentActionRequest(action = "status", paymentId = paymentId))
        val body = res.body()
        if (!res.isSuccessful || body == null) error(extractError(res))
        body
    }

    suspend fun cancelSubscription(): Result<Unit> = runCatching {
        val res = api.paymentAction(PaymentActionRequest(action = "cancel"))
        if (!res.isSuccessful) error(extractError(res))
    }

    suspend fun getReferralDashboard(): Result<ReferralDashboardResponse> = runCatching {
        val res = api.getReferralDashboard()
        val body = res.body()
        if (!res.isSuccessful || body == null) error(body?.error ?: extractError(res))
        body
    }

    suspend fun requestReferralWithdrawal(
        amountUgx: Int,
        paymentNetwork: String,
        phoneNumber: String
    ): Result<ReferralWithdrawResponse> = runCatching {
        val res = api.referralAction(
            ReferralActionRequest(
                action = "withdraw",
                amount = amountUgx,
                paymentNetwork = paymentNetwork,
                phoneNumber = phoneNumber.trim()
            )
        )
        val body = res.body()
        if (!res.isSuccessful || body == null || !body.ok) {
            error(body?.error ?: extractError(res))
        }
        body
    }

    suspend fun getMyDevices(): Result<DevicesListResponse> = runCatching {
        val res = api.getDevices()
        val body = res.body()
        if (!res.isSuccessful || body == null) error(body?.error ?: extractError(res))
        body
    }

    suspend fun removeOrRevokeDevice(
        deviceRecordId: String,
        action: String // "remove" | "revoke"
    ): Result<DevicesListResponse> = runCatching {
        val res = api.deviceAction(
            DeviceActionRequest(
                action = action,
                deviceRecordId = deviceRecordId
            )
        )
        val body = res.body()
        if (!res.isSuccessful || body == null) error(body?.error ?: extractError(res))
        body
    }

    suspend fun swapBlockedDeviceOnLogin(
        deviceSwapToken: String,
        deviceRecordId: String
    ): Result<DevicesListResponse> = runCatching {
        val res = api.deviceAction(
            DeviceActionRequest(
                action = "swap-device",
                deviceSwapToken = deviceSwapToken,
                deviceRecordId = deviceRecordId
            )
        )
        val body = res.body()
        if (!res.isSuccessful || body == null) error(body?.error ?: extractError(res))
        body
    }
}
