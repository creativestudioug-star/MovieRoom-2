package com.moviestream.app.ui.components

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Apps
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.SwapHoriz
import androidx.compose.material.icons.filled.Translate
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.moviestream.app.data.local.CatalogueCategory
import com.moviestream.app.data.model.GenreDto
import com.moviestream.app.ui.theme.MsBgPrimary
import com.moviestream.app.ui.theme.MsBgSecondary
import com.moviestream.app.ui.theme.MsBorder
import com.moviestream.app.ui.theme.MsCardBg
import com.moviestream.app.ui.theme.MsRed
import com.moviestream.app.ui.theme.MsTextPrimary
import com.moviestream.app.ui.theme.MsTextSecondary
import com.moviestream.app.ui.tv.LocalIsTvMode
import com.moviestream.app.ui.tv.TvFilterChip
import com.moviestream.app.ui.tv.TvSecondaryButton
import com.moviestream.app.ui.tv.tvFocusable

/**
 * Shared Language & Category Switcher dialog used on BOTH Android TV (full D-pad, OK, Back support)
 * and Android Mobile (touch-friendly).
 *
 * Used in two modes:
 * - `isSignInPrompt = true`: Optional, non-mandatory prompt shown on sign-in so users can choose
 *   Translated Movies or Non-Translated Movies (or skip/press Back anytime).
 * - `isSignInPrompt = false`: Quick Category Switcher opened from the navigation bar at any time
 *   without signing out, allowing switching between Translated, Non-Translated, All Categories,
 *   and any available genre.
 */
@Composable
fun CategorySwitcherDialog(
    selectedCategory: CatalogueCategory,
    availableGenres: List<GenreDto>,
    selectedGenreSlug: String?,
    isSignInPrompt: Boolean = false,
    onSelectCategory: (CatalogueCategory) -> Unit,
    onSelectGenre: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val isTvMode = LocalIsTvMode.current
    val initialFocusRequester = remember { FocusRequester() }

    LaunchedEffect(Unit) {
        runCatching { initialFocusRequester.requestFocus() }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            dismissOnBackPress = true,
            dismissOnClickOutside = true,
            usePlatformDefaultWidth = false
        )
    ) {
        BackHandler(onBack = onDismiss)

        Surface(
            shape = RoundedCornerShape(20.dp),
            color = MsBgSecondary,
            border = BorderStroke(1.2.dp, MsRed.copy(alpha = 0.55f)),
            modifier = Modifier
                .widthIn(max = if (isTvMode) 760.dp else 460.dp)
                .fillMaxWidth(if (isTvMode) 0.82f else 0.94f)
                .heightIn(max = if (isTvMode) 560.dp else 640.dp)
        ) {
            Box(
                modifier = Modifier
                    .background(
                        Brush.verticalGradient(
                            colors = listOf(MsRed.copy(alpha = 0.14f), MsBgSecondary)
                        )
                    )
                    .padding(horizontal = if (isTvMode) 26.dp else 18.dp, vertical = if (isTvMode) 22.dp else 18.dp)
            ) {
                Column(
                    verticalArrangement = Arrangement.spacedBy(if (isTvMode) 14.dp else 12.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                ) {
                    // Header
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.weight(1f)
                        ) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(if (isTvMode) 42.dp else 36.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(MsRed.copy(alpha = 0.18f))
                                    .border(1.dp, MsRed.copy(alpha = 0.5f), RoundedCornerShape(12.dp))
                            ) {
                                Icon(
                                    imageVector = Icons.Filled.SwapHoriz,
                                    contentDescription = null,
                                    tint = MsRed,
                                    modifier = Modifier.size(if (isTvMode) 24.dp else 20.dp)
                                )
                            }
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = if (isSignInPrompt) "Choose Your Movie Category" else "Switch Category",
                                    style = if (isTvMode) MaterialTheme.typography.headlineSmall else MaterialTheme.typography.titleLarge,
                                    color = MsTextPrimary,
                                    fontWeight = FontWeight.Black,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Text(
                                    text = "Not permanent — switch anytime from the navigation bar without signing out.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MsTextSecondary,
                                    maxLines = 2
                                )
                            }
                        }

                        if (!isSignInPrompt) {
                            Spacer(Modifier.width(8.dp))
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(36.dp)
                                    .tvFocusable(
                                        onClick = onDismiss,
                                        shape = RoundedCornerShape(10.dp),
                                        focusedScale = 1.08f,
                                        focusedBorderColor = MsTextPrimary,
                                        unfocusedBorderColor = MsBorder
                                    )
                                    .background(MsCardBg, RoundedCornerShape(10.dp))
                            ) {
                                Icon(
                                    imageVector = Icons.Filled.Close,
                                    contentDescription = "Close",
                                    tint = MsTextPrimary,
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                        }
                    }

                    // Primary Language & Regional Categories: Translated (Default), All, Non-Translated, Nollywood
                    if (isTvMode) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            CategoryOptionCard(
                                category = CatalogueCategory.TRANSLATED,
                                icon = Icons.Filled.Translate,
                                selected = selectedCategory == CatalogueCategory.TRANSLATED,
                                onClick = { onSelectCategory(CatalogueCategory.TRANSLATED) },
                                modifier = Modifier
                                    .weight(1f)
                                    .let {
                                        if (selectedCategory == CatalogueCategory.TRANSLATED || isSignInPrompt) {
                                            it.focusRequester(initialFocusRequester)
                                        } else it
                                    }
                            )
                            CategoryOptionCard(
                                category = CatalogueCategory.ALL,
                                icon = Icons.Filled.Apps,
                                selected = selectedCategory == CatalogueCategory.ALL,
                                onClick = { onSelectCategory(CatalogueCategory.ALL) },
                                modifier = Modifier
                                    .weight(1f)
                                    .let {
                                        if (!isSignInPrompt && selectedCategory == CatalogueCategory.ALL) {
                                            it.focusRequester(initialFocusRequester)
                                        } else it
                                    }
                            )
                        }
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            CategoryOptionCard(
                                category = CatalogueCategory.NON_TRANSLATED,
                                icon = Icons.Filled.Language,
                                selected = selectedCategory == CatalogueCategory.NON_TRANSLATED,
                                onClick = { onSelectCategory(CatalogueCategory.NON_TRANSLATED) },
                                modifier = Modifier
                                    .weight(1f)
                                    .let {
                                        if (!isSignInPrompt && selectedCategory == CatalogueCategory.NON_TRANSLATED) {
                                            it.focusRequester(initialFocusRequester)
                                        } else it
                                    }
                            )
                            CategoryOptionCard(
                                category = CatalogueCategory.NIGERIA,
                                icon = Icons.Filled.Movie,
                                selected = selectedCategory == CatalogueCategory.NIGERIA,
                                onClick = { onSelectCategory(CatalogueCategory.NIGERIA) },
                                modifier = Modifier
                                    .weight(1f)
                                    .let {
                                        if (!isSignInPrompt && selectedCategory == CatalogueCategory.NIGERIA) {
                                            it.focusRequester(initialFocusRequester)
                                        } else it
                                    }
                            )
                        }
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            CategoryOptionCard(
                                category = CatalogueCategory.TRANSLATED,
                                icon = Icons.Filled.Translate,
                                selected = selectedCategory == CatalogueCategory.TRANSLATED,
                                onClick = { onSelectCategory(CatalogueCategory.TRANSLATED) },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .focusRequester(initialFocusRequester)
                            )
                            CategoryOptionCard(
                                category = CatalogueCategory.ALL,
                                icon = Icons.Filled.Apps,
                                selected = selectedCategory == CatalogueCategory.ALL,
                                onClick = { onSelectCategory(CatalogueCategory.ALL) },
                                modifier = Modifier.fillMaxWidth()
                            )
                            CategoryOptionCard(
                                category = CatalogueCategory.NON_TRANSLATED,
                                icon = Icons.Filled.Language,
                                selected = selectedCategory == CatalogueCategory.NON_TRANSLATED,
                                onClick = { onSelectCategory(CatalogueCategory.NON_TRANSLATED) },
                                modifier = Modifier.fillMaxWidth()
                            )
                            CategoryOptionCard(
                                category = CatalogueCategory.NIGERIA,
                                icon = Icons.Filled.Movie,
                                selected = selectedCategory == CatalogueCategory.NIGERIA,
                                onClick = { onSelectCategory(CatalogueCategory.NIGERIA) },
                                compact = true,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }

                    // Browse any other available genre/category right from the switcher
                    if (availableGenres.isNotEmpty() && !isSignInPrompt) {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                text = "Or jump directly to a genre",
                                style = MaterialTheme.typography.labelLarge,
                                color = MsTextSecondary,
                                fontWeight = FontWeight.SemiBold
                            )
                            LazyRow(
                                contentPadding = PaddingValues(vertical = 2.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                items(availableGenres.take(16), key = { "csg_${it.slug}" }) { genre ->
                                    TvFilterChip(
                                        label = genre.name,
                                        selected = selectedGenreSlug.equals(genre.slug, ignoreCase = true),
                                        onClick = { onSelectGenre(genre.slug) }
                                    )
                                }
                            }
                        }
                    }

                    // Footer: Skip / Cancel action (never mandatory!)
                    Row(
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        TvSecondaryButton(onClick = onDismiss) {
                            Text(
                                text = if (isSignInPrompt) "Skip for Now" else "Cancel",
                                color = MsTextPrimary,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CategoryOptionCard(
    category: CatalogueCategory,
    icon: ImageVector,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    compact: Boolean = false
) {
    val shape = RoundedCornerShape(14.dp)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = modifier
            .tvFocusable(
                onClick = onClick,
                shape = shape,
                focusedScale = 1.03f,
                focusedBorderWidth = 2.5.dp,
                focusedBorderColor = MsTextPrimary,
                unfocusedBorderColor = if (selected) MsRed else MsBorder
            )
            .background(
                if (selected) MsRed.copy(alpha = 0.16f) else MsCardBg,
                shape
            )
            .padding(
                horizontal = 16.dp,
                vertical = if (compact) 12.dp else 16.dp
            )
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(if (compact) 38.dp else 44.dp)
                .clip(RoundedCornerShape(11.dp))
                .background(if (selected) MsRed else MsBgPrimary)
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = MsTextPrimary,
                modifier = Modifier.size(if (compact) 20.dp else 22.dp)
            )
        }
        Column(modifier = Modifier.weight(1f)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(
                    text = category.title,
                    style = MaterialTheme.typography.titleMedium,
                    color = MsTextPrimary,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                if (selected) {
                    Icon(
                        imageVector = Icons.Filled.CheckCircle,
                        contentDescription = "Selected",
                        tint = MsRed,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }
            Spacer(Modifier.height(2.dp))
            Text(
                text = category.subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MsTextSecondary,
                maxLines = if (compact) 1 else 2,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}
