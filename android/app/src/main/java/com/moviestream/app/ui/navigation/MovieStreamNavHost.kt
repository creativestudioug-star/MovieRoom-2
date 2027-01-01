package com.moviestream.app.ui.navigation

import android.net.Uri
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.moviestream.app.data.local.CatalogueCategory
import com.moviestream.app.ui.components.BottomTab
import com.moviestream.app.ui.components.CategorySwitcherDialog
import com.moviestream.app.ui.components.MovieStreamBottomBar
import com.moviestream.app.ui.components.WelcomePromoDialog
import com.moviestream.app.ui.screens.AuthScreen
import com.moviestream.app.ui.screens.DownloadsScreen
import com.moviestream.app.ui.screens.HomeScreen
import com.moviestream.app.ui.screens.MovieDetailScreen
import com.moviestream.app.ui.screens.MoviesBrowseScreen
import com.moviestream.app.ui.screens.MyDevicesScreen
import com.moviestream.app.ui.screens.ProfileScreen
import com.moviestream.app.ui.screens.ReferAndEarnScreen
import com.moviestream.app.ui.screens.SearchScreen
import com.moviestream.app.ui.screens.SeriesBrowseScreen
import com.moviestream.app.ui.screens.SeriesDetailScreen
import com.moviestream.app.ui.screens.SplashScreen
import com.moviestream.app.ui.screens.SubscriptionScreen
import com.moviestream.app.ui.screens.VideoPlayerScreen
import com.moviestream.app.ui.theme.MsBgPrimary
import com.moviestream.app.ui.tv.LocalIsTvMode
import com.moviestream.app.ui.tv.TvHomeScreen
import com.moviestream.app.ui.tv.TvMovieDetailScreen
import com.moviestream.app.ui.tv.TvMoviesBrowseScreen
import com.moviestream.app.ui.tv.TvMyListScreen
import com.moviestream.app.ui.tv.TvNavDestination
import com.moviestream.app.ui.tv.TvNavigationRail
import com.moviestream.app.ui.tv.TvSearchScreen
import com.moviestream.app.ui.tv.TvSeriesBrowseScreen
import com.moviestream.app.ui.tv.TvSeriesDetailScreen
import com.moviestream.app.ui.viewmodel.AppViewModel
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

object Routes {
    const val SPLASH = "splash"
    const val AUTH = "auth"
    const val HOME = "home"
    const val MOVIES = "movies"
    const val SERIES = "series"
    const val MY_LIST = "my_list"
    const val DOWNLOADS = "downloads"
    const val PROFILE = "profile"
    const val SEARCH = "search"
    const val PLANS = "plans"
    const val REFER_AND_EARN = "refer_and_earn"
    const val MY_DEVICES = "my_devices"
    const val MOVIE_DETAIL = "movie/{slug}"
    const val SERIES_DETAIL = "series/{slug}"
    const val PLAYER = "player/{contentId}/{isEpisode}/{title}/{startSec}/{nextEpId}/{nextEpTitle}"

    fun movieDetail(slug: String) = "movie/${Uri.encode(slug)}"
    fun seriesDetail(slug: String) = "series/${Uri.encode(slug)}"
    fun player(
        contentId: String,
        isEpisode: Boolean,
        title: String,
        startSec: Int = 0,
        nextEpId: String = "_",
        nextEpTitle: String = "_"
    ): String {
        val safeTitle = title.ifBlank { "_" }
        val safeNextId = nextEpId.ifBlank { "_" }
        val safeNextTitle = nextEpTitle.ifBlank { "_" }
        return "player/${Uri.encode(contentId)}/$isEpisode/${Uri.encode(safeTitle)}/$startSec/${Uri.encode(safeNextId)}/${Uri.encode(safeNextTitle)}"
    }
}

@Composable
fun MovieStreamNavHost(viewModel: AppViewModel) {
    val navController = rememberNavController()
    val backStack by navController.currentBackStackEntryAsState()
    val currentRoute = backStack?.destination?.route
    val snackbarHostState = remember { SnackbarHostState() }
    val isTvMode = LocalIsTvMode.current

    // Narrow distinct Flow selectors so MovieStreamNavHost and TvNavigationRail never recompose
    // when unrelated catalog, search, download, or payment fields mutate.
    val snackbarMessage by remember(viewModel) {
        viewModel.uiState.map { it.snackbarMessage }.distinctUntilChanged()
    }.collectAsState(initial = null)
    val remoteRevocationNotice by remember(viewModel) {
        viewModel.uiState.map { it.remoteRevocationNotice }.distinctUntilChanged()
    }.collectAsState(initial = null)
    val isPremium by remember(viewModel) {
        viewModel.uiState.map { it.account.subscription.hasUnlimitedAccess }.distinctUntilChanged()
    }.collectAsState(initial = false)
    val shouldShowWelcomePromo by remember(viewModel) {
        viewModel.uiState.map {
            it.isAuthenticated &&
                it.account.promo.shouldShowWelcomePopup &&
                !it.promoWelcomeDismissedLocally
        }.distinctUntilChanged()
    }.collectAsState(initial = false)
    val isRedeemingPromo by remember(viewModel) {
        viewModel.uiState.map { it.isRedeemingPromo }.distinctUntilChanged()
    }.collectAsState(initial = false)
    val selectedCatalogue by remember(viewModel) {
        viewModel.uiState.map { it.selectedCatalogue }.distinctUntilChanged()
    }.collectAsState(initial = CatalogueCategory.TRANSLATED)
    val showCategorySwitcher by remember(viewModel) {
        viewModel.uiState.map { it.showCategorySwitcher }.distinctUntilChanged()
    }.collectAsState(initial = false)
    val isCategorySignInPrompt by remember(viewModel) {
        viewModel.uiState.map { it.isCategorySignInPrompt }.distinctUntilChanged()
    }.collectAsState(initial = false)
    val availableGenres by remember(viewModel) {
        viewModel.uiState.map { it.catalog.genres }.distinctUntilChanged()
    }.collectAsState(initial = emptyList())
    val selectedMovieGenre by remember(viewModel) {
        viewModel.uiState.map { it.selectedMovieGenre }.distinctUntilChanged()
    }.collectAsState(initial = null)

    LaunchedEffect(snackbarMessage) {
        val msg = snackbarMessage ?: return@LaunchedEffect
        snackbarHostState.showSnackbar(msg)
        viewModel.clearMessage()
    }

    LaunchedEffect(remoteRevocationNotice, currentRoute) {
        if (remoteRevocationNotice != null && currentRoute != Routes.AUTH && currentRoute != Routes.SPLASH) {
            navController.navigate(Routes.AUTH) {
                popUpTo(0) { inclusive = true }
            }
            viewModel.clearRemoteRevocationNotice()
        }
    }

    val bottomRoutes = remember { BottomTab.entries.map { it.route }.toSet() }
    val tvRailRoutes = remember { TvNavDestination.entries.map { it.route }.toSet() }
    val showMobileBottomBar = !isTvMode && currentRoute in bottomRoutes
    val showTvRail = isTvMode && currentRoute in tvRailRoutes

    Scaffold(
        containerColor = MsBgPrimary,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        bottomBar = {
            if (showMobileBottomBar) {
                MovieStreamBottomBar(
                    currentRoute = currentRoute,
                    onSelect = { tab ->
                        navController.navigate(tab.route) {
                            popUpTo(navController.graph.findStartDestination().id) { saveState = true }
                            launchSingleTop = true
                            restoreState = true
                        }
                    }
                )
            }
        }
    ) { innerPadding ->
        val isPlayerRoute = currentRoute == Routes.PLAYER
        val rootModifier = if (isPlayerRoute) {
            Modifier.fillMaxSize()
        } else {
            Modifier
                .fillMaxSize()
                .padding(innerPadding)
        }

        Row(modifier = rootModifier) {
            if (showTvRail) {
                TvNavigationRail(
                    currentRoute = currentRoute,
                    isPremium = isPremium,
                    selectedCatalogue = selectedCatalogue,
                    onSwitchCategory = { viewModel.openCategorySwitcher() },
                    onSelect = { dest ->
                        if (dest.route != currentRoute) {
                            navController.navigate(dest.route) {
                                popUpTo(navController.graph.findStartDestination().id) { saveState = true }
                                launchSingleTop = true
                                restoreState = true
                            }
                        }
                    }
                )
            }

            Box(modifier = Modifier.weight(1f).fillMaxSize()) {
                NavHost(
                    navController = navController,
                    startDestination = Routes.SPLASH
                ) {
                    composable(Routes.SPLASH) {
                        SplashScreen(
                            onBootstrap = {
                                viewModel.bootstrap { authenticated ->
                                    navController.navigate(if (authenticated) Routes.HOME else Routes.AUTH) {
                                        popUpTo(Routes.SPLASH) { inclusive = true }
                                    }
                                }
                            }
                        )
                    }

                    composable(Routes.AUTH) {
                        AuthScreen(
                            viewModel = viewModel,
                            onAuthSuccess = {
                                navController.navigate(Routes.HOME) {
                                    popUpTo(Routes.AUTH) { inclusive = true }
                                }
                            }
                        )
                    }

                    composable(Routes.HOME) {
                        if (isTvMode) {
                            TvHomeScreen(
                                viewModel = viewModel,
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                                onSeriesClick = { s -> navController.navigate(Routes.seriesDetail(s.slug.ifBlank { s.id })) },
                                onWatchMovie = { m ->
                                    navController.navigate(Routes.player(m.id, false, m.title))
                                },
                                onResumeHistory = { h ->
                                    val isEp = !h.episodeId.isNullOrBlank()
                                    val cid = if (isEp) h.episodeId!! else (h.movieId ?: return@TvHomeScreen)
                                    navController.navigate(
                                        Routes.player(cid, isEp, h.title, h.progressSeconds)
                                    )
                                },
                                onSeeGenre = { genreSlug ->
                                    viewModel.clearMovieFilters()
                                    viewModel.selectMovieGenre(genreSlug)
                                    navController.navigate(Routes.MOVIES)
                                },
                                onSeeAllMovies = {
                                    viewModel.clearMovieFilters()
                                    navController.navigate(Routes.MOVIES)
                                },
                                onSeeAllSeries = {
                                    viewModel.clearSeriesFilters()
                                    navController.navigate(Routes.SERIES)
                                }
                            )
                        } else {
                            HomeScreen(
                                viewModel = viewModel,
                                onSearchClick = { navController.navigate(Routes.SEARCH) },
                                onProfileClick = { navController.navigate(Routes.PROFILE) },
                                onOpenPlans = { navController.navigate(Routes.PLANS) },
                                onOpenDownloads = { navController.navigate(Routes.DOWNLOADS) },
                                onSeeAllMovies = {
                                    viewModel.clearMovieFilters()
                                    navController.navigate(Routes.MOVIES)
                                },
                                onSeeAllSeries = {
                                    viewModel.clearSeriesFilters()
                                    navController.navigate(Routes.SERIES)
                                },
                                onSeeCategory = { genreSlug ->
                                    viewModel.clearMovieFilters()
                                    viewModel.selectMovieGenre(genreSlug)
                                    navController.navigate(Routes.MOVIES)
                                },
                                onSeeVj = { vjName ->
                                    viewModel.clearMovieFilters()
                                    viewModel.selectMovieVj(vjName)
                                    navController.navigate(Routes.MOVIES)
                                },
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                                onSeriesClick = { s -> navController.navigate(Routes.seriesDetail(s.slug.ifBlank { s.id })) },
                                onWatchMovie = { m ->
                                    navController.navigate(Routes.player(m.id, false, m.title))
                                },
                                onResumeHistory = { h ->
                                    val isEp = !h.episodeId.isNullOrBlank()
                                    val cid = if (isEp) h.episodeId!! else (h.movieId ?: return@HomeScreen)
                                    navController.navigate(
                                        Routes.player(cid, isEp, h.title, h.progressSeconds)
                                    )
                                },
                                onOpenCategorySwitcher = { viewModel.openCategorySwitcher() }
                            )
                        }
                    }

                    composable(Routes.MOVIES) {
                        if (isTvMode) {
                            TvMoviesBrowseScreen(
                                viewModel = viewModel,
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) }
                            )
                        } else {
                            MoviesBrowseScreen(
                                viewModel = viewModel,
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                                onSearchClick = { navController.navigate(Routes.SEARCH) }
                            )
                        }
                    }

                    composable(Routes.SERIES) {
                        if (isTvMode) {
                            TvSeriesBrowseScreen(
                                viewModel = viewModel,
                                onSeriesClick = { s -> navController.navigate(Routes.seriesDetail(s.slug.ifBlank { s.id })) }
                            )
                        } else {
                            SeriesBrowseScreen(
                                viewModel = viewModel,
                                onSeriesClick = { s -> navController.navigate(Routes.seriesDetail(s.slug.ifBlank { s.id })) },
                                onSearchClick = { navController.navigate(Routes.SEARCH) }
                            )
                        }
                    }

                    composable(Routes.MY_LIST) {
                        TvMyListScreen(
                            viewModel = viewModel,
                            onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                            onBrowseMovies = { navController.navigate(Routes.MOVIES) }
                        )
                    }

                    composable(Routes.DOWNLOADS) {
                        DownloadsScreen(
                            viewModel = viewModel,
                            onPlayDownload = { item ->
                                navController.navigate(
                                    Routes.player(item.contentId, item.isEpisode, item.title)
                                )
                            },
                            onBrowseMovies = { navController.navigate(Routes.MOVIES) },
                            onOpenPlans = { navController.navigate(Routes.PLANS) }
                        )
                    }

                    composable(Routes.PROFILE) {
                        ProfileScreen(
                            viewModel = viewModel,
                            onOpenDownloads = { navController.navigate(Routes.DOWNLOADS) },
                            onOpenPlans = { navController.navigate(Routes.PLANS) },
                            onOpenReferAndEarn = { navController.navigate(Routes.REFER_AND_EARN) },
                            onOpenMyDevices = { navController.navigate(Routes.MY_DEVICES) },
                            onResumeHistory = { h ->
                                val isEp = !h.episodeId.isNullOrBlank()
                                val cid = if (isEp) h.episodeId!! else (h.movieId ?: return@ProfileScreen)
                                navController.navigate(Routes.player(cid, isEp, h.title, h.progressSeconds))
                            },
                            onOpenMovie = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                            onLoggedOut = {
                                navController.navigate(Routes.AUTH) {
                                    popUpTo(0) { inclusive = true }
                                }
                            }
                        )
                    }

                    composable(Routes.REFER_AND_EARN) {
                        ReferAndEarnScreen(
                            viewModel = viewModel,
                            onBack = { navController.popBackStack() }
                        )
                    }

                    composable(Routes.MY_DEVICES) {
                        MyDevicesScreen(
                            viewModel = viewModel,
                            onBack = { navController.popBackStack() },
                            onLoggedOut = {
                                navController.navigate(Routes.AUTH) {
                                    popUpTo(0) { inclusive = true }
                                }
                            }
                        )
                    }

                    composable(Routes.SEARCH) {
                        if (isTvMode) {
                            TvSearchScreen(
                                viewModel = viewModel,
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                                onSeriesClick = { s -> navController.navigate(Routes.seriesDetail(s.slug.ifBlank { s.id })) }
                            )
                        } else {
                            SearchScreen(
                                viewModel = viewModel,
                                onBack = { navController.popBackStack() },
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                                onSeriesClick = { s -> navController.navigate(Routes.seriesDetail(s.slug.ifBlank { s.id })) }
                            )
                        }
                    }

                    composable(Routes.PLANS) {
                        SubscriptionScreen(
                            viewModel = viewModel,
                            onBack = { navController.popBackStack() }
                        )
                    }

                    composable(
                        route = Routes.MOVIE_DETAIL,
                        arguments = listOf(navArgument("slug") { type = NavType.StringType })
                    ) { entry ->
                        val slug = Uri.decode(entry.arguments?.getString("slug").orEmpty())
                        if (isTvMode) {
                            TvMovieDetailScreen(
                                slug = slug,
                                viewModel = viewModel,
                                onBack = { navController.popBackStack() },
                                onPlayMovie = { m -> navController.navigate(Routes.player(m.id, false, m.title)) },
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                                onOpenPlans = { navController.navigate(Routes.PLANS) }
                            )
                        } else {
                            MovieDetailScreen(
                                slug = slug,
                                viewModel = viewModel,
                                onBack = { navController.popBackStack() },
                                onPlayMovie = { m -> navController.navigate(Routes.player(m.id, false, m.title)) },
                                onMovieClick = { m -> navController.navigate(Routes.movieDetail(m.slug.ifBlank { m.id })) },
                                onOpenPlans = { navController.navigate(Routes.PLANS) }
                            )
                        }
                    }

                    composable(
                        route = Routes.SERIES_DETAIL,
                        arguments = listOf(navArgument("slug") { type = NavType.StringType })
                    ) { entry ->
                        val slug = Uri.decode(entry.arguments?.getString("slug").orEmpty())
                        val onPlayEp: (com.moviestream.app.data.model.SeriesDto, com.moviestream.app.data.model.EpisodeDto) -> Unit =
                            { series, ep ->
                                val sorted = series.episodes.sortedWith(
                                    compareBy({ it.seasonNumber }, { it.episodeNumber })
                                )
                                val idx = sorted.indexOfFirst { it.id == ep.id }
                                val next = if (idx >= 0 && idx + 1 < sorted.size) sorted[idx + 1] else null
                                navController.navigate(
                                    Routes.player(
                                        contentId = ep.id,
                                        isEpisode = true,
                                        title = "${series.title} · S${ep.seasonNumber}E${ep.episodeNumber}",
                                        nextEpId = next?.id ?: "_",
                                        nextEpTitle = next?.let { "${series.title} · S${it.seasonNumber}E${it.episodeNumber}" } ?: "_"
                                    )
                                )
                            }
                        if (isTvMode) {
                            TvSeriesDetailScreen(
                                slug = slug,
                                viewModel = viewModel,
                                onBack = { navController.popBackStack() },
                                onPlayEpisode = onPlayEp,
                                onOpenPlans = { navController.navigate(Routes.PLANS) }
                            )
                        } else {
                            SeriesDetailScreen(
                                slug = slug,
                                viewModel = viewModel,
                                onBack = { navController.popBackStack() },
                                onPlayEpisode = onPlayEp,
                                onOpenPlans = { navController.navigate(Routes.PLANS) }
                            )
                        }
                    }

                    composable(
                        route = Routes.PLAYER,
                        arguments = listOf(
                            navArgument("contentId") { type = NavType.StringType },
                            navArgument("isEpisode") { type = NavType.BoolType },
                            navArgument("title") { type = NavType.StringType },
                            navArgument("startSec") { type = NavType.IntType },
                            navArgument("nextEpId") { type = NavType.StringType },
                            navArgument("nextEpTitle") { type = NavType.StringType }
                        )
                    ) { entry ->
                        val contentId = entry.arguments?.getString("contentId").orEmpty()
                        val isEpisode = entry.arguments?.getBoolean("isEpisode") ?: false
                        val rawTitle = entry.arguments?.getString("title").orEmpty()
                        val title = if (rawTitle == "_") "" else rawTitle
                        val startSec = entry.arguments?.getInt("startSec") ?: 0
                        val rawNextId = entry.arguments?.getString("nextEpId").orEmpty()
                        val rawNextTitle = entry.arguments?.getString("nextEpTitle").orEmpty()

                        VideoPlayerScreen(
                            contentId = contentId,
                            isEpisode = isEpisode,
                            title = title,
                            startPositionSec = startSec,
                            nextEpisodeId = rawNextId.takeIf { it.isNotBlank() && it != "_" },
                            nextEpisodeTitle = rawNextTitle.takeIf { it.isNotBlank() && it != "_" },
                            viewModel = viewModel,
                            onBack = { navController.popBackStack() },
                            onOpenPlans = {
                                navController.popBackStack()
                                navController.navigate(Routes.PLANS)
                            },
                            onPlayNextEpisode = { nextId, nextTitle ->
                                navController.popBackStack()
                                navController.navigate(Routes.player(nextId, true, nextTitle))
                            }
                        )
                    }
                }
            }
        }
    }

    // Language / Category Switcher dialog (Android TV D-pad + Mobile touch)
    if (showCategorySwitcher &&
        currentRoute != Routes.SPLASH &&
        currentRoute != Routes.AUTH &&
        currentRoute != Routes.PLAYER
    ) {
        CategorySwitcherDialog(
            selectedCategory = selectedCatalogue,
            availableGenres = availableGenres,
            selectedGenreSlug = selectedMovieGenre,
            isSignInPrompt = isCategorySignInPrompt,
            onSelectCategory = { category ->
                viewModel.selectCatalogueCategory(category)
            },
            onSelectGenre = { genreSlug ->
                viewModel.dismissCategorySwitcher()
                viewModel.clearMovieFilters()
                viewModel.selectMovieGenre(genreSlug)
                navController.navigate(Routes.MOVIES) {
                    launchSingleTop = true
                }
            },
            onDismiss = { viewModel.dismissCategorySwitcher() }
        )
    }

    // One-time Welcome Promo Code popup after registration (manual entry only)
    if (shouldShowWelcomePromo && currentRoute == Routes.HOME && !showCategorySwitcher) {
        var promoError by remember { mutableStateOf<String?>(null) }
        WelcomePromoDialog(
            isSubmitting = isRedeemingPromo,
            errorMessage = promoError,
            onRedeem = { code ->
                promoError = null
                viewModel.redeemPromoCode(code) { res ->
                    res.onFailure { err ->
                        promoError = err.message ?: "Could not redeem promo code."
                    }
                }
            },
            onSkip = { viewModel.dismissPromoPopup() }
        )
    }
}
