package com.moviestream.app.ui.viewmodel

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.moviestream.app.BuildConfig
import com.moviestream.app.data.downloads.DownloadDestination
import com.moviestream.app.data.downloads.DownloadRepository
import com.moviestream.app.data.local.CatalogueCategory
import com.moviestream.app.data.local.DownloadLocationMode
import com.moviestream.app.data.local.TokenStore
import com.moviestream.app.data.local.UserPreferencesStore
import com.moviestream.app.data.media.VideoSegmentCache
import com.moviestream.app.data.model.AccountResponse
import com.moviestream.app.data.model.AppUpdateResponse
import com.moviestream.app.data.model.CatalogResponse
import com.moviestream.app.data.model.DeviceLimitBlockedError
import com.moviestream.app.data.model.DevicesListResponse
import com.moviestream.app.data.model.EpisodeDto
import com.moviestream.app.data.model.LocalDownloadItem
import com.moviestream.app.data.model.MovieDto
import com.moviestream.app.data.model.ReferralDashboardResponse
import com.moviestream.app.data.model.SeriesDto
import com.moviestream.app.data.repository.DeviceLimitException
import com.moviestream.app.data.repository.MovieStreamRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient

data class PaymentFlowState(
    val activePlanCode: String? = null,
    val activePlanName: String? = null,
    val amountUgx: Int = 0,
    val paymentId: String? = null,
    val reference: String? = null,
    val status: String = "idle", // idle | submitting | pending | successful | failed
    val message: String? = null
)

private data class BootstrapHydration(
    val activeCatalogue: CatalogueCategory,
    val hasSession: Boolean,
    val cachedCatalog: CatalogResponse?,
    val cachedAccount: AccountResponse?
)

data class AppUiState(
    val isBooting: Boolean = true,
    val isAuthenticated: Boolean = false,
    val isLoadingCatalog: Boolean = false,
    val isRefreshing: Boolean = false,
    val catalogError: String? = null,
    val selectedCatalogue: CatalogueCategory = CatalogueCategory.TRANSLATED,
    val showCategorySwitcher: Boolean = false,
    val isCategorySignInPrompt: Boolean = false,
    val catalog: CatalogResponse = CatalogResponse(),
    val browseMovies: List<MovieDto> = emptyList(),
    val browseMoviesPage: Int = 1,
    val hasMoreMovies: Boolean = false,
    val isLoadingMoreMovies: Boolean = false,
    val selectedMovieGenre: String? = null,
    val selectedMovieCategory: String? = null,
    val selectedMovieVj: String? = null,
    val selectedMovieYear: Int? = null,
    val selectedMovieSort: String = "latest",
    val browseSeries: List<SeriesDto> = emptyList(),
    val browseSeriesPage: Int = 1,
    val hasMoreSeries: Boolean = false,
    val isLoadingMoreSeries: Boolean = false,
    val selectedSeriesGenre: String? = null,
    val selectedSeriesVj: String? = null,
    val selectedSeriesYear: Int? = null,
    val selectedSeriesSort: String = "latest",
    val isSearching: Boolean = false,
    val searchMovies: List<MovieDto> = emptyList(),
    val searchSeries: List<SeriesDto> = emptyList(),
    val account: AccountResponse = AccountResponse(),
    val isRedeemingPromo: Boolean = false,
    val promoWelcomeDismissedLocally: Boolean = false,
    val watchlistIds: Set<String> = emptySet(),
    val downloads: List<LocalDownloadItem> = emptyList(),
    val paymentFlow: PaymentFlowState = PaymentFlowState(),
    val snackbarMessage: String? = null,
    val wifiOnlyDownloads: Boolean = false,
    val autoPlayNextEpisode: Boolean = true,
    val videoQuality: String = "Auto (HD)",
    val downloadNotificationsEnabled: Boolean = true,
    val downloadLocationMode: DownloadLocationMode = DownloadLocationMode.DOWNLOADS_PUBLIC,
    val customDownloadFolderUri: String? = null,
    val customDownloadFolderLabel: String? = null,
    val activeDownloadLocationLabel: String = DownloadLocationMode.DOWNLOADS_PUBLIC.defaultPathLabel,
    val appUpdate: AppUpdateResponse? = null,
    val isCheckingUpdate: Boolean = false,
    val updateBannerDismissed: Boolean = false,
    val referralDashboard: ReferralDashboardResponse? = null,
    val isLoadingReferrals: Boolean = false,
    val referralsError: String? = null,
    val myDevices: DevicesListResponse? = null,
    val isLoadingDevices: Boolean = false,
    val devicesError: String? = null,
    val deviceLimitBlock: DeviceLimitBlockedError? = null,
    val isSwappingDevice: Boolean = false,
    val remoteRevocationNotice: String? = null
)

class AppViewModel(
    application: Application,
    repositoryLazy: Lazy<MovieStreamRepository>,
    downloadRepositoryLazy: Lazy<DownloadRepository>,
    tokenStoreLazy: Lazy<TokenStore>,
    preferencesStoreLazy: Lazy<UserPreferencesStore>,
    mediaOkHttpClientLazy: Lazy<OkHttpClient>,
    videoSegmentCacheLazy: Lazy<VideoSegmentCache>,
    private val deviceRevokedEvents: SharedFlow<String>
) : AndroidViewModel(application) {

    val repository: MovieStreamRepository by repositoryLazy
    val downloadRepository: DownloadRepository by downloadRepositoryLazy
    private val tokenStore: TokenStore by tokenStoreLazy
    private val preferencesStore: UserPreferencesStore by preferencesStoreLazy
    val mediaOkHttpClient: OkHttpClient by mediaOkHttpClientLazy
    val videoSegmentCache: VideoSegmentCache by videoSegmentCacheLazy

    private val _uiState = MutableStateFlow(AppUiState())
    val uiState: StateFlow<AppUiState> = _uiState.asStateFlow()

    private var paymentPollJob: Job? = null
    private var searchJob: Job? = null
    private var hasBootstrapped = false

    init {
        viewModelScope.launch {
            // Observe preferences off the initial frame creation path
            preferencesStore.preferencesFlow.collect { prefs ->
                _uiState.update {
                    it.copy(
                        wifiOnlyDownloads = prefs.wifiOnlyDownloads,
                        autoPlayNextEpisode = prefs.autoPlayNextEpisode,
                        videoQuality = prefs.preferredQuality,
                        downloadNotificationsEnabled = prefs.downloadNotificationsEnabled,
                        downloadLocationMode = prefs.downloadLocationMode,
                        customDownloadFolderUri = prefs.customDownloadFolderUri,
                        customDownloadFolderLabel = prefs.customDownloadFolderLabel,
                        activeDownloadLocationLabel = prefs.activeDownloadLocationLabel,
                        selectedCatalogue = prefs.selectedCatalogue
                    )
                }
            }
        }
        viewModelScope.launch {
            deviceRevokedEvents.collect { reasonMessage ->
                withContext(Dispatchers.IO) {
                    if (videoSegmentCacheLazy.isInitialized()) {
                        videoSegmentCache.clearAllSegments()
                    }
                }
                _uiState.update {
                    it.copy(
                        isAuthenticated = false,
                        account = AccountResponse(),
                        watchlistIds = emptySet(),
                        referralDashboard = null,
                        myDevices = null,
                        paymentFlow = PaymentFlowState(),
                        remoteRevocationNotice = reasonMessage,
                        snackbarMessage = reasonMessage
                    )
                }
            }
        }
    }

    /**
     * Fast, non-blocking startup sequence optimized for Android TV & mobile:
     * 1. Hydrates secure tokens + local SQLite catalog/account in parallel on Dispatchers.IO.
     * 2. Navigates to HOME immediately when a session exists (never blocks cold start on network).
     * 3. Fetches live catalog & account asynchronously, skipping unnecessary catalog network calls
     *    if the local cache is still fresh (< 2 min).
     * 4. Defers secondary startup tasks (downloads scan, app update check) until after the home
     *    screen has rendered so D-pad focus and poster decodes get full CPU/IO priority.
     */
    fun bootstrap(onComplete: (authenticated: Boolean) -> Unit) {
        if (hasBootstrapped) {
            onComplete(_uiState.value.isAuthenticated)
            return
        }
        hasBootstrapped = true
        viewModelScope.launch {
            _uiState.update { it.copy(isBooting = true) }

            // 1. Parallel off-main-thread local hydration (Preferences + Keystore + SQLite)
            val (activeCatalogue, hasSession, cachedCatalog, cachedAccount) = withContext(Dispatchers.IO) {
                val prefsSnapshot = preferencesStore.getSnapshot()
                val catalogue = prefsSnapshot.selectedCatalogue
                coroutineScope {
                    val tokenWarmup = async {
                        tokenStore.warmUp()
                        tokenStore.hasSession()
                    }
                    val catalogDeferred = async {
                        repository.loadCachedCatalog(catalogue = catalogue.apiValue)
                    }
                    val loggedInNow = tokenWarmup.await()
                    val accountDeferred = async {
                        if (loggedInNow) repository.loadCachedAccount() else null
                    }
                    BootstrapHydration(
                        activeCatalogue = catalogue,
                        hasSession = loggedInNow,
                        cachedCatalog = catalogDeferred.await(),
                        cachedAccount = accountDeferred.await()
                    )
                }
            }

            if (cachedCatalog != null || cachedAccount != null) {
                _uiState.update { state ->
                    val noMovieFilters = state.selectedMovieGenre == null &&
                        state.selectedMovieCategory == null &&
                        state.selectedMovieVj == null &&
                        state.selectedMovieYear == null &&
                        state.selectedMovieSort == "latest"
                    val noSeriesFilters = state.selectedSeriesGenre == null &&
                        state.selectedSeriesVj == null &&
                        state.selectedSeriesYear == null &&
                        state.selectedSeriesSort == "latest"
                    state.copy(
                        isAuthenticated = hasSession,
                        selectedCatalogue = activeCatalogue,
                        catalog = cachedCatalog ?: state.catalog,
                        browseMovies = if (cachedCatalog != null && noMovieFilters) cachedCatalog.movies else state.browseMovies,
                        browseSeries = if (cachedCatalog != null && noSeriesFilters) cachedCatalog.series else state.browseSeries,
                        hasMoreMovies = if (cachedCatalog != null && noMovieFilters) {
                            cachedCatalog.hasMoreMovies || cachedCatalog.totalMovies > cachedCatalog.movies.size
                        } else {
                            state.hasMoreMovies
                        },
                        hasMoreSeries = if (cachedCatalog != null && noSeriesFilters) {
                            cachedCatalog.hasMoreSeries || cachedCatalog.totalSeries > cachedCatalog.series.size
                        } else {
                            state.hasMoreSeries
                        },
                        account = cachedAccount ?: state.account,
                        watchlistIds = cachedAccount?.watchlist?.map { w -> w.movieId }?.toSet() ?: state.watchlistIds
                    )
                }
            }

            val hasCachedCatalog = cachedCatalog != null
            val isCatalogFresh = hasCachedCatalog && withContext(Dispatchers.IO) {
                repository.isCatalogCacheFresh(
                    maxAgeMs = 120_000L,
                    catalogue = activeCatalogue.apiValue
                )
            }

            // 2. Display Home (or Auth) immediately without blocking on live network calls!
            _uiState.update {
                it.copy(
                    isBooting = false,
                    isAuthenticated = hasSession,
                    selectedCatalogue = activeCatalogue,
                    isLoadingCatalog = !hasCachedCatalog
                )
            }
            onComplete(hasSession)

            // 3. Load essential live content asynchronously (skip redundant refresh if cache is fresh)
            if (!isCatalogFresh) {
                launch { refreshCatalog(silent = hasCachedCatalog) }
            }

            if (hasSession) {
                launch {
                    val accRes = repository.loadAccount()
                    if (accRes.isSuccess) {
                        val acc = accRes.getOrThrow()
                        val serverPref = CatalogueCategory.fromServerPreference(acc.profile.contentPreference)
                        val prefsSnap = withContext(Dispatchers.IO) { preferencesStore.getSnapshot() }
                        val syncedCatalogue = if (!prefsSnap.hasSeenCategoryPrompt && serverPref != null) {
                            withContext(Dispatchers.IO) { preferencesStore.setSelectedCatalogue(serverPref) }
                            serverPref
                        } else {
                            null
                        }
                        _uiState.update {
                            it.copy(
                                isAuthenticated = true,
                                account = acc,
                                selectedCatalogue = syncedCatalogue ?: it.selectedCatalogue,
                                watchlistIds = acc.watchlist.map { w -> w.movieId }.toSet()
                            )
                        }
                        if (syncedCatalogue != null && syncedCatalogue != activeCatalogue) {
                            refreshCatalog(forceRefresh = true)
                        }
                    } else if (!repository.isLoggedIn()) {
                        // Refresh token explicitly rejected (401/revoked): transition cleanly to Auth
                        _uiState.update {
                            it.copy(
                                isAuthenticated = false,
                                remoteRevocationNotice = "Session expired. Please sign in again."
                            )
                        }
                    }
                }
            }

            // 4. Defer secondary non-critical work so initial home layout & poster loading stay smooth
            launch {
                delay(1_200L)
                refreshDownloads()
            }
            launch {
                delay(2_500L)
                checkForAppUpdate(manual = false)
            }
        }
    }

    fun checkForAppUpdate(manual: Boolean = false) {
        viewModelScope.launch {
            if (manual) {
                _uiState.update { it.copy(isCheckingUpdate = true) }
            }
            repository.checkForAppUpdate(
                currentVersionCode = BuildConfig.VERSION_CODE,
                currentVersionName = BuildConfig.VERSION_NAME
            ).onSuccess { info ->
                val hasNewer = info.available &&
                    info.updateAvailable &&
                    info.versionCode > BuildConfig.VERSION_CODE &&
                    !info.downloadUrl.isNullOrBlank()
                _uiState.update {
                    it.copy(
                        appUpdate = info.copy(updateAvailable = hasNewer),
                        isCheckingUpdate = false,
                        updateBannerDismissed = if (manual) false else it.updateBannerDismissed
                    )
                }
                if (manual && !hasNewer) {
                    showMessage("Movie Stream v${BuildConfig.VERSION_NAME} is up to date.")
                }
            }.onFailure {
                _uiState.update { it.copy(isCheckingUpdate = false) }
                if (manual) {
                    showMessage("Could not check for updates right now. Please try again.")
                }
            }
        }
    }

    fun dismissUpdateBanner() {
        _uiState.update { it.copy(updateBannerDismissed = true) }
    }

    fun pullToRefreshHome() {
        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshing = true) }
            val catJob = launch { refreshCatalog(forceRefresh = true) }
            val accJob = launch {
                if (repository.isLoggedIn()) {
                    repository.loadAccount().onSuccess { acc ->
                        _uiState.update {
                            it.copy(
                                isAuthenticated = true,
                                account = acc,
                                watchlistIds = acc.watchlist.map { w -> w.movieId }.toSet()
                            )
                        }
                    }
                }
            }
            refreshDownloads()
            catJob.join()
            accJob.join()
            _uiState.update { it.copy(isRefreshing = false) }
        }
    }

    fun openCategorySwitcher() {
        _uiState.update {
            it.copy(
                showCategorySwitcher = true,
                isCategorySignInPrompt = false
            )
        }
    }

    fun dismissCategorySwitcher() {
        val wasSignInPrompt = _uiState.value.isCategorySignInPrompt
        _uiState.update {
            it.copy(
                showCategorySwitcher = false,
                isCategorySignInPrompt = false
            )
        }
        if (wasSignInPrompt) {
            viewModelScope.launch {
                preferencesStore.markCategoryPromptSeen()
            }
        }
    }

    fun selectCatalogueCategory(category: CatalogueCategory) {
        val changed = _uiState.value.selectedCatalogue != category
        _uiState.update {
            it.copy(
                selectedCatalogue = category,
                showCategorySwitcher = false,
                isCategorySignInPrompt = false,
                selectedMovieGenre = null,
                selectedMovieCategory = null,
                selectedMovieVj = null,
                selectedMovieYear = null,
                selectedMovieSort = "latest",
                selectedSeriesGenre = null,
                selectedSeriesVj = null,
                selectedSeriesYear = null,
                selectedSeriesSort = "latest",
                searchMovies = emptyList(),
                searchSeries = emptyList(),
                catalogError = null
            )
        }
        viewModelScope.launch {
            preferencesStore.setSelectedCatalogue(category)
            if (
                repository.isLoggedIn() &&
                (category == CatalogueCategory.TRANSLATED || category == CatalogueCategory.NON_TRANSLATED)
            ) {
                launch { repository.setContentPreference(category.apiValue) }
            }
            if (!changed) return@launch

            val cached = repository.loadCachedCatalog(catalogue = category.apiValue)
            if (cached != null) {
                _uiState.update { state ->
                    if (state.selectedCatalogue != category) return@update state
                    state.copy(
                        catalog = cached,
                        browseMovies = cached.movies,
                        browseMoviesPage = 1,
                        hasMoreMovies = cached.hasMoreMovies || cached.totalMovies > cached.movies.size,
                        browseSeries = cached.series,
                        browseSeriesPage = 1,
                        hasMoreSeries = cached.hasMoreSeries || cached.totalSeries > cached.series.size,
                        isLoadingCatalog = false
                    )
                }
            } else {
                _uiState.update { state ->
                    if (state.selectedCatalogue != category) return@update state
                    state.copy(
                        catalog = state.catalog.copy(
                            movies = emptyList(),
                            series = emptyList(),
                            genreSections = emptyList(),
                            totalMovies = 0,
                            totalSeries = 0,
                            hasMoreMovies = false,
                            hasMoreSeries = false
                        ),
                        browseMovies = emptyList(),
                        browseMoviesPage = 1,
                        hasMoreMovies = false,
                        browseSeries = emptyList(),
                        browseSeriesPage = 1,
                        hasMoreSeries = false,
                        isLoadingCatalog = true
                    )
                }
            }
            refreshCatalog(forceRefresh = true, silent = cached != null)
            showMessage("Switched to ${category.title}")
        }
    }

    fun refreshCatalog(
        query: String? = null,
        forceRefresh: Boolean = false,
        silent: Boolean = false
    ) {
        val activeCatalogue = _uiState.value.selectedCatalogue
        viewModelScope.launch {
            if (!silent) {
                _uiState.update { it.copy(isLoadingCatalog = true, catalogError = null) }
            }
            repository.loadCatalog(
                query = query,
                catalogue = activeCatalogue.apiValue,
                forceRefresh = forceRefresh
            )
                .onSuccess { data ->
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue) return@update state
                        val nextHasMoreMovies = data.hasMoreMovies || data.totalMovies > data.movies.size
                        val nextHasMoreSeries = data.hasMoreSeries || data.totalSeries > data.series.size
                        val noMovieFilters = state.selectedMovieGenre == null &&
                            state.selectedMovieCategory == null &&
                            state.selectedMovieVj == null &&
                            state.selectedMovieYear == null &&
                            state.selectedMovieSort == "latest"
                        val noSeriesFilters = state.selectedSeriesGenre == null &&
                            state.selectedSeriesVj == null &&
                            state.selectedSeriesYear == null &&
                            state.selectedSeriesSort == "latest"
                        val mergedCatalog = data.copy(
                            genres = data.genres.ifEmpty { state.catalog.genres },
                            categories = data.categories.ifEmpty { state.catalog.categories },
                            vjs = data.vjs.ifEmpty { state.catalog.vjs },
                            years = data.years.ifEmpty { state.catalog.years },
                            plans = data.plans.ifEmpty { state.catalog.plans }
                        )
                        state.copy(
                            isLoadingCatalog = false,
                            catalog = mergedCatalog,
                            browseMovies = if (noMovieFilters) mergedCatalog.movies else state.browseMovies,
                            browseMoviesPage = if (noMovieFilters) 1 else state.browseMoviesPage,
                            hasMoreMovies = if (noMovieFilters) nextHasMoreMovies else state.hasMoreMovies,
                            browseSeries = if (noSeriesFilters) mergedCatalog.series else state.browseSeries,
                            browseSeriesPage = if (noSeriesFilters) 1 else state.browseSeriesPage,
                            hasMoreSeries = if (noSeriesFilters) nextHasMoreSeries else state.hasMoreSeries
                        )
                    }
                }
                .onFailure { err ->
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue) return@update state
                        state.copy(
                            isLoadingCatalog = false,
                            catalogError = if (state.catalog.movies.isEmpty()) {
                                err.message ?: "Failed to load Movie Stream catalogue"
                            } else {
                                null
                            }
                        )
                    }
                }
        }
    }

    fun refreshPlans() {
        viewModelScope.launch {
            repository.loadPlans().onSuccess { freshPlans ->
                if (freshPlans.isNotEmpty()) {
                    _uiState.update { state ->
                        state.copy(catalog = state.catalog.copy(plans = freshPlans))
                    }
                }
            }
        }
    }

    private fun fetchFilteredMovies(
        genre: String?,
        category: String?,
        vj: String?,
        year: Int?,
        sort: String
    ) {
        val noFilters = genre == null && category == null && vj == null && year == null && sort == "latest"
        if (noFilters) {
            val homeCatalog = _uiState.value.catalog
            _uiState.update {
                it.copy(
                    selectedMovieGenre = null,
                    selectedMovieCategory = null,
                    selectedMovieVj = null,
                    selectedMovieYear = null,
                    selectedMovieSort = "latest",
                    browseMovies = homeCatalog.movies,
                    browseMoviesPage = 1,
                    hasMoreMovies = homeCatalog.hasMoreMovies || homeCatalog.totalMovies > homeCatalog.movies.size,
                    isLoadingMoreMovies = false
                )
            }
            return
        }

        val immediateLocal = if (genre != null && category == null && vj == null && year == null && sort == "latest") {
            val fromSection = _uiState.value.catalog.genreSections
                .firstOrNull { it.slug.equals(genre, ignoreCase = true) }
                ?.movies
                .orEmpty()
            fromSection.ifEmpty {
                _uiState.value.catalog.movies.filter { m ->
                    m.genres.any { it.slug.equals(genre, ignoreCase = true) }
                }
            }
        } else {
            emptyList()
        }

        _uiState.update {
            it.copy(
                selectedMovieGenre = genre,
                selectedMovieCategory = category,
                selectedMovieVj = vj,
                selectedMovieYear = year,
                selectedMovieSort = sort,
                browseMovies = immediateLocal,
                browseMoviesPage = 1,
                hasMoreMovies = true,
                isLoadingMoreMovies = true
            )
        }
        val activeCatalogue = _uiState.value.selectedCatalogue
        viewModelScope.launch {
            repository.loadMoviesPage(
                page = 1,
                limit = 24,
                genre = genre,
                category = category,
                vj = vj,
                year = year,
                sort = sort,
                catalogue = activeCatalogue.apiValue
            )
                .onSuccess { res ->
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue ||
                            state.selectedMovieGenre != genre ||
                            state.selectedMovieCategory != category ||
                            state.selectedMovieVj != vj ||
                            state.selectedMovieYear != year ||
                            state.selectedMovieSort != sort
                        ) {
                            return@update state
                        }
                        state.copy(
                            browseMovies = res.movies,
                            browseMoviesPage = 1,
                            hasMoreMovies = res.hasMoreMovies || res.totalMovies > res.movies.size,
                            isLoadingMoreMovies = false
                        )
                    }
                }
                .onFailure {
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue) return@update state
                        state.copy(isLoadingMoreMovies = false, hasMoreMovies = false)
                    }
                }
        }
    }

    fun selectMovieGenre(genreSlug: String?) {
        val s = _uiState.value
        if (s.selectedMovieGenre == genreSlug) return
        fetchFilteredMovies(genreSlug, s.selectedMovieCategory, s.selectedMovieVj, s.selectedMovieYear, s.selectedMovieSort)
    }

    fun selectMovieCategory(categorySlug: String?) {
        val s = _uiState.value
        if (s.selectedMovieCategory == categorySlug) return
        fetchFilteredMovies(s.selectedMovieGenre, categorySlug, s.selectedMovieVj, s.selectedMovieYear, s.selectedMovieSort)
    }

    fun selectMovieVj(vjName: String?) {
        val s = _uiState.value
        if (s.selectedMovieVj == vjName) return
        fetchFilteredMovies(s.selectedMovieGenre, s.selectedMovieCategory, vjName, s.selectedMovieYear, s.selectedMovieSort)
    }

    fun selectMovieYear(year: Int?) {
        val s = _uiState.value
        if (s.selectedMovieYear == year) return
        fetchFilteredMovies(s.selectedMovieGenre, s.selectedMovieCategory, s.selectedMovieVj, year, s.selectedMovieSort)
    }

    fun selectMovieSort(sort: String) {
        val s = _uiState.value
        if (s.selectedMovieSort == sort) return
        fetchFilteredMovies(s.selectedMovieGenre, s.selectedMovieCategory, s.selectedMovieVj, s.selectedMovieYear, sort)
    }

    fun clearMovieFilters() {
        fetchFilteredMovies(null, null, null, null, "latest")
    }

    fun loadMoreMovies() {
        val snapshot = _uiState.value
        if (snapshot.isLoadingMoreMovies || !snapshot.hasMoreMovies) return
        val activeCatalogue = snapshot.selectedCatalogue
        val nextPage = snapshot.browseMoviesPage + 1
        val genre = snapshot.selectedMovieGenre
        val category = snapshot.selectedMovieCategory
        val vj = snapshot.selectedMovieVj
        val year = snapshot.selectedMovieYear
        val sort = snapshot.selectedMovieSort

        _uiState.update { it.copy(isLoadingMoreMovies = true) }
        viewModelScope.launch {
            repository.loadMoviesPage(
                page = nextPage,
                limit = 24,
                genre = genre,
                category = category,
                vj = vj,
                year = year,
                sort = sort,
                catalogue = activeCatalogue.apiValue
            )
                .onSuccess { res ->
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue ||
                            state.selectedMovieGenre != genre ||
                            state.selectedMovieCategory != category ||
                            state.selectedMovieVj != vj ||
                            state.selectedMovieYear != year ||
                            state.selectedMovieSort != sort
                        ) {
                            return@update state
                        }
                        val merged = (state.browseMovies + res.movies).distinctBy { it.id }
                        state.copy(
                            browseMovies = merged,
                            browseMoviesPage = nextPage,
                            hasMoreMovies = res.hasMoreMovies && res.movies.isNotEmpty(),
                            isLoadingMoreMovies = false
                        )
                    }
                }
                .onFailure {
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue) return@update state
                        state.copy(isLoadingMoreMovies = false)
                    }
                }
        }
    }

    private fun fetchFilteredSeries(
        genre: String?,
        vj: String?,
        year: Int?,
        sort: String
    ) {
        val noFilters = genre == null && vj == null && year == null && sort == "latest"
        if (noFilters) {
            val homeCatalog = _uiState.value.catalog
            _uiState.update {
                it.copy(
                    selectedSeriesGenre = null,
                    selectedSeriesVj = null,
                    selectedSeriesYear = null,
                    selectedSeriesSort = "latest",
                    browseSeries = homeCatalog.series,
                    browseSeriesPage = 1,
                    hasMoreSeries = homeCatalog.hasMoreSeries || homeCatalog.totalSeries > homeCatalog.series.size,
                    isLoadingMoreSeries = false
                )
            }
            return
        }

        _uiState.update {
            it.copy(
                selectedSeriesGenre = genre,
                selectedSeriesVj = vj,
                selectedSeriesYear = year,
                selectedSeriesSort = sort,
                browseSeries = emptyList(),
                browseSeriesPage = 1,
                hasMoreSeries = true,
                isLoadingMoreSeries = true
            )
        }
        val activeCatalogue = _uiState.value.selectedCatalogue
        viewModelScope.launch {
            repository.loadSeriesPage(
                page = 1,
                limit = 24,
                genre = genre,
                vj = vj,
                year = year,
                sort = sort,
                catalogue = activeCatalogue.apiValue
            )
                .onSuccess { res ->
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue ||
                            state.selectedSeriesGenre != genre ||
                            state.selectedSeriesVj != vj ||
                            state.selectedSeriesYear != year ||
                            state.selectedSeriesSort != sort
                        ) {
                            return@update state
                        }
                        state.copy(
                            browseSeries = res.series,
                            browseSeriesPage = 1,
                            hasMoreSeries = res.hasMoreSeries || res.totalSeries > res.series.size,
                            isLoadingMoreSeries = false
                        )
                    }
                }
                .onFailure {
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue) return@update state
                        state.copy(isLoadingMoreSeries = false, hasMoreSeries = false)
                    }
                }
        }
    }

    fun selectSeriesGenre(genreSlug: String?) {
        val s = _uiState.value
        if (s.selectedSeriesGenre == genreSlug) return
        fetchFilteredSeries(genreSlug, s.selectedSeriesVj, s.selectedSeriesYear, s.selectedSeriesSort)
    }

    fun selectSeriesVj(vjName: String?) {
        val s = _uiState.value
        if (s.selectedSeriesVj == vjName) return
        fetchFilteredSeries(s.selectedSeriesGenre, vjName, s.selectedSeriesYear, s.selectedSeriesSort)
    }

    fun selectSeriesYear(year: Int?) {
        val s = _uiState.value
        if (s.selectedSeriesYear == year) return
        fetchFilteredSeries(s.selectedSeriesGenre, s.selectedSeriesVj, year, s.selectedSeriesSort)
    }

    fun selectSeriesSort(sort: String) {
        val s = _uiState.value
        if (s.selectedSeriesSort == sort) return
        fetchFilteredSeries(s.selectedSeriesGenre, s.selectedSeriesVj, s.selectedSeriesYear, sort)
    }

    fun clearSeriesFilters() {
        fetchFilteredSeries(null, null, null, "latest")
    }

    fun loadMoreSeries() {
        val snapshot = _uiState.value
        if (snapshot.isLoadingMoreSeries || !snapshot.hasMoreSeries) return
        val activeCatalogue = snapshot.selectedCatalogue
        val nextPage = snapshot.browseSeriesPage + 1
        val genre = snapshot.selectedSeriesGenre
        val vj = snapshot.selectedSeriesVj
        val year = snapshot.selectedSeriesYear
        val sort = snapshot.selectedSeriesSort

        _uiState.update { it.copy(isLoadingMoreSeries = true) }
        viewModelScope.launch {
            repository.loadSeriesPage(
                page = nextPage,
                limit = 24,
                genre = genre,
                vj = vj,
                year = year,
                sort = sort,
                catalogue = activeCatalogue.apiValue
            )
                .onSuccess { res ->
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue ||
                            state.selectedSeriesGenre != genre ||
                            state.selectedSeriesVj != vj ||
                            state.selectedSeriesYear != year ||
                            state.selectedSeriesSort != sort
                        ) {
                            return@update state
                        }
                        val merged = (state.browseSeries + res.series).distinctBy { it.id }
                        state.copy(
                            browseSeries = merged,
                            browseSeriesPage = nextPage,
                            hasMoreSeries = res.hasMoreSeries && res.series.isNotEmpty(),
                            isLoadingMoreSeries = false
                        )
                    }
                }
                .onFailure {
                    _uiState.update { state ->
                        if (state.selectedCatalogue != activeCatalogue) return@update state
                        state.copy(isLoadingMoreSeries = false)
                    }
                }
        }
    }

    fun searchCatalog(query: String) {
        searchJob?.cancel()
        val trimmed = query.trim()
        if (trimmed.isEmpty()) {
            _uiState.update {
                it.copy(isSearching = false, searchMovies = emptyList(), searchSeries = emptyList())
            }
            return
        }
        searchJob = viewModelScope.launch {
            _uiState.update { it.copy(isSearching = true) }
            delay(300)
            // Always search across ALL providers (SoftWatch Translated + YoCinema Originals + Nollywood)
            // so users can discover any movie or TV series on MovieStream regardless of active tab filter.
            repository.loadCatalog(query = trimmed, catalogue = CatalogueCategory.ALL.apiValue)
                .onSuccess { res ->
                    _uiState.update { state ->
                        state.copy(
                            isSearching = false,
                            searchMovies = res.movies,
                            searchSeries = res.series
                        )
                    }
                }
                .onFailure {
                    _uiState.update { state ->
                        state.copy(isSearching = false)
                    }
                }
        }
    }

    fun fetchMovieDetail(slug: String, onLoaded: (MovieDto?) -> Unit) {
        viewModelScope.launch {
            val movie = repository.loadMovieDetail(slug).getOrNull()
            if (movie != null) {
                _uiState.update { state ->
                    val exists = state.catalog.movies.any { it.id == movie.id }
                    if (exists) state
                    else state.copy(catalog = state.catalog.copy(movies = state.catalog.movies + movie))
                }
            }
            onLoaded(movie)
        }
    }

    fun fetchSeriesDetail(slug: String, onLoaded: (SeriesDto?) -> Unit) {
        viewModelScope.launch {
            val show = repository.loadSeriesDetail(slug).getOrNull()
            if (show != null) {
                _uiState.update { state ->
                    val exists = state.catalog.series.any { it.id == show.id }
                    if (exists) state
                    else state.copy(catalog = state.catalog.copy(series = state.catalog.series + show))
                }
            }
            onLoaded(show)
        }
    }

    fun refreshAccount() {
        if (!repository.isLoggedIn()) return
        viewModelScope.launch {
            repository.loadAccount().onSuccess { acc ->
                val userChanged = tokenStore.currentUserId != acc.profile.id
                tokenStore.currentUserId = acc.profile.id
                _uiState.update {
                    it.copy(
                        isAuthenticated = true,
                        account = acc,
                        watchlistIds = acc.watchlist.map { w -> w.movieId }.toSet(),
                        downloads = if (userChanged) emptyList() else it.downloads
                    )
                }
                if (userChanged) {
                    refreshDownloads()
                }
            }
        }
    }

    fun login(
        identifier: String,
        password: String,
        preferredCategory: CatalogueCategory? = null,
        onResult: (Result<Unit>) -> Unit
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(deviceLimitBlock = null, remoteRevocationNotice = null) }
            repository.login(identifier, password)
                .onSuccess {
                    applyPostAuthCategoryPreference(preferredCategory)
                    _uiState.update { it.copy(isAuthenticated = true, deviceLimitBlock = null) }
                    refreshAccount()
                    refreshCatalog(forceRefresh = true)
                    onResult(Result.success(Unit))
                }
                .onFailure { err ->
                    if (err is DeviceLimitException) {
                        _uiState.update { it.copy(deviceLimitBlock = err.blockInfo) }
                    }
                    onResult(Result.failure(err))
                }
        }
    }

    fun swapBlockedDeviceAndRetryLogin(
        deviceRecordId: String,
        identifier: String,
        password: String,
        preferredCategory: CatalogueCategory? = null,
        onResult: (Result<Unit>) -> Unit
    ) {
        val block = _uiState.value.deviceLimitBlock ?: return
        val swapToken = block.deviceSwapToken
        if (swapToken.isNullOrBlank()) {
            onResult(Result.failure(IllegalStateException("Device swap session expired. Please sign in again.")))
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isSwappingDevice = true) }
            repository.swapBlockedDeviceOnLogin(swapToken, deviceRecordId)
                .onSuccess {
                    // Retry login immediately now that a slot is free
                    repository.login(identifier, password)
                        .onSuccess {
                            applyPostAuthCategoryPreference(preferredCategory)
                            _uiState.update {
                                it.copy(
                                    isAuthenticated = true,
                                    deviceLimitBlock = null,
                                    isSwappingDevice = false,
                                    snackbarMessage = "Device removed and signed in successfully."
                                )
                            }
                            refreshAccount()
                            refreshCatalog(forceRefresh = true)
                            onResult(Result.success(Unit))
                        }
                        .onFailure { loginErr ->
                            _uiState.update {
                                it.copy(
                                    isSwappingDevice = false,
                                    deviceLimitBlock = if (loginErr is DeviceLimitException) loginErr.blockInfo else it.deviceLimitBlock
                                )
                            }
                            onResult(Result.failure(loginErr))
                        }
                }
                .onFailure { err ->
                    _uiState.update { it.copy(isSwappingDevice = false) }
                    onResult(Result.failure(err))
                }
        }
    }

    private suspend fun applyPostAuthCategoryPreference(preferredCategory: CatalogueCategory?) {
        if (preferredCategory != null) {
            preferencesStore.setSelectedCatalogue(preferredCategory)
            if (
                repository.isLoggedIn() &&
                (preferredCategory == CatalogueCategory.TRANSLATED || preferredCategory == CatalogueCategory.NON_TRANSLATED)
            ) {
                runCatching { repository.setContentPreference(preferredCategory.apiValue) }
            }
            _uiState.update {
                it.copy(
                    selectedCatalogue = preferredCategory,
                    showCategorySwitcher = false,
                    isCategorySignInPrompt = false
                )
            }
        } else {
            val prefs = preferencesStore.getSnapshot()
            if (!prefs.hasSeenCategoryPrompt) {
                _uiState.update {
                    it.copy(
                        selectedCatalogue = prefs.selectedCatalogue,
                        showCategorySwitcher = true,
                        isCategorySignInPrompt = true
                    )
                }
            }
        }
    }

    fun clearDeviceLimitBlock() {
        _uiState.update { it.copy(deviceLimitBlock = null) }
    }

    fun clearRemoteRevocationNotice() {
        _uiState.update { it.copy(remoteRevocationNotice = null) }
    }

    fun signUp(
        fullName: String,
        email: String,
        phone: String,
        password: String,
        referralCode: String? = null,
        preferredCategory: CatalogueCategory? = null,
        whatsappOptIn: Boolean = true,
        acceptedTerms: Boolean = true,
        onResult: (Result<Boolean>) -> Unit
    ) {
        viewModelScope.launch {
            repository.signUp(
                fullName = fullName,
                email = email,
                phone = phone,
                password = password,
                referralCode = referralCode,
                whatsappOptIn = whatsappOptIn,
                acceptedTerms = acceptedTerms
            )
                .onSuccess { res ->
                    if (!res.needsEmailConfirmation && res.accessToken.isNotBlank()) {
                        applyPostAuthCategoryPreference(preferredCategory)
                        _uiState.update { it.copy(isAuthenticated = true) }
                        refreshAccount()
                        refreshCatalog(forceRefresh = true)
                    } else if (preferredCategory != null) {
                        preferencesStore.setSelectedCatalogue(preferredCategory)
                    }
                    onResult(Result.success(res.needsEmailConfirmation))
                }
                .onFailure { err ->
                    onResult(Result.failure(err))
                }
        }
    }

    fun forgotPassword(identifier: String, onResult: (Result<String>) -> Unit) {
        viewModelScope.launch {
            onResult(repository.forgotPassword(identifier))
        }
    }

    fun changePassword(
        currentPassword: String,
        newPassword: String,
        onResult: (Result<String>) -> Unit
    ) {
        viewModelScope.launch {
            val res = repository.changePassword(currentPassword, newPassword)
            res.onSuccess { msg -> showMessage(msg) }
            onResult(res)
        }
    }

    fun logout(onDone: () -> Unit) {
        viewModelScope.launch {
            repository.logout()
            withContext(Dispatchers.IO) {
                videoSegmentCache.clearAllSegments()
            }
            _uiState.update {
                it.copy(
                    isAuthenticated = false,
                    account = AccountResponse(),
                    watchlistIds = emptySet(),
                    downloads = emptyList(),
                    referralDashboard = null,
                    myDevices = null,
                    paymentFlow = PaymentFlowState(),
                    promoWelcomeDismissedLocally = false
                )
            }
            onDone()
        }
    }

    fun redeemPromoCode(code: String, onResult: (Result<String>) -> Unit) {
        val trimmed = code.trim().uppercase()
        if (trimmed.isEmpty()) {
            onResult(Result.failure(IllegalArgumentException("Please enter a promo code.")))
            return
        }
        viewModelScope.launch {
            _uiState.update { it.copy(isRedeemingPromo = true) }
            repository.redeemPromoCode(trimmed)
                .onSuccess { res ->
                    val message = res.message ?: "Promo code $trimmed redeemed successfully!"
                    _uiState.update {
                        it.copy(
                            isRedeemingPromo = false,
                            promoWelcomeDismissedLocally = true,
                            snackbarMessage = message
                        )
                    }
                    refreshAccount()
                    onResult(Result.success(message))
                }
                .onFailure { err ->
                    _uiState.update { it.copy(isRedeemingPromo = false) }
                    onResult(Result.failure(err))
                }
        }
    }

    fun dismissPromoPopup() {
        _uiState.update {
            it.copy(
                promoWelcomeDismissedLocally = true,
                account = it.account.copy(
                    promo = it.account.promo.copy(
                        shouldShowWelcomePopup = false,
                        onboardingStatus = "skipped"
                    )
                )
            )
        }
        viewModelScope.launch {
            repository.dismissPromoPopup()
        }
    }

    fun loadReferralDashboard() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingReferrals = true, referralsError = null) }
            repository.getReferralDashboard()
                .onSuccess { data ->
                    _uiState.update {
                        it.copy(
                            referralDashboard = data,
                            isLoadingReferrals = false,
                            referralsError = null
                        )
                    }
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            isLoadingReferrals = false,
                            referralsError = err.message ?: "Failed to load Refer & Earn dashboard"
                        )
                    }
                }
        }
    }

    fun submitReferralWithdrawal(
        amountUgx: Int,
        paymentNetwork: String,
        phoneNumber: String,
        onResult: (Result<Unit>) -> Unit
    ) {
        viewModelScope.launch {
            repository.requestReferralWithdrawal(amountUgx, paymentNetwork, phoneNumber)
                .onSuccess {
                    showMessage("Withdrawal request submitted. We'll notify you once processed.")
                    loadReferralDashboard()
                    onResult(Result.success(Unit))
                }
                .onFailure { err ->
                    onResult(Result.failure(err))
                }
        }
    }

    fun loadMyDevices() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingDevices = true, devicesError = null) }
            repository.getMyDevices()
                .onSuccess { data ->
                    _uiState.update {
                        it.copy(
                            myDevices = data,
                            isLoadingDevices = false,
                            devicesError = null
                        )
                    }
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            isLoadingDevices = false,
                            devicesError = err.message ?: "Failed to load connected devices"
                        )
                    }
                }
        }
    }

    fun removeOrRevokeDevice(
        deviceRecordId: String,
        action: String,
        isCurrentDevice: Boolean,
        onCurrentDeviceLoggedOut: () -> Unit = {}
    ) {
        viewModelScope.launch {
            repository.removeOrRevokeDevice(deviceRecordId, action)
                .onSuccess { updated ->
                    if (isCurrentDevice) {
                        logout(onCurrentDeviceLoggedOut)
                        return@onSuccess
                    }
                    _uiState.update {
                        it.copy(
                            myDevices = updated,
                            snackbarMessage = if (action == "remove") {
                                "Device removed from your account."
                            } else {
                                "Device logged out remotely."
                            }
                        )
                    }
                }
                .onFailure { err ->
                    showMessage(err.message ?: "Could not update device")
                }
        }
    }

    fun toggleWatchlist(movie: MovieDto) {
        toggleWatchlist(movieId = movie.id, movieTitle = movie.title)
    }

    fun toggleWatchlist(movieId: String, movieTitle: String? = null) {
        val resolvedTitle = movieTitle ?: findMovieBySlug(movieId)?.title
        viewModelScope.launch {
            repository.toggleWatchlist(movieId)
                .onSuccess { res ->
                    val added = res.inWatchlist == true
                    _uiState.update { state ->
                        val nextSet = if (added) state.watchlistIds + movieId else state.watchlistIds - movieId
                        val label = if (!resolvedTitle.isNullOrBlank()) "\"$resolvedTitle\"" else "title"
                        state.copy(
                            watchlistIds = nextSet,
                            snackbarMessage = if (added) "Added $label to My List" else "Removed from My List"
                        )
                    }
                    refreshAccount()
                }
                .onFailure { err ->
                    showMessage(err.message ?: "Could not update My List")
                }
        }
    }

    /**
     * Persists playback progress on viewModelScope so exiting VideoPlayerScreen never cancels
     * the final watch-history sync request.
     */
    fun savePlaybackProgressAsync(
        contentId: String,
        isEpisode: Boolean,
        progressSeconds: Int,
        durationSeconds: Int
    ) {
        if (progressSeconds <= 0) return
        viewModelScope.launch(Dispatchers.IO) {
            repository.saveProgress(
                movieId = if (!isEpisode) contentId else null,
                episodeId = if (isEpisode) contentId else null,
                progressSeconds = progressSeconds,
                durationSeconds = durationSeconds
            )
        }
    }

    /**
     * Sends a preview playback heartbeat on viewModelScope so pausing/closing the player
     * reliably stops the server-side preview timer even after the composable disposes.
     */
    fun sendPreviewBeatAsync(action: String) {
        viewModelScope.launch(Dispatchers.IO) {
            repository.sendPreviewBeat(action = action)
        }
    }

    fun updateProfile(fullName: String, phone: String) {
        viewModelScope.launch {
            repository.updateProfile(fullName, phone)
                .onSuccess {
                    showMessage("Profile updated")
                    refreshAccount()
                }
                .onFailure { err ->
                    showMessage(err.message ?: "Failed to update profile")
                }
        }
    }

    fun startDownloadForMovie(movie: MovieDto, onRequireSubscription: () -> Unit) {
        viewModelScope.launch {
            val prefs = preferencesStore.getSnapshot()
            val destination = DownloadDestination(
                mode = prefs.downloadLocationMode,
                customFolderUri = prefs.customDownloadFolderUri,
                customFolderLabel = prefs.customDownloadFolderLabel
            )
            repository.authorizeDownload(movieId = movie.id)
                .onSuccess { res ->
                    if (res.ok && !res.url.isNullOrBlank()) {
                        val queued = withContext(Dispatchers.IO) {
                            downloadRepository.enqueueDownload(
                                contentId = movie.id,
                                isEpisode = false,
                                title = movie.title,
                                subtitle = "${movie.releaseYear} · ${movie.durationMinutes} min",
                                posterUrl = movie.posterUrl,
                                downloadUrl = res.url,
                                filename = res.filename ?: "${movie.slug}.mp4",
                                expectedSizeBytes = res.sizeBytes ?: 0L,
                                wifiOnly = prefs.wifiOnlyDownloads,
                                showCompletionNotification = prefs.downloadNotificationsEnabled,
                                destination = destination
                            )
                        }
                        refreshDownloads()
                        showMessage("Downloading \"${movie.title}\" to ${queued.safeLocationLabel}…")
                    } else if (res.reason == "promo-expired") {
                        showMessage(res.message ?: "Your promotional access has expired. Subscribe to download movies.")
                        onRequireSubscription()
                    } else if (res.reason == "premium-required") {
                        showMessage("Active premium subscription required for downloads")
                        onRequireSubscription()
                    } else {
                        showMessage(res.message ?: res.error ?: "Download is not available for this title")
                    }
                }
                .onFailure { err ->
                    showMessage(err.message ?: "Could not start download")
                }
        }
    }

    fun startDownloadForEpisode(
        series: SeriesDto,
        episode: EpisodeDto,
        onRequireSubscription: () -> Unit
    ) {
        viewModelScope.launch {
            val prefs = preferencesStore.getSnapshot()
            val destination = DownloadDestination(
                mode = prefs.downloadLocationMode,
                customFolderUri = prefs.customDownloadFolderUri,
                customFolderLabel = prefs.customDownloadFolderLabel
            )
            repository.authorizeDownload(episodeId = episode.id)
                .onSuccess { res ->
                    if (res.ok && !res.url.isNullOrBlank()) {
                        val queued = withContext(Dispatchers.IO) {
                            downloadRepository.enqueueDownload(
                                contentId = episode.id,
                                isEpisode = true,
                                title = "${series.title} · S${episode.seasonNumber}E${episode.episodeNumber}",
                                subtitle = episode.title,
                                posterUrl = episode.thumbnailUrl.ifBlank { series.posterUrl },
                                downloadUrl = res.url,
                                filename = res.filename ?: "${series.slug}-s${episode.seasonNumber}e${episode.episodeNumber}.mp4",
                                expectedSizeBytes = res.sizeBytes ?: 0L,
                                wifiOnly = prefs.wifiOnlyDownloads,
                                showCompletionNotification = prefs.downloadNotificationsEnabled,
                                destination = destination
                            )
                        }
                        refreshDownloads()
                        showMessage("Downloading S${episode.seasonNumber}E${episode.episodeNumber} to ${queued.safeLocationLabel}…")
                    } else if (res.reason == "promo-expired") {
                        showMessage(res.message ?: "Your promotional access has expired. Subscribe to download episodes.")
                        onRequireSubscription()
                    } else if (res.reason == "premium-required") {
                        showMessage("Active premium subscription required for downloads")
                        onRequireSubscription()
                    } else {
                        showMessage(res.message ?: res.error ?: "Download is not available for this episode")
                    }
                }
                .onFailure { err ->
                    showMessage(err.message ?: "Could not start download")
                }
        }
    }

    /**
     * Re-authorizes a fresh signed download ticket from the backend and restarts a failed/expired download.
     */
    fun retryDownload(item: LocalDownloadItem, onRequireSubscription: () -> Unit) {
        viewModelScope.launch {
            val prefs = preferencesStore.getSnapshot()
            val destination = DownloadDestination(
                mode = prefs.downloadLocationMode,
                customFolderUri = prefs.customDownloadFolderUri,
                customFolderLabel = prefs.customDownloadFolderLabel
            )
            repository.authorizeDownload(
                movieId = if (!item.isEpisode) item.contentId else null,
                episodeId = if (item.isEpisode) item.contentId else null
            ).onSuccess { res ->
                if (res.ok && !res.url.isNullOrBlank()) {
                    val queued = withContext(Dispatchers.IO) {
                        downloadRepository.enqueueDownload(
                            contentId = item.contentId,
                            isEpisode = item.isEpisode,
                            title = item.title,
                            subtitle = item.subtitle,
                            posterUrl = item.posterUrl,
                            downloadUrl = res.url,
                            filename = res.filename ?: item.filename,
                            expectedSizeBytes = res.sizeBytes ?: item.totalBytes,
                            wifiOnly = prefs.wifiOnlyDownloads,
                            showCompletionNotification = prefs.downloadNotificationsEnabled,
                            destination = destination
                        )
                    }
                    refreshDownloads()
                    showMessage("Retrying download for \"${item.title}\" to ${queued.safeLocationLabel}…")
                } else if (res.reason == "promo-expired") {
                    showMessage(res.message ?: "Your promotional access has expired. Subscribe to continue downloading.")
                    onRequireSubscription()
                } else if (res.reason == "premium-required") {
                    showMessage("Active premium subscription required for downloads")
                    onRequireSubscription()
                } else {
                    showMessage(res.message ?: res.error ?: "Download link is currently unavailable")
                }
            }.onFailure { err ->
                showMessage(err.message ?: "Could not refresh download link")
            }
        }
    }

    fun refreshDownloads() {
        viewModelScope.launch {
            val list = withContext(Dispatchers.IO) {
                downloadRepository.refreshDownloads()
            }
            _uiState.update { it.copy(downloads = list) }
        }
    }

    fun removeDownload(item: LocalDownloadItem) {
        viewModelScope.launch {
            val list = withContext(Dispatchers.IO) {
                downloadRepository.removeDownload(item)
            }
            _uiState.update {
                it.copy(downloads = list, snackbarMessage = "Removed \"${item.title}\"")
            }
        }
    }

    fun isDownloadedFileReady(item: LocalDownloadItem): Boolean {
        return item.status == "completed" && downloadRepository.verifyLocalFileForItem(item)
    }

    fun initiateSubscriptionPayment(planCode: String, planName: String, amountUgx: Int, phone: String) {
        paymentPollJob?.cancel()
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    paymentFlow = PaymentFlowState(
                        activePlanCode = planCode,
                        activePlanName = planName,
                        amountUgx = amountUgx,
                        status = "submitting",
                        message = "Sending Mobile Money prompt to $phone…"
                    )
                )
            }
            repository.initiatePayment(planCode, phone)
                .onSuccess { res ->
                    val pid = res.paymentId ?: ""
                    _uiState.update {
                        it.copy(
                            paymentFlow = it.paymentFlow.copy(
                                paymentId = pid,
                                reference = res.reference,
                                status = "pending",
                                message = "Approve the Mobile Money PIN prompt on your phone to activate $planName."
                            )
                        )
                    }
                    startPaymentPolling(pid)
                }
                .onFailure { err ->
                    _uiState.update {
                        it.copy(
                            paymentFlow = it.paymentFlow.copy(
                                status = "failed",
                                message = err.message ?: "Payment request failed. Please check your number and try again."
                            )
                        )
                    }
                }
        }
    }

    private fun startPaymentPolling(paymentId: String) {
        paymentPollJob?.cancel()
        paymentPollJob = viewModelScope.launch {
            repeat(40) {
                delay(3000)
                val res = repository.pollPaymentStatus(paymentId).getOrNull() ?: return@repeat
                when (res.status?.lowercase()) {
                    "successful", "completed" -> {
                        // Refresh verified subscription status from Supabase before marking done
                        repository.loadAccount().onSuccess { acc ->
                            _uiState.update {
                                it.copy(
                                    isAuthenticated = true,
                                    account = acc,
                                    watchlistIds = acc.watchlist.map { w -> w.movieId }.toSet()
                                )
                            }
                        }
                        _uiState.update {
                            it.copy(
                                paymentFlow = it.paymentFlow.copy(
                                    status = "successful",
                                    message = "Payment verified! Your unlimited Movie Stream subscription is now active."
                                )
                            )
                        }
                        return@launch
                    }
                    "failed", "cancelled", "expired" -> {
                        _uiState.update {
                            it.copy(
                                paymentFlow = it.paymentFlow.copy(
                                    status = "failed",
                                    message = res.reason ?: "Payment was declined or expired. No subscription was activated."
                                )
                            )
                        }
                        return@launch
                    }
                }
            }
            _uiState.update {
                it.copy(
                    paymentFlow = it.paymentFlow.copy(
                        status = "pending",
                        message = "Still waiting for MarzPay confirmation. Once you approve the prompt, tap Check Status."
                    )
                )
            }
        }
    }

    fun checkActivePaymentStatusNow() {
        val pid = _uiState.value.paymentFlow.paymentId ?: return
        startPaymentPolling(pid)
    }

    fun resetPaymentFlow() {
        paymentPollJob?.cancel()
        _uiState.update { it.copy(paymentFlow = PaymentFlowState()) }
    }

    fun cancelSubscription() {
        viewModelScope.launch {
            repository.cancelSubscription()
                .onSuccess {
                    showMessage("Subscription cancelled. Unlimited access stays active until your expiry date.")
                    refreshAccount()
                }
                .onFailure { err ->
                    showMessage(err.message ?: "Could not cancel subscription")
                }
        }
    }

    fun setWifiOnlyDownloads(enabled: Boolean) {
        viewModelScope.launch { preferencesStore.setWifiOnlyDownloads(enabled) }
    }

    fun setAutoPlayNextEpisode(enabled: Boolean) {
        viewModelScope.launch { preferencesStore.setAutoPlayNextEpisode(enabled) }
    }

    fun setVideoQuality(quality: String) {
        viewModelScope.launch { preferencesStore.setPreferredQuality(quality) }
    }

    fun setDownloadNotificationsEnabled(enabled: Boolean) {
        viewModelScope.launch { preferencesStore.setDownloadNotificationsEnabled(enabled) }
    }

    fun setDownloadLocationMode(mode: DownloadLocationMode) {
        viewModelScope.launch {
            preferencesStore.setDownloadLocationMode(mode)
            showMessage("Downloads will now save to ${mode.defaultPathLabel}")
        }
    }

    fun setCustomDownloadFolder(treeUri: String, displayLabel: String) {
        viewModelScope.launch {
            preferencesStore.setCustomDownloadFolder(treeUri, displayLabel)
            showMessage("Downloads will now save to $displayLabel")
        }
    }

    fun showMessage(msg: String) {
        _uiState.update { it.copy(snackbarMessage = msg) }
    }

    fun clearMessage() {
        _uiState.update { it.copy(snackbarMessage = null) }
    }

    fun findMovieBySlug(slug: String): MovieDto? =
        _uiState.value.catalog.movies.firstOrNull { it.slug == slug || it.id == slug }
            ?: _uiState.value.catalog.genreSections
                .asSequence()
                .flatMap { it.movies.asSequence() }
                .firstOrNull { it.slug == slug || it.id == slug }
            ?: _uiState.value.browseMovies.firstOrNull { it.slug == slug || it.id == slug }
            ?: _uiState.value.searchMovies.firstOrNull { it.slug == slug || it.id == slug }

    fun findSeriesBySlug(slug: String): SeriesDto? =
        _uiState.value.catalog.series.firstOrNull { it.slug == slug || it.id == slug }
            ?: _uiState.value.browseSeries.firstOrNull { it.slug == slug || it.id == slug }
            ?: _uiState.value.searchSeries.firstOrNull { it.slug == slug || it.id == slug }
}
