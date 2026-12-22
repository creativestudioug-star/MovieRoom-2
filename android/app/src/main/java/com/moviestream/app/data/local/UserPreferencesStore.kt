package com.moviestream.app.data.local

import android.content.Context
import android.net.Uri
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.io.IOException

private val Context.userPrefsDataStore: DataStore<Preferences> by preferencesDataStore(
    name = "movieroom_user_preferences"
)

/**
 * User-selectable device file storage destination for Movie Stream offline downloads.
 * All options save videos directly to user-accessible device files rather than hidden app storage.
 */
enum class DownloadLocationMode(
    val title: String,
    val defaultPathLabel: String
) {
    DOWNLOADS_PUBLIC(
        title = "Device Downloads",
        defaultPathLabel = "Downloads/MovieStream"
    ),
    MOVIES_PUBLIC(
        title = "Device Movies",
        defaultPathLabel = "Movies/MovieStream"
    ),
    CUSTOM_FOLDER(
        title = "Custom Folder",
        defaultPathLabel = "Custom device folder"
    );

    companion object {
        fun fromStored(value: String?): DownloadLocationMode {
            return entries.firstOrNull { it.name.equals(value, ignoreCase = true) }
                ?: DOWNLOADS_PUBLIC
        }
    }
}

enum class CatalogueCategory(
    val apiValue: String,
    val title: String,
    val shortLabel: String,
    val subtitle: String
) {
    ALL(
        apiValue = "all",
        title = "All Categories",
        shortLabel = "All",
        subtitle = "All movies & series — SoftWatch Translated, YoCinema Originals & Nollywood"
    ),
    TRANSLATED(
        apiValue = "translated",
        title = "Translated Movies",
        shortLabel = "Translated",
        subtitle = "Luganda & VJ-translated movies and TV series"
    ),
    NON_TRANSLATED(
        apiValue = "non_translated",
        title = "Non-Translated Movies",
        shortLabel = "Non-Translated",
        subtitle = "Original-language international movies, TV series & Anime"
    ),
    NIGERIA(
        apiValue = "nigeria",
        title = "Nigerian / Nollywood",
        shortLabel = "Nollywood",
        subtitle = "Nigerian cinema & Nollywood movies and TV series"
    );

    fun quickToggleTarget(): CatalogueCategory = when (this) {
        TRANSLATED -> NON_TRANSLATED
        NON_TRANSLATED -> TRANSLATED
        NIGERIA -> ALL
        ALL -> TRANSLATED
    }

    companion object {
        fun fromStored(value: String?): CatalogueCategory {
            val clean = value?.trim()?.lowercase().orEmpty()
            return entries.firstOrNull {
                it.apiValue == clean || it.name.equals(clean, ignoreCase = true)
            } ?: TRANSLATED
        }

        fun fromServerPreference(value: String?): CatalogueCategory? {
            return when (value?.trim()?.lowercase()) {
                "all" -> ALL
                "translated" -> TRANSLATED
                "non_translated" -> NON_TRANSLATED
                "nigeria", "nollywood" -> NIGERIA
                else -> null
            }
        }
    }
}

data class UserPreferences(
    val wifiOnlyDownloads: Boolean = false,
    val autoPlayNextEpisode: Boolean = true,
    val preferredQuality: String = "Auto (HD)",
    val downloadNotificationsEnabled: Boolean = true,
    val downloadLocationMode: DownloadLocationMode = DownloadLocationMode.DOWNLOADS_PUBLIC,
    val customDownloadFolderUri: String? = null,
    val customDownloadFolderLabel: String? = null,
    val selectedCatalogue: CatalogueCategory = CatalogueCategory.TRANSLATED,
    val hasSeenCategoryPrompt: Boolean = false
) {
    val activeDownloadLocationLabel: String
        get() = when (downloadLocationMode) {
            DownloadLocationMode.DOWNLOADS_PUBLIC -> DownloadLocationMode.DOWNLOADS_PUBLIC.defaultPathLabel
            DownloadLocationMode.MOVIES_PUBLIC -> DownloadLocationMode.MOVIES_PUBLIC.defaultPathLabel
            DownloadLocationMode.CUSTOM_FOLDER -> customDownloadFolderLabel
                ?.takeIf { it.isNotBlank() }
                ?: DownloadLocationMode.DOWNLOADS_PUBLIC.defaultPathLabel
        }
}

/**
 * Jetpack DataStore Preferences repository for non-sensitive Movie Stream user settings.
 * Sensitive JWT session tokens remain strictly inside hardware-backed EncryptedSharedPreferences.
 */
class UserPreferencesStore(context: Context) {

    private val dataStore = context.applicationContext.userPrefsDataStore

    val preferencesFlow: Flow<UserPreferences> = dataStore.data
        .catch { err ->
            if (err is IOException) emit(emptyPreferences()) else throw err
        }
        .map { prefs ->
            val storedMode = DownloadLocationMode.fromStored(prefs[KEY_DOWNLOAD_LOCATION_MODE])
            val customUri = prefs[KEY_CUSTOM_DOWNLOAD_URI]?.takeIf { it.isNotBlank() }
            val customLabel = prefs[KEY_CUSTOM_DOWNLOAD_LABEL]?.takeIf { it.isNotBlank() }
            val effectiveMode = if (storedMode == DownloadLocationMode.CUSTOM_FOLDER && customUri == null) {
                DownloadLocationMode.DOWNLOADS_PUBLIC
            } else {
                storedMode
            }
            UserPreferences(
                wifiOnlyDownloads = prefs[KEY_WIFI_ONLY] ?: false,
                autoPlayNextEpisode = prefs[KEY_AUTOPLAY_NEXT] ?: true,
                preferredQuality = prefs[KEY_QUALITY] ?: "Auto (HD)",
                downloadNotificationsEnabled = prefs[KEY_DOWNLOAD_NOTIFS] ?: true,
                downloadLocationMode = effectiveMode,
                customDownloadFolderUri = customUri,
                customDownloadFolderLabel = customLabel,
                selectedCatalogue = CatalogueCategory.fromStored(prefs[KEY_SELECTED_CATALOGUE]),
                hasSeenCategoryPrompt = prefs[KEY_SEEN_CATEGORY_PROMPT] ?: false
            )
        }

    suspend fun getSnapshot(): UserPreferences = preferencesFlow.first()

    suspend fun setWifiOnlyDownloads(enabled: Boolean) {
        dataStore.edit { it[KEY_WIFI_ONLY] = enabled }
    }

    suspend fun setAutoPlayNextEpisode(enabled: Boolean) {
        dataStore.edit { it[KEY_AUTOPLAY_NEXT] = enabled }
    }

    suspend fun setPreferredQuality(quality: String) {
        dataStore.edit { it[KEY_QUALITY] = quality }
    }

    suspend fun setDownloadNotificationsEnabled(enabled: Boolean) {
        dataStore.edit { it[KEY_DOWNLOAD_NOTIFS] = enabled }
    }

    suspend fun setDownloadLocationMode(mode: DownloadLocationMode) {
        dataStore.edit { it[KEY_DOWNLOAD_LOCATION_MODE] = mode.name }
    }

    suspend fun setCustomDownloadFolder(treeUri: String, displayLabel: String) {
        dataStore.edit {
            it[KEY_DOWNLOAD_LOCATION_MODE] = DownloadLocationMode.CUSTOM_FOLDER.name
            it[KEY_CUSTOM_DOWNLOAD_URI] = treeUri
            it[KEY_CUSTOM_DOWNLOAD_LABEL] = displayLabel
        }
    }

    suspend fun setSelectedCatalogue(category: CatalogueCategory) {
        dataStore.edit {
            it[KEY_SELECTED_CATALOGUE] = category.apiValue
            it[KEY_SEEN_CATEGORY_PROMPT] = true
        }
    }

    suspend fun markCategoryPromptSeen() {
        dataStore.edit { it[KEY_SEEN_CATEGORY_PROMPT] = true }
    }

    companion object {
        private val KEY_WIFI_ONLY = booleanPreferencesKey("wifi_only_downloads")
        private val KEY_AUTOPLAY_NEXT = booleanPreferencesKey("autoplay_next_episode")
        private val KEY_QUALITY = stringPreferencesKey("preferred_video_quality")
        private val KEY_DOWNLOAD_NOTIFS = booleanPreferencesKey("download_notifications_enabled")
        private val KEY_DOWNLOAD_LOCATION_MODE = stringPreferencesKey("download_location_mode")
        private val KEY_CUSTOM_DOWNLOAD_URI = stringPreferencesKey("custom_download_folder_uri")
        private val KEY_CUSTOM_DOWNLOAD_LABEL = stringPreferencesKey("custom_download_folder_label")
        private val KEY_SELECTED_CATALOGUE = stringPreferencesKey("selected_catalogue_category")
        private val KEY_SEEN_CATEGORY_PROMPT = booleanPreferencesKey("seen_category_prompt")

        /**
         * Formats an Android Storage Access Framework tree URI (e.g. `primary:Movies/MyFilms` or
         * `1A2B-3C4D:Videos`) into a clean human-readable device folder label.
         */
        fun describeSafTreeUri(treeUri: Uri): String {
            val rawLast = treeUri.lastPathSegment.orEmpty()
            if (rawLast.isBlank()) return "Custom folder"
            val decoded = Uri.decode(rawLast)
            return when {
                decoded.startsWith("primary:", ignoreCase = true) -> {
                    val sub = decoded.substringAfter(":").trim('/')
                    if (sub.isBlank()) "Internal Storage" else "Internal Storage/$sub"
                }
                decoded.contains(":") -> {
                    val volume = decoded.substringBefore(":")
                    val sub = decoded.substringAfter(":").trim('/')
                    val prefix = if (volume.equals("home", ignoreCase = true)) {
                        "Documents"
                    } else {
                        "SD Card ($volume)"
                    }
                    if (sub.isBlank()) prefix else "$prefix/$sub"
                }
                else -> decoded.trim('/')
            }
        }
    }
}
