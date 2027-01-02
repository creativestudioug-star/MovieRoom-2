package com.moviestream.app.di

import android.app.Application
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.moviestream.app.data.downloads.DownloadRepository
import com.moviestream.app.data.local.DeviceIdentityProvider
import com.moviestream.app.data.local.MovieStreamLocalDb
import com.moviestream.app.data.local.TokenStore
import com.moviestream.app.data.local.UserPreferencesStore
import com.moviestream.app.data.media.VideoSegmentCache
import com.moviestream.app.data.remote.ApiClient
import com.moviestream.app.data.repository.MovieStreamRepository
import com.moviestream.app.ui.viewmodel.AppViewModel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow

/**
 * Application-scoped dependency container providing single instances of storage,
 * networking, repositories, and ViewModel factories with clean separation of concerns.
 */
class AppContainer(private val application: Application) {

    private val tokenStoreLazy = lazy { TokenStore(application) }
    val tokenStore: TokenStore by tokenStoreLazy

    val deviceIdentityProvider: DeviceIdentityProvider by lazy { DeviceIdentityProvider(application) }

    private val userPreferencesStoreLazy = lazy { UserPreferencesStore(application) }
    val userPreferencesStore: UserPreferencesStore by userPreferencesStoreLazy

    val localDb: MovieStreamLocalDb by lazy { MovieStreamLocalDb(application) }

    private val _deviceRevokedEvents = MutableSharedFlow<String>(extraBufferCapacity = 2)
    val deviceRevokedEvents = _deviceRevokedEvents.asSharedFlow()

    private val apiClientLazy = lazy {
        ApiClient(
            context = application,
            tokenStore = tokenStore,
            deviceIdentityProvider = deviceIdentityProvider,
            onDeviceRevoked = { message ->
                _deviceRevokedEvents.tryEmit(message)
            }
        )
    }
    val apiClient: ApiClient by apiClientLazy

    private val repositoryLazy = lazy {
        MovieStreamRepository(
            api = apiClient.api,
            tokenStore = tokenStore,
            localDb = localDb,
            deviceIdentityProvider = deviceIdentityProvider,
            clearHttpCache = { apiClient.clearHttpCache() }
        )
    }
    val repository: MovieStreamRepository by repositoryLazy

    private val downloadRepositoryLazy = lazy {
        DownloadRepository(application, tokenStore, deviceIdentityProvider)
    }
    val downloadRepository: DownloadRepository by downloadRepositoryLazy

    private val videoSegmentCacheLazy = lazy {
        VideoSegmentCache(application)
    }
    val videoSegmentCache: VideoSegmentCache by videoSegmentCacheLazy

    private val mediaOkHttpClientLazy = lazy {
        apiClient.mediaOkHttpClient
    }

    /**
     * Releases in-memory LRU caches without initializing subsystems that haven't been used yet.
     */
    fun trimMemory(aggressive: Boolean) {
        if (repositoryLazy.isInitialized()) {
            repository.trimMemoryCaches(aggressive = aggressive)
        }
    }

    val appViewModelFactory: ViewModelProvider.Factory by lazy {
        object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T {
                if (modelClass.isAssignableFrom(AppViewModel::class.java)) {
                    return AppViewModel(
                        application = application,
                        repositoryLazy = repositoryLazy,
                        downloadRepositoryLazy = downloadRepositoryLazy,
                        tokenStoreLazy = tokenStoreLazy,
                        preferencesStoreLazy = userPreferencesStoreLazy,
                        mediaOkHttpClientLazy = mediaOkHttpClientLazy,
                        videoSegmentCacheLazy = videoSegmentCacheLazy,
                        deviceRevokedEvents = deviceRevokedEvents
                    ) as T
                }
                throw IllegalArgumentException("Unknown ViewModel class: ${modelClass.name}")
            }
        }
    }
}
