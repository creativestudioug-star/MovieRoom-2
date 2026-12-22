package com.moviestream.app

import com.moviestream.app.data.local.CatalogueCategory
import com.moviestream.app.ui.screens.formatVideoQualityLabel
import com.moviestream.app.ui.tv.TvRemoteAction
import com.moviestream.app.ui.tv.TvRemoteKeyMapper
import com.moviestream.app.ui.tv.TvScreenClass
import com.moviestream.app.ui.tv.calculateTvLayoutMetrics
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TvNavigationAndQualityTest {

    @Test
    fun mediaTransportKeysAlwaysMapRegardlessOfControlsVisibility() {
        assertEquals(
            TvRemoteAction.PLAY_PAUSE,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_MEDIA_PLAY_PAUSE, controlsVisible = true)
        )
        assertEquals(
            TvRemoteAction.PLAY_PAUSE,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_MEDIA_PLAY_PAUSE, controlsVisible = false)
        )
        assertEquals(
            TvRemoteAction.PLAY,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_MEDIA_PLAY, controlsVisible = true)
        )
        assertEquals(
            TvRemoteAction.PAUSE,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_MEDIA_PAUSE, controlsVisible = false)
        )
        assertEquals(
            TvRemoteAction.SEEK_FORWARD,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_MEDIA_FAST_FORWARD, controlsVisible = true)
        )
        assertEquals(
            TvRemoteAction.SEEK_BACKWARD,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_MEDIA_REWIND, controlsVisible = true)
        )
        assertEquals(
            TvRemoteAction.BACK,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_BACK, controlsVisible = false)
        )
    }

    @Test
    fun dpadKeysControlPlaybackWhenOverlayHiddenAndNavigateUiWhenVisible() {
        assertEquals(
            TvRemoteAction.PLAY_PAUSE,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_CENTER, controlsVisible = false)
        )
        assertEquals(
            TvRemoteAction.SEEK_FORWARD,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_RIGHT, controlsVisible = false)
        )
        assertEquals(
            TvRemoteAction.SEEK_BACKWARD,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_LEFT, controlsVisible = false)
        )
        assertEquals(
            TvRemoteAction.SHOW_CONTROLS,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_UP, controlsVisible = false)
        )
        assertEquals(
            TvRemoteAction.SHOW_CONTROLS,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_DOWN, controlsVisible = false)
        )
        assertEquals(
            TvRemoteAction.NONE,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_CENTER, controlsVisible = true)
        )
        assertEquals(
            TvRemoteAction.NONE,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_LEFT, controlsVisible = true)
        )
        assertEquals(
            TvRemoteAction.NONE,
            TvRemoteKeyMapper.mapPlayerKey(TvRemoteKeyMapper.KEYCODE_DPAD_RIGHT, controlsVisible = true)
        )
    }

    @Test
    fun selectKeyHelperRecognizesAllRemoteConfirmButtons() {
        assertTrue(TvRemoteKeyMapper.isSelectKey(TvRemoteKeyMapper.KEYCODE_DPAD_CENTER))
        assertTrue(TvRemoteKeyMapper.isSelectKey(TvRemoteKeyMapper.KEYCODE_ENTER))
        assertTrue(TvRemoteKeyMapper.isSelectKey(TvRemoteKeyMapper.KEYCODE_NUMPAD_ENTER))
        assertFalse(TvRemoteKeyMapper.isSelectKey(TvRemoteKeyMapper.KEYCODE_BACK))
        assertFalse(TvRemoteKeyMapper.isSelectKey(TvRemoteKeyMapper.KEYCODE_DPAD_RIGHT))
    }

    @Test
    fun videoQualityLabelFormatsResolutionAndBitrateCleanly() {
        assertEquals("2160p 4K · 12.5 Mbps", formatVideoQualityLabel(2160, 12_500_000))
        assertEquals("1080p Full HD · 4.8 Mbps", formatVideoQualityLabel(1080, 4_800_000))
        assertEquals("720p HD · 2.2 Mbps", formatVideoQualityLabel(720, 2_200_000))
        assertEquals("480p SD · 850 kbps", formatVideoQualityLabel(480, 850_000))
        assertEquals("360p", formatVideoQualityLabel(360, 0))
        assertEquals("Standard", formatVideoQualityLabel(0, 0))
    }

    @Test
    fun tvLayoutMetricsAdaptAcrossResolutionsAndAspectRatios() {
        // Compact 720p / 4:3 screen
        val compact = calculateTvLayoutMetrics(widthDp = 800, heightDp = 480)
        assertEquals(TvScreenClass.COMPACT, compact.screenClass)
        assertTrue(compact.railWidthDp < 200)
        assertTrue(compact.heroHeightDp < 320)
        assertTrue(compact.posterCardWidthDp in 128..160)
        assertTrue(compact.searchKeyHeightDp <= 34)

        // Standard 1080p Android TV (960x540dp at xhdpi)
        val standard = calculateTvLayoutMetrics(widthDp = 960, heightDp = 540)
        assertEquals(TvScreenClass.STANDARD, standard.screenClass)
        assertTrue(standard.heroHeightDp in 280..360)
        assertTrue(standard.posterCardWidthDp in 132..170)

        // Large 4K / high-dp display
        val large = calculateTvLayoutMetrics(widthDp = 1440, heightDp = 810)
        assertEquals(TvScreenClass.LARGE, large.screenClass)
        assertTrue(large.posterCardWidthDp >= standard.posterCardWidthDp)
        assertTrue(large.heroHeightDp > standard.heroHeightDp)

        // 21:9 Ultrawide display caps max content width to avoid stretching
        val ultrawide = calculateTvLayoutMetrics(widthDp = 2200, heightDp = 920)
        assertEquals(TvScreenClass.ULTRAWIDE, ultrawide.screenClass)
        assertEquals(1680, ultrawide.maxContentWidthDp)
    }

    @Test
    fun catalogueCategorySupportsFlexibleSwitchingAndParsing() {
        assertEquals(CatalogueCategory.TRANSLATED, CatalogueCategory.fromStored(null))
        assertEquals(CatalogueCategory.NON_TRANSLATED, CatalogueCategory.fromStored("non_translated"))
        assertEquals(CatalogueCategory.NIGERIA, CatalogueCategory.fromStored("nigeria"))
        assertEquals(CatalogueCategory.ALL, CatalogueCategory.fromStored("all"))
        assertEquals(CatalogueCategory.NON_TRANSLATED, CatalogueCategory.fromServerPreference("non_translated"))
        assertEquals(CatalogueCategory.TRANSLATED, CatalogueCategory.fromServerPreference("translated"))
        assertEquals(CatalogueCategory.NIGERIA, CatalogueCategory.fromServerPreference("nigeria"))
        assertEquals(CatalogueCategory.NON_TRANSLATED, CatalogueCategory.TRANSLATED.quickToggleTarget())
        assertEquals(CatalogueCategory.TRANSLATED, CatalogueCategory.NON_TRANSLATED.quickToggleTarget())
        assertEquals(CatalogueCategory.ALL, CatalogueCategory.NIGERIA.quickToggleTarget())
        assertEquals(CatalogueCategory.TRANSLATED, CatalogueCategory.ALL.quickToggleTarget())
    }
}
