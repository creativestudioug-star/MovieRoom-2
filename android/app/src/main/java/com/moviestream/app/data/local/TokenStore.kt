package com.moviestream.app.data.local

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.moviestream.app.data.model.LocalDownloadItem

/**
 * Hardware-backed EncryptedSharedPreferences storage for JWT authentication tokens and
 * local download metadata. Never stores subscription privileges locally as authoritative
 * (subscription & viewing access are always verified on the Movie Room backend).
 */
class TokenStore(context: Context) {

    private val appContext: Context = context.applicationContext
    private val gson by lazy { Gson() }

    /**
     * Lazily initialized so Keystore / EncryptedSharedPreferences setup never blocks
     * MainActivity.onCreate() on low-end Android TV devices. Warmed up on Dispatchers.IO
     * during bootstrap.
     */
    private val prefs: SharedPreferences by lazy(LazyThreadSafetyMode.SYNCHRONIZED) {
        // Remove any legacy plaintext fallback preferences file if present
        runCatching { appContext.deleteSharedPreferences(LEGACY_FALLBACK_PREFS_NAME) }
        createEncryptedPrefs() ?: run {
            // Encrypted store may be corrupted after backup/restore or Keystore rotation: reset once and retry
            runCatching { appContext.deleteSharedPreferences(ENCRYPTED_PREFS_NAME) }
            createEncryptedPrefs() ?: InMemorySharedPreferences()
        }
    }

    private fun createEncryptedPrefs(): SharedPreferences? = runCatching {
        val masterKey = MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            appContext,
            ENCRYPTED_PREFS_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }.getOrNull()

    @Volatile
    private var tokensHydrated = false

    @Volatile
    private var cachedAccessToken: String? = null

    @Volatile
    private var cachedRefreshToken: String? = null

    @Volatile
    private var cachedUserId: String? = null

    private fun ensureTokensHydrated() {
        if (tokensHydrated) return
        synchronized(this) {
            if (tokensHydrated) return
            cachedAccessToken = prefs.getString(KEY_ACCESS_TOKEN, null)
            cachedRefreshToken = prefs.getString(KEY_REFRESH_TOKEN, null)
            cachedUserId = prefs.getString(KEY_CURRENT_USER_ID, null)
            tokensHydrated = true
        }
    }

    /** Call from Dispatchers.IO during startup to hydrate tokens without blocking UI thread. */
    fun warmUp() {
        ensureTokensHydrated()
    }

    var accessToken: String?
        get() {
            ensureTokensHydrated()
            return cachedAccessToken
        }
        set(value) {
            ensureTokensHydrated()
            cachedAccessToken = value
            prefs.edit().putString(KEY_ACCESS_TOKEN, value).apply()
        }

    var refreshToken: String?
        get() {
            ensureTokensHydrated()
            return cachedRefreshToken
        }
        set(value) {
            ensureTokensHydrated()
            cachedRefreshToken = value
            prefs.edit().putString(KEY_REFRESH_TOKEN, value).apply()
        }

    fun saveSession(access: String, refresh: String) {
        cachedAccessToken = access
        cachedRefreshToken = refresh
        tokensHydrated = true
        prefs.edit()
            .putString(KEY_ACCESS_TOKEN, access)
            .putString(KEY_REFRESH_TOKEN, refresh)
            .apply()
    }

    var currentUserId: String?
        get() {
            ensureTokensHydrated()
            return cachedUserId
        }
        set(value) {
            ensureTokensHydrated()
            val cleaned = value?.trim()?.takeIf { it.isNotBlank() }
            cachedUserId = cleaned
            val editor = prefs.edit()
            if (cleaned != null) {
                editor.putString(KEY_CURRENT_USER_ID, cleaned)
            } else {
                editor.remove(KEY_CURRENT_USER_ID)
            }
            editor.apply()
        }

    fun clearSession() {
        cachedAccessToken = null
        cachedRefreshToken = null
        cachedUserId = null
        tokensHydrated = true
        prefs.edit()
            .remove(KEY_ACCESS_TOKEN)
            .remove(KEY_REFRESH_TOKEN)
            .remove(KEY_CURRENT_USER_ID)
            .apply()
    }

    fun hasSession(): Boolean = !accessToken.isNullOrBlank()

    private fun downloadsKeyForUser(userId: String?): String? {
        val cleaned = userId?.trim()?.takeIf { it.isNotBlank() } ?: return null
        return "${KEY_DOWNLOADS_PREFIX}$cleaned"
    }

    fun getDownloads(userId: String? = currentUserId): List<LocalDownloadItem> {
        val key = downloadsKeyForUser(userId) ?: return emptyList()
        val raw = prefs.getString(key, null) ?: return emptyList()
        return runCatching {
            val type = object : TypeToken<List<LocalDownloadItem>>() {}.type
            gson.fromJson<List<LocalDownloadItem>>(raw, type) ?: emptyList()
        }.getOrDefault(emptyList())
    }

    fun saveDownloads(items: List<LocalDownloadItem>, userId: String? = currentUserId) {
        val key = downloadsKeyForUser(userId) ?: return
        prefs.edit().putString(key, gson.toJson(items)).apply()
    }

    companion object {
        private const val ENCRYPTED_PREFS_NAME = "moviestream_secure_prefs"
        private const val LEGACY_FALLBACK_PREFS_NAME = "moviestream_fallback_prefs"
        private const val KEY_ACCESS_TOKEN = "access_token"
        private const val KEY_REFRESH_TOKEN = "refresh_token"
        private const val KEY_CURRENT_USER_ID = "current_user_id"
        private const val KEY_DOWNLOADS_PREFIX = "local_downloads_user_"
    }
}

private class InMemorySharedPreferences : SharedPreferences {
    private val map = java.util.concurrent.ConcurrentHashMap<String, Any>()
    private val listeners = java.util.concurrent.CopyOnWriteArraySet<SharedPreferences.OnSharedPreferenceChangeListener>()

    override fun getAll(): MutableMap<String, *> = HashMap(map)
    override fun getString(key: String?, defValue: String?): String? =
        (key?.let { map[it] } as? String) ?: defValue
    @Suppress("UNCHECKED_CAST")
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
        (key?.let { map[it] } as? Set<String>)?.toMutableSet() ?: defValues
    override fun getInt(key: String?, defValue: Int): Int =
        (key?.let { map[it] } as? Int) ?: defValue
    override fun getLong(key: String?, defValue: Long): Long =
        (key?.let { map[it] } as? Long) ?: defValue
    override fun getFloat(key: String?, defValue: Float): Float =
        (key?.let { map[it] } as? Float) ?: defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean =
        (key?.let { map[it] } as? Boolean) ?: defValue
    override fun contains(key: String?): Boolean = key != null && map.containsKey(key)
    override fun edit(): SharedPreferences.Editor = InMemoryEditor()
    override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {
        if (listener != null) listeners.add(listener)
    }
    override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {
        if (listener != null) listeners.remove(listener)
    }

    private inner class InMemoryEditor : SharedPreferences.Editor {
        private val pending = LinkedHashMap<String, Any?>()
        private var clearRequested = false

        override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }
        override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = values?.toSet()
        }
        override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }
        override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }
        override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }
        override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = value
        }
        override fun remove(key: String?): SharedPreferences.Editor = apply {
            if (key != null) pending[key] = null
        }
        override fun clear(): SharedPreferences.Editor = apply { clearRequested = true }

        override fun commit(): Boolean {
            apply()
            return true
        }

        override fun apply() {
            val changed = mutableListOf<String>()
            if (clearRequested) {
                changed.addAll(map.keys)
                map.clear()
                clearRequested = false
            }
            for ((k, v) in pending) {
                if (v == null) map.remove(k) else map[k] = v
                changed.add(k)
            }
            pending.clear()
            for (k in changed) {
                for (l in listeners) l.onSharedPreferenceChanged(this@InMemorySharedPreferences, k)
            }
        }
    }
}
