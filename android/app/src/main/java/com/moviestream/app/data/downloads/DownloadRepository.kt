package com.moviestream.app.data.downloads

import android.Manifest
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import androidx.core.content.ContextCompat
import com.moviestream.app.BuildConfig
import com.moviestream.app.data.local.DeviceIdentityProvider
import com.moviestream.app.data.local.DownloadLocationMode
import com.moviestream.app.data.local.TokenStore
import com.moviestream.app.data.model.LocalDownloadItem
import com.moviestream.app.data.remote.ApiClient
import com.moviestream.app.util.Validators
import java.io.File
import java.io.FileInputStream
import java.util.UUID

data class DownloadDestination(
    val mode: DownloadLocationMode = DownloadLocationMode.DOWNLOADS_PUBLIC,
    val customFolderUri: String? = null,
    val customFolderLabel: String? = null
) {
    val displayLabel: String
        get() = when (mode) {
            DownloadLocationMode.DOWNLOADS_PUBLIC -> DownloadLocationMode.DOWNLOADS_PUBLIC.defaultPathLabel
            DownloadLocationMode.MOVIES_PUBLIC -> DownloadLocationMode.MOVIES_PUBLIC.defaultPathLabel
            DownloadLocationMode.CUSTOM_FOLDER -> customFolderLabel
                ?.takeIf { it.isNotBlank() }
                ?: DownloadLocationMode.DOWNLOADS_PUBLIC.defaultPathLabel
        }
}

/**
 * Manages licensed offline downloads into user-visible device files via Android's DownloadManager
 * and Storage Access Framework (SAF) for custom folders (Internal Storage or SD Card).
 *
 * Every download URL must first be authorized on the Movie Stream backend (active premium required).
 */
class DownloadRepository(
    private val context: Context,
    private val tokenStore: TokenStore,
    private val deviceIdentityProvider: DeviceIdentityProvider? = null
) {
    private val appContext = context.applicationContext
    private val dm: DownloadManager? =
        appContext.getSystemService(Context.DOWNLOAD_SERVICE) as? DownloadManager
    private val downloadLock = Any()

    fun canWritePublicDirectoryDirectly(): Boolean {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ||
            ContextCompat.checkSelfPermission(
                appContext,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            ) == PackageManager.PERMISSION_GRANTED
    }

    fun hasValidCustomFolderPermission(treeUriString: String?): Boolean {
        if (treeUriString.isNullOrBlank()) return false
        val target = runCatching { Uri.parse(treeUriString) }.getOrNull() ?: return false
        return appContext.contentResolver.persistedUriPermissions.any { perm ->
            perm.uri == target && perm.isReadPermission && perm.isWritePermission
        }
    }

    private fun mimeTypeForFilename(filename: String): String {
        return if (filename.endsWith(".mkv", ignoreCase = true)) {
            "video/x-matroska"
        } else {
            "video/mp4"
        }
    }

    private fun stagingFileFor(filename: String): File {
        val dir = File(appContext.getExternalFilesDir(Environment.DIRECTORY_MOVIES), STAGING_SUBDIR)
        if (!dir.exists()) dir.mkdirs()
        return File(dir, filename)
    }

    @Suppress("DEPRECATION")
    private fun publicDeviceFileFor(dirType: String, filename: String): File {
        val base = Environment.getExternalStoragePublicDirectory(dirType)
        val folder = File(base, PUBLIC_SUBDIR)
        return File(folder, filename)
    }

    fun enqueueDownload(
        contentId: String,
        isEpisode: Boolean,
        title: String,
        subtitle: String,
        posterUrl: String,
        downloadUrl: String,
        filename: String,
        expectedSizeBytes: Long = 0L,
        wifiOnly: Boolean = false,
        showCompletionNotification: Boolean = true,
        destination: DownloadDestination = DownloadDestination()
    ): LocalDownloadItem = synchronized(downloadLock) {
        val resolvedUrl = Validators.resolveAbsoluteUrl(downloadUrl, BuildConfig.API_BASE_URL)
            ?: downloadUrl.trim()
        val baseSafe = filename.replace(Regex("[^a-zA-Z0-9._-]"), "_")
            .ifBlank { "movieroom_$contentId.mp4" }
        val safeName = if (
            baseSafe.endsWith(".mp4", ignoreCase = true) ||
            baseSafe.endsWith(".mkv", ignoreCase = true)
        ) {
            baseSafe
        } else {
            "$baseSafe.mp4"
        }
        val mimeType = mimeTypeForFilename(safeName)

        // Resolve effective destination mode (fall back cleanly if custom folder permission was revoked)
        val useCustomFolder = destination.mode == DownloadLocationMode.CUSTOM_FOLDER &&
            hasValidCustomFolderPermission(destination.customFolderUri)
        val effectiveMode = when {
            useCustomFolder -> DownloadLocationMode.CUSTOM_FOLDER
            destination.mode == DownloadLocationMode.MOVIES_PUBLIC -> DownloadLocationMode.MOVIES_PUBLIC
            else -> DownloadLocationMode.DOWNLOADS_PUBLIC
        }

        // Remove any existing download entry and stale partial file for the same contentId
        val previous = tokenStore.getDownloads().filter { it.contentId == contentId }
        previous.forEach { old -> deleteDownloadFilesAndManagerEntry(old) }

        val publicDirReady = canWritePublicDirectoryDirectly()
        val effectiveLocationLabel = when (effectiveMode) {
            DownloadLocationMode.CUSTOM_FOLDER -> destination.displayLabel
            DownloadLocationMode.MOVIES_PUBLIC -> if (publicDirReady) {
                DownloadLocationMode.MOVIES_PUBLIC.defaultPathLabel
            } else {
                APP_FALLBACK_LABEL
            }
            DownloadLocationMode.DOWNLOADS_PUBLIC -> if (publicDirReady) {
                DownloadLocationMode.DOWNLOADS_PUBLIC.defaultPathLabel
            } else {
                APP_FALLBACK_LABEL
            }
        }

        var enqueueError: String? = null
        val dmId = runCatching {
            val request = DownloadManager.Request(Uri.parse(resolvedUrl)).apply {
                setTitle(title)
                setDescription("Movie Stream · Saving to $effectiveLocationLabel")
                setMimeType(mimeType)
                setNotificationVisibility(
                    if (showCompletionNotification) {
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                    } else {
                        DownloadManager.Request.VISIBILITY_VISIBLE
                    }
                )
                when {
                    effectiveMode == DownloadLocationMode.CUSTOM_FOLDER -> {
                        // Download via DownloadManager to staging first, then export into user's SAF folder on completion
                        val staged = stagingFileFor(safeName)
                        if (staged.exists()) staged.delete()
                        setDestinationInExternalFilesDir(
                            appContext,
                            Environment.DIRECTORY_MOVIES,
                            "$STAGING_SUBDIR/$safeName"
                        )
                    }
                    effectiveMode == DownloadLocationMode.MOVIES_PUBLIC && publicDirReady -> {
                        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                            publicDeviceFileFor(Environment.DIRECTORY_MOVIES, safeName).parentFile?.mkdirs()
                        }
                        setDestinationInExternalPublicDir(
                            Environment.DIRECTORY_MOVIES,
                            "$PUBLIC_SUBDIR/$safeName"
                        )
                    }
                    publicDirReady -> {
                        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                            publicDeviceFileFor(Environment.DIRECTORY_DOWNLOADS, safeName).parentFile?.mkdirs()
                        }
                        setDestinationInExternalPublicDir(
                            Environment.DIRECTORY_DOWNLOADS,
                            "$PUBLIC_SUBDIR/$safeName"
                        )
                    }
                    else -> {
                        // API 24-28 without WRITE_EXTERNAL_STORAGE granted yet: fall back cleanly without crashing
                        setDestinationInExternalFilesDir(appContext, Environment.DIRECTORY_MOVIES, safeName)
                    }
                }
                setAllowedOverMetered(!wifiOnly)
                setAllowedOverRoaming(true)
                addRequestHeader("User-Agent", ApiClient.USER_AGENT)
                // Signed /api/download?ticket=... links are self-authenticating; attach Bearer only for our own API host
                val apiHost = runCatching { Uri.parse(BuildConfig.API_BASE_URL).host?.lowercase() }.getOrNull()
                val downloadHost = runCatching { Uri.parse(resolvedUrl).host?.lowercase() }.getOrNull()
                val isOwnApiHost = !apiHost.isNullOrBlank() && apiHost == downloadHost
                if (isOwnApiHost && !resolvedUrl.contains("ticket=")) {
                    tokenStore.accessToken?.let { token ->
                        addRequestHeader("Authorization", "Bearer $token")
                    }
                    deviceIdentityProvider?.getDeviceId()?.takeIf { it.isNotBlank() }?.let { deviceId ->
                        addRequestHeader("X-Device-Id", deviceId)
                    }
                }
            }
            dm?.enqueue(request) ?: -1L
        }.getOrElse { err ->
            enqueueError = err.message ?: "Could not start Android DownloadManager"
            -1L
        }

        val item = LocalDownloadItem(
            id = UUID.randomUUID().toString(),
            contentId = contentId,
            isEpisode = isEpisode,
            title = title,
            subtitle = subtitle,
            posterUrl = posterUrl,
            filename = safeName,
            downloadManagerId = dmId,
            status = if (dmId > 0L) "downloading" else "failed",
            progressPercent = 0,
            totalBytes = expectedSizeBytes.coerceAtLeast(0L),
            failureReason = enqueueError,
            storageLocationLabel = effectiveLocationLabel,
            destinationMode = effectiveMode.name,
            customFolderTreeUri = if (effectiveMode == DownloadLocationMode.CUSTOM_FOLDER) {
                destination.customFolderUri
            } else {
                null
            },
            exportedToCustomFolder = false
        )

        val current = tokenStore.getDownloads().filterNot { it.contentId == contentId }
        tokenStore.saveDownloads(listOf(item) + current)
        return@synchronized item
    }

    private fun describeReason(statusCode: Int, reasonCode: Int): String? {
        return when (statusCode) {
            DownloadManager.STATUS_PAUSED -> when (reasonCode) {
                DownloadManager.PAUSED_QUEUED_FOR_WIFI ->
                    "Waiting for Wi-Fi (disable Wi-Fi Only in Settings to use mobile data)"
                DownloadManager.PAUSED_WAITING_FOR_NETWORK ->
                    "Waiting for internet connection"
                DownloadManager.PAUSED_WAITING_TO_RETRY ->
                    "Connection interrupted — retrying automatically…"
                else -> "Download paused"
            }
            DownloadManager.STATUS_FAILED -> when (reasonCode) {
                DownloadManager.ERROR_INSUFFICIENT_SPACE ->
                    "Not enough storage space on your device"
                DownloadManager.ERROR_HTTP_DATA_ERROR ->
                    "Network connection interrupted during download — tap Retry"
                DownloadManager.ERROR_TOO_MANY_REDIRECTS ->
                    "Too many server redirects — tap Retry"
                DownloadManager.ERROR_CANNOT_RESUME ->
                    "Download could not resume — tap Retry for a fresh link"
                DownloadManager.ERROR_DEVICE_NOT_FOUND ->
                    "External storage unavailable"
                DownloadManager.ERROR_FILE_ALREADY_EXISTS ->
                    "File already exists — delete and retry"
                401, 403, 410 ->
                    "Download link expired or subscription changed (HTTP $reasonCode) — tap Retry"
                in 400..599 ->
                    "Server error (HTTP $reasonCode) — tap Retry"
                else ->
                    "Download failed (code $reasonCode) — tap Retry"
            }
            else -> null
        }
    }

    /**
     * Copies a completed staged download into the user's chosen Storage Access Framework folder
     * (Internal Storage or SD Card) and cleans up the temporary staging file.
     */
    private fun exportStagingFileToCustomFolder(
        item: LocalDownloadItem,
        dmLocalUri: String?
    ): LocalDownloadItem {
        val treeUriStr = item.customFolderTreeUri ?: return item
        val treeUri = runCatching { Uri.parse(treeUriStr) }.getOrNull() ?: return item
        if (!hasValidCustomFolderPermission(treeUriStr)) {
            return item.copy(
                localUri = dmLocalUri ?: item.localUri,
                storageLocationLabel = APP_FALLBACK_LABEL,
                exportedToCustomFolder = true
            )
        }

        val resolver = appContext.contentResolver
        var createdDocUri: Uri? = null
        return runCatching {
            val parentDocId = DocumentsContract.getTreeDocumentId(treeUri)
            val parentDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, parentDocId)
            val mimeType = mimeTypeForFilename(item.filename)
            val docUri = DocumentsContract.createDocument(
                resolver,
                parentDocUri,
                mimeType,
                item.filename
            ) ?: throw IllegalStateException("Could not create file in selected folder")
            createdDocUri = docUri

            val stagingFile = stagingFileFor(item.filename)
            val inputStream = when {
                stagingFile.exists() && stagingFile.length() > 0L -> FileInputStream(stagingFile)
                !dmLocalUri.isNullOrBlank() -> resolver.openInputStream(Uri.parse(dmLocalUri))
                item.downloadManagerId > 0L -> dm?.getUriForDownloadedFile(item.downloadManagerId)
                    ?.let { resolver.openInputStream(it) }
                else -> null
            } ?: throw IllegalStateException("Completed download source file could not be read")

            var bytesCopied = 0L
            inputStream.use { input ->
                val out = resolver.openOutputStream(docUri, "w")
                    ?: throw IllegalStateException("Could not write to selected device folder")
                out.use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        bytesCopied += read
                    }
                    output.flush()
                }
            }

            if (bytesCopied <= 0L) {
                throw IllegalStateException("Exported file was empty")
            }

            // Clean up temporary staging file & DownloadManager entry now that the SAF file is safely stored
            if (item.downloadManagerId > 0L) {
                runCatching { dm?.remove(item.downloadManagerId) }
            }
            if (stagingFile.exists()) {
                runCatching { stagingFile.delete() }
            }

            item.copy(
                status = "completed",
                progressPercent = 100,
                totalBytes = if (bytesCopied > 0L) bytesCopied else item.totalBytes,
                localUri = docUri.toString(),
                downloadManagerId = -1L,
                exportedToCustomFolder = true,
                exportRetryCount = 0,
                failureReason = null
            )
        }.getOrElse { err ->
            // Remove any partial destination file created before the copy failed
            createdDocUri?.let { partialUri ->
                runCatching { DocumentsContract.deleteDocument(resolver, partialUri) }
            }
            val nextRetries = item.exportRetryCount + 1
            item.copy(
                status = "failed",
                progressPercent = 100,
                localUri = dmLocalUri ?: item.localUri,
                exportedToCustomFolder = false,
                exportRetryCount = nextRetries,
                failureReason = err.message
                    ?: "Could not save download to selected folder — tap Retry"
            )
        }
    }

    fun refreshDownloads(): List<LocalDownloadItem> = synchronized(downloadLock) {
        val saved = tokenStore.getDownloads()
        val manager = dm ?: return@synchronized saved
        val updated = saved.map { item ->
            if (item.exportedToCustomFolder && item.status == "completed") {
                return@map item
            }
            if (item.downloadManagerId <= 0L) return@map item
            val query = DownloadManager.Query().setFilterById(item.downloadManagerId)
            var cursor: Cursor? = null
            try {
                cursor = manager.query(query)
                if (cursor != null && cursor.moveToFirst()) {
                    val statusIdx = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS)
                    val reasonIdx = cursor.getColumnIndex(DownloadManager.COLUMN_REASON)
                    val downloadedIdx = cursor.getColumnIndex(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)
                    val totalIdx = cursor.getColumnIndex(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)
                    val uriIdx = cursor.getColumnIndex(DownloadManager.COLUMN_LOCAL_URI)

                    val statusCode = if (statusIdx >= 0) cursor.getInt(statusIdx) else -1
                    val reasonCode = if (reasonIdx >= 0) cursor.getInt(reasonIdx) else 0
                    val downloaded = if (downloadedIdx >= 0) cursor.getLong(downloadedIdx) else 0L
                    val reportedTotal = if (totalIdx >= 0) cursor.getLong(totalIdx) else 0L
                    val statusLabel = when (statusCode) {
                        DownloadManager.STATUS_SUCCESSFUL -> "completed"
                        DownloadManager.STATUS_FAILED -> "failed"
                        DownloadManager.STATUS_PAUSED -> "paused"
                        else -> "downloading"
                    }
                    val total = when {
                        reportedTotal > 0L -> reportedTotal
                        statusLabel == "completed" && downloaded > 0L -> downloaded
                        item.totalBytes > 0L -> maxOf(item.totalBytes, downloaded)
                        else -> downloaded
                    }
                    val cursorUri = if (uriIdx >= 0) cursor.getString(uriIdx) else null
                    val contentUri = if (statusCode == DownloadManager.STATUS_SUCCESSFUL) {
                        runCatching { manager.getUriForDownloadedFile(item.downloadManagerId)?.toString() }
                            .getOrNull()
                    } else {
                        null
                    }
                    val resolvedLocalUri = contentUri ?: cursorUri ?: item.localUri

                    val pct = when {
                        statusLabel == "completed" -> 100
                        reportedTotal > 0L -> ((downloaded * 100L) / reportedTotal).toInt().coerceIn(0, 99)
                        item.totalBytes > 0L -> ((downloaded * 100L) / item.totalBytes).toInt().coerceIn(0, 99)
                        downloaded > 0L -> ((downloaded / (1024L * 1024L)).toInt()).coerceIn(5, 95)
                        else -> item.progressPercent
                    }
                    val updatedItem = item.copy(
                        status = statusLabel,
                        progressPercent = pct,
                        totalBytes = total,
                        localUri = resolvedLocalUri,
                        failureReason = describeReason(statusCode, reasonCode)
                    )

                    if (
                        statusLabel == "completed" &&
                        updatedItem.destinationMode == DownloadLocationMode.CUSTOM_FOLDER.name &&
                        !updatedItem.exportedToCustomFolder &&
                        !updatedItem.customFolderTreeUri.isNullOrBlank()
                    ) {
                        if (updatedItem.exportRetryCount < MAX_EXPORT_RETRIES) {
                            exportStagingFileToCustomFolder(updatedItem, resolvedLocalUri)
                        } else {
                            updatedItem.copy(
                                status = "failed",
                                failureReason = updatedItem.failureReason
                                    ?: "Could not export download after $MAX_EXPORT_RETRIES attempts — tap Retry"
                            )
                        }
                    } else {
                        updatedItem
                    }
                } else {
                    // Entry vanished from system DownloadManager — verify whether local file still exists
                    if (item.status == "completed" && verifyLocalFileForItem(item)) {
                        item
                    } else if (item.status == "downloading" || item.status == "paused") {
                        item.copy(
                            status = "failed",
                            failureReason = "Download was cancelled or removed — tap Retry"
                        )
                    } else {
                        item
                    }
                }
            } catch (_: Exception) {
                item
            } finally {
                cursor?.close()
            }
        }
        tokenStore.saveDownloads(updated)
        return@synchronized updated
    }

    private fun deleteDownloadFilesAndManagerEntry(item: LocalDownloadItem) {
        if (item.downloadManagerId > 0L) {
            runCatching { dm?.remove(item.downloadManagerId) }
        }
        val savedUri = item.localUri
        if (!savedUri.isNullOrBlank() && savedUri.startsWith("content://")) {
            runCatching {
                DocumentsContract.deleteDocument(appContext.contentResolver, Uri.parse(savedUri))
            }
        }
        runCatching {
            val staged = stagingFileFor(item.filename)
            if (staged.exists()) staged.delete()
        }
        runCatching {
            val legacyFile = File(appContext.getExternalFilesDir(Environment.DIRECTORY_MOVIES), item.filename)
            if (legacyFile.exists()) legacyFile.delete()
        }
        runCatching {
            val dlFile = publicDeviceFileFor(Environment.DIRECTORY_DOWNLOADS, item.filename)
            if (dlFile.exists()) dlFile.delete()
        }
        runCatching {
            val mvFile = publicDeviceFileFor(Environment.DIRECTORY_MOVIES, item.filename)
            if (mvFile.exists()) mvFile.delete()
        }
    }

    fun removeDownload(item: LocalDownloadItem): List<LocalDownloadItem> = synchronized(downloadLock) {
        deleteDownloadFilesAndManagerEntry(item)
        val remaining = tokenStore.getDownloads().filterNot { it.id == item.id }
        tokenStore.saveDownloads(remaining)
        return@synchronized remaining
    }

    private fun isReadableContentUri(uriString: String): Boolean {
        return runCatching {
            val uri = Uri.parse(uriString)
            appContext.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                afd.length != 0L
            } ?: false
        }.getOrDefault(false)
    }

    private fun resolveExistingLocalUriForItem(item: LocalDownloadItem): String? {
        val savedUri = item.localUri?.takeIf { it.isNotBlank() }
        if (savedUri != null) {
            when {
                savedUri.startsWith("content://") -> {
                    if (isReadableContentUri(savedUri)) return savedUri
                }
                savedUri.startsWith("file://") -> {
                    val path = Uri.parse(savedUri).path
                    if (!path.isNullOrBlank() && File(path).let { it.exists() && it.length() > 0L }) {
                        return savedUri
                    }
                }
            }
        }

        if (item.downloadManagerId > 0L) {
            val dmUri = runCatching {
                dm?.getUriForDownloadedFile(item.downloadManagerId)?.toString()
            }.getOrNull()
            if (!dmUri.isNullOrBlank() && isReadableContentUri(dmUri)) {
                return dmUri
            }
        }

        val candidates = listOf(
            publicDeviceFileFor(Environment.DIRECTORY_DOWNLOADS, item.filename),
            publicDeviceFileFor(Environment.DIRECTORY_MOVIES, item.filename),
            @Suppress("DEPRECATION") File(File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), LEGACY_PUBLIC_SUBDIR), item.filename),
            @Suppress("DEPRECATION") File(File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES), LEGACY_PUBLIC_SUBDIR), item.filename),
            stagingFileFor(item.filename),
            File(appContext.getExternalFilesDir(Environment.DIRECTORY_MOVIES), item.filename)
        )
        for (file in candidates) {
            if (file.exists() && file.length() > 0L) {
                return Uri.fromFile(file).toString()
            }
        }
        return null
    }

    /**
     * Verifies that the downloaded video file actually exists on device storage and is non-empty
     * before handing a local URI to ExoPlayer for offline playback.
     */
    fun findCompletedLocalUri(contentId: String): String? {
        if (tokenStore.currentUserId.isNullOrBlank()) return null
        val match = refreshDownloads().firstOrNull {
            it.contentId == contentId && it.status == "completed"
        } ?: return null
        return resolveExistingLocalUriForItem(match)
    }

    fun verifyLocalFileForItem(item: LocalDownloadItem): Boolean {
        return resolveExistingLocalUriForItem(item) != null
    }

    /**
     * Builds an Intent to open a completed video file directly in the device's Files/Video player app.
     */
    fun buildOpenExternalVideoIntent(item: LocalDownloadItem): Intent? {
        val uriString = resolveExistingLocalUriForItem(item) ?: return null
        if (!uriString.startsWith("content://")) {
            return buildOpenDownloadsFolderIntent()
        }
        val uri = Uri.parse(uriString)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeTypeForFilename(item.filename))
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    fun buildOpenDownloadsFolderIntent(): Intent {
        return Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    companion object {
        const val PUBLIC_SUBDIR = "MovieStream"
        private const val LEGACY_PUBLIC_SUBDIR = "MovieRoom"
        private const val STAGING_SUBDIR = "staging"
        private const val APP_FALLBACK_LABEL = "App Movies folder"
        private const val MAX_EXPORT_RETRIES = 3
    }
}
