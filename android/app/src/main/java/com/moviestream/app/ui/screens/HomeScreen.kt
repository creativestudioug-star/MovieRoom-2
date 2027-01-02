package com.moviestream.app.ui.screens

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.SwapHoriz
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material.icons.filled.WorkspacePremium
import androidx.compose.material.icons.outlined.DownloadDone
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.PlayCircle
import androidx.compose.material.icons.outlined.ReceiptLong
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.moviestream.app.BuildConfig
import com.moviestream.app.data.model.AppUpdateResponse
import com.moviestream.app.data.model.GenreSectionDto
import com.moviestream.app.data.model.MovieDto
import com.moviestream.app.data.model.SeriesDto
import com.moviestream.app.data.model.WatchHistoryEntryDto
import com.moviestream.app.ui.components.MoviePosterCard
import com.moviestream.app.ui.components.MovieRoomGradientButton
import com.moviestream.app.ui.components.MovieRowSection
import com.moviestream.app.ui.components.MovieStreamPlayIcon
import com.moviestream.app.ui.components.MovieStreamWordmark
import com.moviestream.app.ui.components.PosterSkeletonRow
import com.moviestream.app.ui.components.ShimmerBox
import com.moviestream.app.ui.components.formatUgx
import com.moviestream.app.ui.theme.MsBgPrimary
import com.moviestream.app.ui.theme.MsBgSecondary
import com.moviestream.app.ui.theme.MsBorder
import com.moviestream.app.ui.theme.MsCardBg
import com.moviestream.app.ui.theme.MsGold
import com.moviestream.app.ui.theme.MsRed
import com.moviestream.app.ui.theme.MsSuccess
import com.moviestream.app.ui.theme.MsTextPrimary
import com.moviestream.app.ui.theme.MsTextSecondary
import com.moviestream.app.ui.viewmodel.AppViewModel
import com.moviestream.app.util.Validators
import java.util.Locale

/**
 * Screen C: Movie Stream Home Screen.
 * Features sticky Movie Stream header (Search, live Account/Downloads Notifications sheet, Profile),
 * pull-to-refresh, Featured Movie Carousel, Category & VJ chips, Continue Watching,
 * Trending, Popular, Recently Added, Category/Genre rows, Top Rated, and Popular Series.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(
    viewModel: AppViewModel,
    onSearchClick: () -> Unit,
    onProfileClick: () -> Unit,
    onOpenPlans: () -> Unit,
    onOpenDownloads: () -> Unit,
    onSeeAllMovies: () -> Unit,
    onSeeAllSeries: () -> Unit,
    onSeeCategory: (String) -> Unit = { onSeeAllMovies() },
    onSeeVj: (String) -> Unit = { onSeeAllMovies() },
    onMovieClick: (MovieDto) -> Unit,
    onSeriesClick: (SeriesDto) -> Unit,
    onWatchMovie: (MovieDto) -> Unit,
    onResumeHistory: (WatchHistoryEntryDto) -> Unit,
    onOpenCategorySwitcher: () -> Unit = {}
) {
    val state by viewModel.uiState.collectAsState()
    val movies = state.catalog.movies
    val series = state.catalog.series
    val history = state.account.watchHistory
    val sub = state.account.subscription
    val promo = state.account.promo

    var showNotificationsSheet by remember { mutableStateOf(false) }

    val hasNotificationBadge = remember(state.downloads, sub) {
        state.downloads.any { it.status == "downloading" || it.status == "failed" } ||
            !sub.hasUnlimitedAccess
    }

    val featured = remember(movies) {
        val explicit = movies.filter { it.isFeatured }
        if (explicit.size >= 2) {
            explicit.take(8)
        } else {
            (explicit + movies).distinctBy { it.id }.take(6)
        }
    }
    val trending = remember(movies) {
        movies.filter { m -> m.categories.any { it.slug.contains("trending", true) } }
            .ifEmpty { movies.sortedByDescending { it.viewCount } }
            .take(15)
    }
    val popular = remember(movies) { movies.sortedByDescending { it.viewCount }.take(15) }
    val recentlyAdded = remember(movies) { movies.take(15) }
    val topRated = remember(movies) { movies.sortedByDescending { it.rating }.take(15) }

    // Dynamic YoCinema API category/genre rows
    val categorySections = remember(state.catalog.genreSections, state.catalog.genres, movies) {
        if (state.catalog.genreSections.isNotEmpty()) {
            state.catalog.genreSections
        } else {
            state.catalog.genres.mapNotNull { g ->
                val list = movies.filter { m ->
                    m.genres.any { it.slug.equals(g.slug, ignoreCase = true) }
                }.take(15)
                if (list.isEmpty()) null
                else GenreSectionDto(
                    id = g.id,
                    name = g.name,
                    slug = g.slug,
                    count = if (g.count > 0) g.count else list.size,
                    movies = list
                )
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MsBgPrimary)
    ) {
        // Movie Stream Top Header
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
            modifier = Modifier
                .fillMaxWidth()
                .background(MsBgPrimary)
                .padding(horizontal = 14.dp, vertical = 10.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.weight(1f, fill = false)
            ) {
                MovieStreamPlayIcon(size = 28.dp)
                Spacer(Modifier.width(6.dp))
                MovieStreamWordmark(fontSize = 19.sp)
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(MsCardBg)
                        .border(1.dp, MsRed.copy(alpha = 0.5f), RoundedCornerShape(999.dp))
                        .clickable(onClick = onOpenCategorySwitcher)
                        .padding(horizontal = 9.dp, vertical = 5.dp)
                ) {
                    Icon(
                        imageVector = Icons.Filled.SwapHoriz,
                        contentDescription = "Switch Category",
                        tint = MsRed,
                        modifier = Modifier.size(15.dp)
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = state.selectedCatalogue.shortLabel,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        color = MsTextPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                IconButton(
                    onClick = onSearchClick,
                    modifier = Modifier.size(38.dp)
                ) {
                    Icon(Icons.Outlined.Search, contentDescription = "Search", tint = MsTextPrimary)
                }
                IconButton(
                    onClick = { showNotificationsSheet = true },
                    modifier = Modifier.size(38.dp)
                ) {
                    Box {
                        Icon(
                            Icons.Outlined.Notifications,
                            contentDescription = "Notifications",
                            tint = MsTextPrimary
                        )
                        if (hasNotificationBadge) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .size(8.dp)
                                    .clip(CircleShape)
                                    .background(MsRed)
                            )
                        }
                    }
                }
                IconButton(
                    onClick = onProfileClick,
                    modifier = Modifier.size(38.dp)
                ) {
                    Icon(Icons.Outlined.Person, contentDescription = "Profile", tint = MsTextPrimary)
                }
            }
        }

        if (state.isLoadingCatalog && movies.isEmpty()) {
            LazyColumn(
                contentPadding = PaddingValues(vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(20.dp),
                modifier = Modifier.fillMaxSize()
            ) {
                item {
                    ShimmerBox(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                            .height(340.dp)
                            .clip(RoundedCornerShape(16.dp))
                    )
                }
                item { PosterSkeletonRow() }
                item { PosterSkeletonRow() }
            }
            return
        }

        if (state.catalogError != null && movies.isEmpty()) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
                modifier = Modifier
                    .fillMaxSize()
                    .padding(24.dp)
            ) {
                Text(state.catalogError!!, color = MsTextSecondary)
                Spacer(Modifier.height(14.dp))
                Button(
                    onClick = { viewModel.refreshCatalog(forceRefresh = true) },
                    colors = ButtonDefaults.buttonColors(containerColor = MsRed)
                ) {
                    Text("Retry", color = MsTextPrimary)
                }
            }
            return
        }

        val context = LocalContext.current
        val availableUpdate = state.appUpdate?.takeIf {
            it.updateAvailable &&
                it.versionCode > BuildConfig.VERSION_CODE &&
                !it.downloadUrl.isNullOrBlank() &&
                !state.updateBannerDismissed
        }

        PullToRefreshBox(
            isRefreshing = state.isRefreshing,
            onRefresh = { viewModel.pullToRefreshHome() },
            modifier = Modifier.fillMaxSize()
        ) {
            LazyColumn(
                contentPadding = PaddingValues(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(22.dp),
                modifier = Modifier.fillMaxSize()
            ) {
                if (availableUpdate != null) {
                    item(key = "app_update_banner") {
                        UpdateAvailableBanner(
                            update = availableUpdate,
                            onUpdateNow = {
                                val targetUrl = availableUpdate.downloadUrl ?: availableUpdate.downloadPageUrl
                                if (!targetUrl.isNullOrBlank()) {
                                    runCatching {
                                        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl)).apply {
                                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                        }
                                        context.startActivity(intent)
                                    }.onFailure {
                                        viewModel.showMessage("Visit moviestream.uk/app in your browser to download the update.")
                                    }
                                }
                            },
                            onDismiss = { viewModel.dismissUpdateBanner() }
                        )
                    }
                }

                if (promo.accountState == "expired_promo" && !sub.hasUnlimitedAccess) {
                    item(key = "expired_promo_banner") {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .clip(RoundedCornerShape(14.dp))
                                .background(MsRed.copy(alpha = 0.14f))
                                .border(1.dp, MsRed.copy(alpha = 0.6f), RoundedCornerShape(14.dp))
                                .clickable(onClick = onOpenPlans)
                                .padding(14.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Filled.WorkspacePremium,
                                contentDescription = null,
                                tint = MsRed,
                                modifier = Modifier.size(24.dp)
                            )
                            Spacer(Modifier.width(12.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "Promotional Access Expired",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.Bold,
                                    color = MsTextPrimary
                                )
                                Text(
                                    text = "Subscribe to continue watching premium movies and series on Movie Stream.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MsTextSecondary
                                )
                            }
                            Spacer(Modifier.width(8.dp))
                            Text(
                                text = "Subscribe",
                                style = MaterialTheme.typography.labelMedium,
                                color = MsTextPrimary,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(MsRed)
                                    .padding(horizontal = 10.dp, vertical = 6.dp)
                            )
                        }
                    }
                }

                if (featured.isNotEmpty()) {
                    item(key = "hero") {
                        HeroBannerCarousel(
                            movies = featured,
                            watchlistIds = state.watchlistIds,
                            onWatchNow = onWatchMovie,
                            onToggleList = { viewModel.toggleWatchlist(it) },
                            onOpenDetails = onMovieClick
                        )
                    }
                }

                if (categorySections.isNotEmpty()) {
                    item(key = "yocinema_categories_bar") {
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            items(categorySections, key = { "chip-${it.id}" }) { sec ->
                                val label = if (sec.count > 0) "${sec.name} (${sec.count})" else sec.name
                                Text(
                                    text = label,
                                    style = MaterialTheme.typography.labelLarge,
                                    color = MsTextPrimary,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(MsCardBg)
                                        .border(1.dp, MsBorder, RoundedCornerShape(10.dp))
                                        .clickable { onSeeCategory(sec.slug) }
                                        .padding(horizontal = 12.dp, vertical = 8.dp)
                                )
                            }
                        }
                    }
                }

                if (state.catalog.vjs.isNotEmpty()) {
                    item(key = "browse_by_vj") {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            Text(
                                text = "Browse by VJ",
                                style = MaterialTheme.typography.titleMedium,
                                color = MsTextPrimary,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.padding(horizontal = 16.dp)
                            )
                            Spacer(Modifier.height(8.dp))
                            LazyRow(
                                contentPadding = PaddingValues(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                items(state.catalog.vjs.take(18), key = { "home_vj_${it.name}" }) { vj ->
                                    val label = if (vj.totalCount > 0) "${vj.name} (${vj.totalCount})" else vj.name
                                    Text(
                                        text = label,
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MsTextPrimary,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(10.dp))
                                            .background(MsBgSecondary)
                                            .border(1.dp, MsRed.copy(alpha = 0.45f), RoundedCornerShape(10.dp))
                                            .clickable { onSeeVj(vj.name) }
                                            .padding(horizontal = 12.dp, vertical = 7.dp)
                                    )
                                }
                            }
                        }
                    }
                }

                if (history.isNotEmpty()) {
                    item(key = "continue") {
                        ContinueWatchingRow(
                            items = history,
                            onClick = onResumeHistory
                        )
                    }
                }

                item(key = "trending") {
                    MovieRowSection("Trending Now", trending, onSeeAll = onSeeAllMovies, onMovieClick = onMovieClick)
                }
                item(key = "popular") {
                    MovieRowSection("Popular Movies", popular, onSeeAll = onSeeAllMovies, onMovieClick = onMovieClick)
                }
                item(key = "recent") {
                    MovieRowSection("Recently Added", recentlyAdded, onSeeAll = onSeeAllMovies, onMovieClick = onMovieClick)
                }

                items(categorySections, key = { "cat-${it.id}" }) { section ->
                    if (section.movies.isNotEmpty()) {
                        MovieRowSection(
                            title = section.name,
                            movies = section.movies,
                            onSeeAll = { onSeeCategory(section.slug) },
                            onMovieClick = onMovieClick
                        )
                    }
                }

                item(key = "top_rated") {
                    MovieRowSection("Top Rated", topRated, onSeeAll = onSeeAllMovies, onMovieClick = onMovieClick)
                }

                if (series.isNotEmpty()) {
                    item(key = "series") {
                        PopularSeriesRow(
                            seriesList = series.take(15),
                            onSeeAll = onSeeAllSeries,
                            onSeriesClick = onSeriesClick
                        )
                    }
                }
            }
        }
    }

    if (showNotificationsSheet) {
        ModalBottomSheet(
            onDismissRequest = { showNotificationsSheet = false },
            containerColor = MsBgSecondary
        ) {
            Column(
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 8.dp)
                    .padding(bottom = 24.dp)
            ) {
                Text(
                    text = "Activity & Status",
                    style = MaterialTheme.typography.headlineMedium,
                    color = MsTextPrimary
                )

                // Subscription Status Notice
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(MsCardBg)
                        .border(1.dp, if (sub.hasUnlimitedAccess) MsSuccess.copy(alpha = 0.5f) else MsRed.copy(alpha = 0.5f), RoundedCornerShape(12.dp))
                        .clickable {
                            showNotificationsSheet = false
                            onOpenPlans()
                        }
                        .padding(14.dp)
                ) {
                    Icon(
                        imageVector = Icons.Filled.WorkspacePremium,
                        contentDescription = null,
                        tint = if (sub.hasUnlimitedAccess) MsGold else MsRed,
                        modifier = Modifier.size(24.dp)
                    )
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = when {
                                sub.hasUnlimitedAccess && sub.accessType == "promotional" ->
                                    "Premium Access – Promotional"
                                sub.hasUnlimitedAccess ->
                                    "${sub.planName ?: "Premium"} Plan Active"
                                promo.accountState == "expired_promo" ->
                                    "Promotional Access Expired"
                                else ->
                                    "Free 2-Minute Preview"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            color = MsTextPrimary
                        )
                        Text(
                            text = when {
                                sub.hasUnlimitedAccess && sub.accessType == "promotional" ->
                                    sub.expiresAt?.let { "Code ${sub.promoCode ?: ""} · Valid until ${it.take(10)}" }
                                        ?: "Promotional premium access active."
                                sub.hasUnlimitedAccess ->
                                    sub.expiresAt?.let { "Valid until ${it.take(10)}" }
                                        ?: "Unlimited streaming & offline downloads enabled."
                                promo.accountState == "expired_promo" ->
                                    "Your promotional access has expired. Tap to subscribe."
                                else ->
                                    "${sub.previewRemaining ?: 0}s preview remaining. Tap to unlock unlimited streaming."
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = MsTextSecondary
                        )
                    }
                }

                // Active / Recent Downloads Notice
                if (state.downloads.isNotEmpty()) {
                    val activeCount = state.downloads.count { it.status == "downloading" || it.status == "paused" }
                    val completedCount = state.downloads.count { it.status == "completed" }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(MsCardBg)
                            .border(1.dp, MsBorder, RoundedCornerShape(12.dp))
                            .clickable {
                                showNotificationsSheet = false
                                onOpenDownloads()
                            }
                            .padding(14.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.DownloadDone,
                            contentDescription = null,
                            tint = MsSuccess,
                            modifier = Modifier.size(24.dp)
                        )
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text("Offline Downloads", style = MaterialTheme.typography.titleMedium, color = MsTextPrimary)
                            Text(
                                "$completedCount ready offline" + if (activeCount > 0) " · $activeCount in progress" else "",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MsTextSecondary
                            )
                        }
                    }
                }

                // Latest Payment Confirmation
                state.account.payments.firstOrNull()?.let { latestPay ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(MsCardBg)
                            .border(1.dp, MsBorder, RoundedCornerShape(12.dp))
                            .clickable {
                                showNotificationsSheet = false
                                onOpenPlans()
                            }
                            .padding(14.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ReceiptLong,
                            contentDescription = null,
                            tint = MsTextPrimary,
                            modifier = Modifier.size(24.dp)
                        )
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                "Latest Payment · ${latestPay.planName}",
                                style = MaterialTheme.typography.titleMedium,
                                color = MsTextPrimary
                            )
                            Text(
                                "${formatUgx(latestPay.amountUgx)} · ${latestPay.status.uppercase()} (${latestPay.createdAt.take(10)})",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MsTextSecondary
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HeroBannerCarousel(
    movies: List<MovieDto>,
    watchlistIds: Set<String>,
    onWatchNow: (MovieDto) -> Unit,
    onToggleList: (MovieDto) -> Unit,
    onOpenDetails: (MovieDto) -> Unit
) {
    val pagerState = rememberPagerState(pageCount = { movies.size })

    // Automatically switch between featured movies every 10 seconds;
    // pauses while the user is swiping and resets the 10s countdown after manual interaction.
    LaunchedEffect(movies.size, pagerState.settledPage, pagerState.isScrollInProgress) {
        if (movies.size <= 1 || pagerState.isScrollInProgress) return@LaunchedEffect
        delay(10_000L)
        if (!pagerState.isScrollInProgress && movies.size > 1) {
            val nextPage = (pagerState.currentPage + 1) % movies.size
            pagerState.animateScrollToPage(nextPage)
        }
    }

    Column(modifier = Modifier.fillMaxWidth()) {
        HorizontalPager(
            state = pagerState,
            contentPadding = PaddingValues(horizontal = 16.dp),
            pageSpacing = 12.dp,
            modifier = Modifier.fillMaxWidth()
        ) { page ->
            val movie = movies[page]
            val inList = watchlistIds.contains(movie.id)

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(356.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(MsCardBg)
                    .border(1.dp, MsBorder, RoundedCornerShape(16.dp))
                    .clickable { onOpenDetails(movie) }
            ) {
                AsyncImage(
                    model = movie.backdropUrl.ifBlank { movie.posterUrl },
                    contentDescription = movie.title,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize()
                )
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(
                            Brush.verticalGradient(
                                colors = listOf(
                                    Color.Transparent,
                                    MsBgPrimary.copy(alpha = 0.52f),
                                    MsBgPrimary.copy(alpha = 0.96f)
                                )
                            )
                        )
                )

                // Top metadata pills
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(14.dp)
                ) {
                    if (movie.rating > 0) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(MsBgPrimary.copy(alpha = 0.85f))
                                .padding(horizontal = 7.dp, vertical = 3.dp)
                        ) {
                            Icon(Icons.Filled.Star, contentDescription = null, tint = MsGold, modifier = Modifier.size(13.dp))
                            Spacer(Modifier.width(3.dp))
                            Text(
                                text = String.format(Locale.US, "%.1f", movie.rating),
                                style = MaterialTheme.typography.labelSmall,
                                color = MsTextPrimary,
                                fontWeight = FontWeight.Bold
                            )
                        }
                    }
                    if (movie.vjName.isNotBlank()) {
                        Text(
                            text = movie.vjName,
                            style = MaterialTheme.typography.labelSmall,
                            color = MsTextPrimary,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(MsRed)
                                .padding(horizontal = 8.dp, vertical = 3.dp)
                        )
                    }
                }

                Column(
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .fillMaxWidth()
                        .padding(16.dp)
                ) {
                    Text(
                        text = movie.title,
                        style = MaterialTheme.typography.headlineLarge,
                        color = MsTextPrimary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    Spacer(Modifier.height(4.dp))
                    val genresLine = buildList {
                        add("${movie.releaseYear}")
                        if (movie.durationMinutes > 0) add("${movie.durationMinutes}m")
                        addAll(movie.genres.take(2).map { it.name })
                    }.joinToString(" · ")
                    Text(
                        text = genresLine,
                        style = MaterialTheme.typography.labelMedium,
                        color = MsTextSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (movie.description.isNotBlank()) {
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = movie.description,
                            style = MaterialTheme.typography.bodyMedium,
                            color = MsTextSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    Spacer(Modifier.height(14.dp))
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        MovieRoomGradientButton(
                            onClick = { onWatchNow(movie) },
                            height = 44.dp,
                            shape = RoundedCornerShape(10.dp),
                            modifier = Modifier.weight(1f)
                        ) {
                            Icon(Icons.Filled.PlayArrow, contentDescription = null, tint = MsTextPrimary)
                            Spacer(Modifier.width(4.dp))
                            Text("Watch Now", color = MsTextPrimary, fontWeight = FontWeight.Bold)
                        }
                        OutlinedButton(
                            onClick = { onToggleList(movie) },
                            border = BorderStroke(1.dp, MsBorder),
                            shape = RoundedCornerShape(10.dp),
                            modifier = Modifier
                                .weight(1f)
                                .height(44.dp)
                        ) {
                            Icon(
                                imageVector = if (inList) Icons.Filled.Check else Icons.Filled.Add,
                                contentDescription = null,
                                tint = MsTextPrimary
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(
                                text = if (inList) "In My List" else "My List",
                                color = MsTextPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }
            }
        }

        if (movies.size > 1) {
            Spacer(Modifier.height(10.dp))
            Row(
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth()
            ) {
                repeat(movies.size) { index ->
                    val selected = pagerState.currentPage == index
                    Box(
                        modifier = Modifier
                            .padding(horizontal = 3.dp)
                            .width(if (selected) 20.dp else 6.dp)
                            .height(6.dp)
                            .clip(CircleShape)
                            .background(if (selected) MsRed else MsBorder)
                    )
                }
            }
        }
    }
}

@Composable
private fun ContinueWatchingRow(
    items: List<WatchHistoryEntryDto>,
    onClick: (WatchHistoryEntryDto) -> Unit
) {
    Column(modifier = Modifier.fillMaxWidth()) {
        Text(
            text = "Continue Watching",
            style = MaterialTheme.typography.titleLarge,
            color = MsTextPrimary,
            modifier = Modifier.padding(horizontal = 16.dp)
        )
        Spacer(Modifier.height(10.dp))
        LazyRow(
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            items(items, key = { it.itemKey ?: it.id }) { item ->
                val progress = if (item.isNextEpisodeOffer) {
                    0f
                } else if (item.durationSeconds > 0) {
                    (item.progressSeconds.toFloat() / item.durationSeconds.toFloat()).coerceIn(0.04f, 0.99f)
                } else if (item.progressPercent != null) {
                    (item.progressPercent / 100f).coerceIn(0f, 1f)
                } else 0.08f

                val epCode = if (item.seasonNumber != null && item.episodeNumber != null) {
                    "S${item.seasonNumber} E${item.episodeNumber}"
                } else null
                val metaLine = buildString {
                    if (epCode != null) {
                        append(epCode)
                        if (!item.episodeTitle.isNullOrBlank()) append(" · ${item.episodeTitle}")
                    } else if (!item.subtitle.isNullOrBlank()) {
                        append(item.subtitle)
                    } else if (item.progressSeconds > 0) {
                        append("Resume at ${Validators.formatTimeMs(item.progressSeconds * 1000L)}")
                    }
                }
                val timeLeftLabel = item.remainingLabel?.takeIf { it.isNotBlank() }
                    ?: if (item.isNextEpisodeOffer) "Up next" else null

                Column(
                    modifier = Modifier
                        .width(232.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(MsBgSecondary)
                        .border(1.dp, MsBorder, RoundedCornerShape(12.dp))
                        .clickable { onClick(item) }
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .aspectRatio(16f / 9f)
                            .background(MsCardBg)
                    ) {
                        AsyncImage(
                            model = item.backdropUrl.ifBlank { item.posterUrl },
                            contentDescription = item.ariaLabel ?: "Resume ${item.title}",
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.fillMaxSize()
                        )
                        Icon(
                            imageVector = Icons.Outlined.PlayCircle,
                            contentDescription = null,
                            tint = MsTextPrimary.copy(alpha = 0.92f),
                            modifier = Modifier
                                .align(Alignment.Center)
                                .size(38.dp)
                        )
                        LinearProgressIndicator(
                            progress = { progress },
                            color = MsRed,
                            trackColor = MsBgPrimary.copy(alpha = 0.65f),
                            modifier = Modifier
                                .align(Alignment.BottomCenter)
                                .fillMaxWidth()
                                .height(4.dp)
                        )
                    }
                    Row(
                        verticalAlignment = Alignment.Top,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 8.dp)
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = item.title,
                                style = MaterialTheme.typography.labelLarge,
                                color = MsTextPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            if (metaLine.isNotBlank()) {
                                Text(
                                    text = metaLine,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MsTextSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                        if (timeLeftLabel != null) {
                            Spacer(Modifier.width(8.dp))
                            Text(
                                text = timeLeftLabel,
                                style = MaterialTheme.typography.labelSmall,
                                color = MsTextSecondary,
                                maxLines = 1
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PopularSeriesRow(
    seriesList: List<SeriesDto>,
    onSeeAll: () -> Unit,
    onSeriesClick: (SeriesDto) -> Unit
) {
    Column(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                text = "Popular TV Series",
                style = MaterialTheme.typography.titleLarge,
                color = MsTextPrimary
            )
            Text(
                text = "See All >",
                style = MaterialTheme.typography.labelMedium,
                color = MsRed,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier
                    .clickable(onClick = onSeeAll)
                    .padding(4.dp)
            )
        }
        Spacer(Modifier.height(10.dp))
        LazyRow(
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            items(seriesList, key = { it.id }) { s ->
                val epTotal = if (s.episodeCount > 0) s.episodeCount else s.episodes.size
                MoviePosterCard(
                    title = s.title,
                    posterUrl = s.posterUrl,
                    rating = s.rating,
                    badge = s.vjName.ifBlank { if (epTotal > 0) "$epTotal EP" else null },
                    onClick = { onSeriesClick(s) }
                )
            }
        }
    }
}

@Composable
private fun UpdateAvailableBanner(
    update: AppUpdateResponse,
    onUpdateNow: () -> Unit,
    onDismiss: () -> Unit
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(MsBgSecondary)
            .border(1.dp, MsRed.copy(alpha = 0.65f), RoundedCornerShape(14.dp))
            .padding(14.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth()
        ) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(38.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(MsRed.copy(alpha = 0.18f))
            ) {
                Icon(
                    imageVector = Icons.Filled.SystemUpdate,
                    contentDescription = null,
                    tint = MsRed,
                    modifier = Modifier.size(22.dp)
                )
            }
            Spacer(Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "Update Available · v${update.versionName ?: update.versionCode}",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Bold,
                    color = MsTextPrimary
                )
                val meta = buildList {
                    update.apkFileSizeFormatted?.takeIf { it.isNotBlank() }?.let { add(it) }
                    add("Keep your account & downloads")
                }.joinToString(" · ")
                Text(
                    text = meta,
                    style = MaterialTheme.typography.labelSmall,
                    color = MsTextSecondary
                )
            }
            IconButton(onClick = onDismiss, modifier = Modifier.size(32.dp)) {
                Icon(
                    imageVector = Icons.Filled.Close,
                    contentDescription = "Dismiss update notice",
                    tint = MsTextSecondary,
                    modifier = Modifier.size(18.dp)
                )
            }
        }

        if (update.releaseNotes.isNotBlank()) {
            Spacer(Modifier.height(8.dp))
            Text(
                text = update.releaseNotes,
                style = MaterialTheme.typography.bodySmall,
                color = MsTextSecondary,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis
            )
        }

        Spacer(Modifier.height(10.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            Button(
                onClick = onUpdateNow,
                colors = ButtonDefaults.buttonColors(containerColor = MsRed),
                shape = RoundedCornerShape(9.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)
            ) {
                Text("Update Now", color = MsTextPrimary, fontWeight = FontWeight.Bold)
            }
            Text(
                text = "Downloads official APK; Android will ask you to confirm installation.",
                style = MaterialTheme.typography.labelSmall,
                color = MsTextSecondary,
                modifier = Modifier.weight(1f)
            )
        }
    }
}
