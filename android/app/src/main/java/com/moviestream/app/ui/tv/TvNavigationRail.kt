package com.moviestream.app.ui.tv

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bookmark
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SwapHoriz
import androidx.compose.material.icons.filled.Tv
import androidx.compose.material.icons.filled.WorkspacePremium
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Movie
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Tv
import androidx.compose.material.icons.outlined.WorkspacePremium
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.focusRestorer
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.nativeKeyCode
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.moviestream.app.data.local.CatalogueCategory
import com.moviestream.app.ui.components.MovieStreamPlayIcon
import com.moviestream.app.ui.components.MovieStreamWordmark
import com.moviestream.app.ui.navigation.Routes
import com.moviestream.app.ui.theme.MsBgSecondary
import com.moviestream.app.ui.theme.MsBorder
import com.moviestream.app.ui.theme.MsCardBg
import com.moviestream.app.ui.theme.MsRed
import com.moviestream.app.ui.theme.MsTextPrimary
import com.moviestream.app.ui.theme.MsTextSecondary

enum class TvNavDestination(
    val route: String,
    val label: String,
    val selectedIcon: ImageVector,
    val unselectedIcon: ImageVector
) {
    Home(Routes.HOME, "Home", Icons.Filled.Home, Icons.Outlined.Home),
    Search(Routes.SEARCH, "Search", Icons.Filled.Search, Icons.Outlined.Search),
    Movies(Routes.MOVIES, "Movies", Icons.Filled.Movie, Icons.Outlined.Movie),
    Series(Routes.SERIES, "TV Series", Icons.Filled.Tv, Icons.Outlined.Tv),
    MyList(Routes.MY_LIST, "My List", Icons.Filled.Bookmark, Icons.Outlined.BookmarkBorder),
    Downloads(Routes.DOWNLOADS, "Downloads", Icons.Filled.Download, Icons.Outlined.Download),
    Plans(Routes.PLANS, "Premium", Icons.Filled.WorkspacePremium, Icons.Outlined.WorkspacePremium),
    Profile(Routes.PROFILE, "Profile", Icons.Filled.Person, Icons.Outlined.Person)
}

private val TvRailItemShape = RoundedCornerShape(12.dp)

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun TvNavigationRail(
    currentRoute: String?,
    onSelect: (TvNavDestination) -> Unit,
    modifier: Modifier = Modifier,
    isPremium: Boolean = false,
    selectedCatalogue: CatalogueCategory = CatalogueCategory.TRANSLATED,
    onSwitchCategory: () -> Unit = {}
) {
    Row(
        modifier = modifier
            .fillMaxHeight()
            .width(210.dp)
            .background(MsBgSecondary)
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxHeight()
                .focusRestorer()
                .padding(horizontal = 14.dp, vertical = 22.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(horizontal = 6.dp, vertical = 4.dp)
            ) {
                MovieStreamPlayIcon(size = 32.dp)
                Spacer(Modifier.width(8.dp))
                MovieStreamWordmark(fontSize = 17.sp)
            }

            Spacer(Modifier.height(10.dp))

            TvCategorySwitchItem(
                selectedCatalogue = selectedCatalogue,
                onClick = onSwitchCategory
            )

            Spacer(Modifier.height(4.dp))

            TvNavDestination.entries.forEach { dest ->
                val selected = currentRoute == dest.route
                TvNavRailItem(
                    destination = dest,
                    selected = selected,
                    onClick = { onSelect(dest) }
                )
            }

            Spacer(Modifier.weight(1f))

            Text(
                text = if (isPremium) "MovieStream TV · VIP" else "MovieStream TV",
                style = MaterialTheme.typography.labelSmall,
                color = if (isPremium) MsRed else MsTextSecondary.copy(alpha = 0.7f),
                fontWeight = if (isPremium) FontWeight.Bold else FontWeight.Normal,
                modifier = Modifier.padding(horizontal = 10.dp)
            )
        }
        Box(
            modifier = Modifier
                .width(1.dp)
                .fillMaxHeight()
                .background(MsBorder)
        )
    }
}

@Composable
private fun TvNavRailItem(
    destination: TvNavDestination,
    selected: Boolean,
    onClick: () -> Unit
) {
    val interactionSource = remember { MutableInteractionSource() }
    val isFocused by interactionSource.collectIsFocusedAsState()

    val bgColor by animateColorAsState(
        targetValue = when {
            isFocused -> MsRed
            selected -> MsRed.copy(alpha = 0.18f)
            else -> Color.Transparent
        },
        animationSpec = tween(100),
        label = "tvRailBg"
    )
    val contentColor by animateColorAsState(
        targetValue = when {
            isFocused -> MsTextPrimary
            selected -> MsRed
            else -> MsTextSecondary
        },
        animationSpec = tween(100),
        label = "tvRailFg"
    )

    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .clip(TvRailItemShape)
            .background(bgColor)
            .border(
                width = if (isFocused) 2.dp else if (selected) 1.dp else 0.dp,
                color = when {
                    isFocused -> MsTextPrimary
                    selected -> MsRed.copy(alpha = 0.55f)
                    else -> Color.Transparent
                },
                shape = TvRailItemShape
            )
            .focusable(interactionSource = interactionSource)
            .onPreviewKeyEvent { event ->
                if (event.type == KeyEventType.KeyUp && TvRemoteKeyMapper.isSelectKey(event.key.nativeKeyCode)) {
                    onClick()
                    true
                } else {
                    false
                }
            }
            .clickable(interactionSource = interactionSource, indication = null, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 11.dp)
    ) {
        Icon(
            imageVector = if (selected || isFocused) destination.selectedIcon else destination.unselectedIcon,
            contentDescription = destination.label,
            tint = contentColor,
            modifier = Modifier.size(22.dp)
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = destination.label,
            style = MaterialTheme.typography.titleSmall,
            color = if (isFocused || selected) MsTextPrimary else MsTextSecondary,
            fontWeight = if (selected || isFocused) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
private fun TvCategorySwitchItem(
    selectedCatalogue: CatalogueCategory,
    onClick: () -> Unit
) {
    val interactionSource = remember { MutableInteractionSource() }
    val isFocused by interactionSource.collectIsFocusedAsState()

    val bgColor by animateColorAsState(
        targetValue = if (isFocused) MsRed else MsCardBg,
        animationSpec = tween(100),
        label = "tvCategoryBg"
    )
    val iconTint by animateColorAsState(
        targetValue = if (isFocused) MsTextPrimary else MsRed,
        animationSpec = tween(100),
        label = "tvCategoryIcon"
    )

    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .clip(TvRailItemShape)
            .background(bgColor)
            .border(
                width = if (isFocused) 2.dp else 1.dp,
                color = if (isFocused) MsTextPrimary else MsRed.copy(alpha = 0.45f),
                shape = TvRailItemShape
            )
            .focusable(interactionSource = interactionSource)
            .onPreviewKeyEvent { event ->
                if (event.type == KeyEventType.KeyUp && TvRemoteKeyMapper.isSelectKey(event.key.nativeKeyCode)) {
                    onClick()
                    true
                } else {
                    false
                }
            }
            .clickable(interactionSource = interactionSource, indication = null, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp)
    ) {
        Icon(
            imageVector = Icons.Filled.SwapHoriz,
            contentDescription = "Switch Category",
            tint = iconTint,
            modifier = Modifier.size(21.dp)
        )
        Spacer(Modifier.width(10.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = "Category",
                style = MaterialTheme.typography.labelSmall,
                color = if (isFocused) MsTextPrimary.copy(alpha = 0.9f) else MsTextSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            Text(
                text = selectedCatalogue.shortLabel,
                style = MaterialTheme.typography.labelLarge,
                color = MsTextPrimary,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}
