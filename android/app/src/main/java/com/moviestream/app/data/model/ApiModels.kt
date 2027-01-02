package com.moviestream.app.data.model

import com.google.gson.annotations.SerializedName

data class HealthResponse(
    val ok: Boolean = false,
    val status: String = "",
    val timestamp: String? = null
)

data class AppUpdateResponse(
    val available: Boolean = false,
    val updateAvailable: Boolean = false,
    val packageName: String = "com.moviestream.app",
    val appName: String = "Movie Stream",
    val versionName: String? = null,
    val versionCode: Int = 0,
    val releaseDate: String? = null,
    val apkFileSize: Long = 0L,
    val apkFileSizeFormatted: String? = null,
    val releaseNotes: String = "",
    val installationInstructions: String = "",
    val downloadUrl: String? = null,
    val downloadPageUrl: String? = null,
    val updatedAt: String? = null
)

data class AuthRequest(
    val action: String,
    val identifier: String? = null,
    val email: String? = null,
    val phone: String? = null,
    val password: String? = null,
    val fullName: String? = null,
    val referralCode: String? = null,
    val whatsappOptIn: Boolean? = null,
    val acceptedTerms: Boolean? = null,
    val refreshToken: String? = null,
    val currentPassword: String? = null,
    val newPassword: String? = null,
    val deviceId: String? = null,
    val deviceName: String? = null,
    val deviceType: String? = null
)

data class AuthResponse(
    val ok: Boolean = false,
    val accessToken: String = "",
    val refreshToken: String = "",
    val needsEmailConfirmation: Boolean = false,
    val message: String? = null,
    val error: String? = null,
    val code: String? = null
)

data class GenreDto(
    val id: String = "",
    val name: String = "",
    val slug: String = "",
    val count: Int = 0
)

data class CategoryDto(
    val id: String = "",
    val name: String = "",
    val slug: String = "",
    val description: String = "",
    val count: Int = 0
)

data class VjFacetDto(
    val name: String = "",
    val movieCount: Int = 0,
    val seriesCount: Int = 0,
    val totalCount: Int = 0
)

data class YearFacetDto(
    val year: Int = 0,
    val movieCount: Int = 0,
    val seriesCount: Int = 0,
    val totalCount: Int = 0
)

data class GenreSectionDto(
    val id: String = "",
    val name: String = "",
    val slug: String = "",
    val count: Int = 0,
    val movies: List<MovieDto> = emptyList()
)

data class MovieDto(
    val id: String = "",
    val slug: String = "",
    val title: String = "",
    val description: String = "",
    @SerializedName("release_year") val releaseYear: Int = 0,
    @SerializedName("duration_minutes") val durationMinutes: Int = 0,
    @SerializedName("age_rating") val ageRating: String = "",
    val rating: Double = 0.0,
    @SerializedName("vj_name") val vjName: String = "",
    @SerializedName("cast_members") val castMembers: List<String> = emptyList(),
    val director: String = "",
    val country: String = "",
    @SerializedName("poster_url") val posterUrl: String = "",
    @SerializedName("backdrop_url") val backdropUrl: String = "",
    @SerializedName("trailer_url") val trailerUrl: String = "",
    val qualities: List<String> = emptyList(),
    @SerializedName("is_featured") val isFeatured: Boolean = false,
    @SerializedName("view_count") val viewCount: Int = 0,
    val genres: List<GenreDto> = emptyList(),
    val categories: List<CategoryDto> = emptyList(),
    val dubs: List<DubOptionDto> = emptyList(),
    @SerializedName("stills_url") val stillsUrl: String = "",
    @SerializedName("yocinema_id") val yocinemaId: String? = null,
    @SerializedName("created_at") val createdAt: String = ""
)

data class DubOptionDto(
    val lanName: String = "",
    val lanCode: String = "",
    val detailPath: String = "",
    val slug: String = ""
)

data class EpisodeDto(
    val id: String = "",
    @SerializedName("series_id") val seriesId: String = "",
    @SerializedName("season_number") val seasonNumber: Int = 1,
    @SerializedName("episode_number") val episodeNumber: Int = 1,
    val title: String = "",
    val description: String = "",
    @SerializedName("duration_minutes") val durationMinutes: Int = 0,
    @SerializedName("thumbnail_url") val thumbnailUrl: String = ""
)

data class SeriesDto(
    val id: String = "",
    val slug: String = "",
    val title: String = "",
    val description: String = "",
    @SerializedName("release_year") val releaseYear: Int = 0,
    @SerializedName("age_rating") val ageRating: String = "",
    val rating: Double = 0.0,
    val genre: String = "",
    @SerializedName("vj_name") val vjName: String = "",
    @SerializedName("episode_count") val episodeCount: Int = 0,
    @SerializedName("cast_members") val castMembers: List<String> = emptyList(),
    @SerializedName("poster_url") val posterUrl: String = "",
    @SerializedName("backdrop_url") val backdropUrl: String = "",
    @SerializedName("trailer_url") val trailerUrl: String = "",
    @SerializedName("is_featured") val isFeatured: Boolean = false,
    val episodes: List<EpisodeDto> = emptyList(),
    val dubs: List<DubOptionDto> = emptyList()
)

data class SubscriptionPlanDto(
    val id: String = "",
    val code: String = "",
    val name: String = "",
    val description: String = "",
    @SerializedName("price_ugx") val priceUgx: Int = 0,
    @SerializedName("duration_days") val durationDays: Int = 0,
    @SerializedName("is_recommended") val isRecommended: Boolean = false,
    val features: List<String> = emptyList()
)

data class CatalogResponse(
    val movies: List<MovieDto> = emptyList(),
    val series: List<SeriesDto> = emptyList(),
    val genres: List<GenreDto> = emptyList(),
    val categories: List<CategoryDto> = emptyList(),
    val vjs: List<VjFacetDto> = emptyList(),
    val years: List<YearFacetDto> = emptyList(),
    val genreSections: List<GenreSectionDto> = emptyList(),
    val plans: List<SubscriptionPlanDto> = emptyList(),
    val totalMovies: Int = 0,
    val totalSeries: Int = 0,
    val hasMoreMovies: Boolean = false,
    val hasMoreSeries: Boolean = false,
    val page: Int = 1,
    val limit: Int = 24
)

data class MovieDetailResponse(
    val movie: MovieDto? = null,
    val error: String? = null
)

data class SeriesDetailResponse(
    val series: SeriesDto? = null,
    val error: String? = null
)

data class ProfileDto(
    val id: String = "",
    val email: String = "",
    @SerializedName("full_name") val fullName: String = "",
    val phone: String = "",
    @SerializedName("avatar_url") val avatarUrl: String? = null,
    @SerializedName("content_preference") val contentPreference: String? = null
)

data class ViewingAccessStatusDto(
    val hasUnlimitedAccess: Boolean = false,
    val reason: String = "none",
    val accessType: String = "none",
    val accountState: String = "free",
    val planName: String? = null,
    val promoCode: String? = null,
    val expiresAt: String? = null,
    val cancelledAt: String? = null,
    val previewRemaining: Int? = null,
    val previewLimitSeconds: Int = 120
)

data class PromotionalAccessDto(
    val redemptionId: String = "",
    val promoCode: String = "",
    val benefitType: String = "free_premium",
    val accessDurationDays: Int = 0,
    val redeemedAt: String = "",
    val startsAt: String = "",
    val expiresAt: String = "",
    val status: String = "active"
)

data class ActiveDiscountPromoDto(
    val redemptionId: String = "",
    val promoCode: String = "",
    val discountPercentage: Int = 0,
    val expiresAt: String = ""
)

data class PromoRedemptionHistoryDto(
    val id: String = "",
    val promoCode: String = "",
    val benefitType: String = "free_premium",
    val accessDurationDays: Int = 0,
    val discountPercentage: Int? = null,
    val customRewardLabel: String? = null,
    val redeemedAt: String = "",
    val accessExpiresAt: String = "",
    val status: String = "active"
)

data class PromoStatusDto(
    val accountState: String = "free",
    val shouldShowWelcomePopup: Boolean = false,
    val onboardingStatus: String = "none",
    val promotionalAccess: PromotionalAccessDto? = null,
    val activeDiscountPromo: ActiveDiscountPromoDto? = null,
    val redemptionHistory: List<PromoRedemptionHistoryDto> = emptyList()
)

data class WatchHistoryEntryDto(
    val id: String = "",
    @SerializedName("movie_id") val movieId: String? = null,
    @SerializedName("episode_id") val episodeId: String? = null,
    @SerializedName("progress_seconds") val progressSeconds: Int = 0,
    @SerializedName("duration_seconds") val durationSeconds: Int = 0,
    val title: String = "",
    val subtitle: String? = null,
    @SerializedName("poster_url") val posterUrl: String = "",
    @SerializedName("backdrop_url") val backdropUrl: String = "",
    val slug: String? = null,
    val itemKey: String? = null,
    val sourceItemKey: String? = null,
    val mediaType: String? = null,
    val seasonNumber: Int? = null,
    val episodeNumber: Int? = null,
    val episodeTitle: String? = null,
    val remainingLabel: String? = null,
    val progressPercent: Int? = null,
    val resumePositionSeconds: Int? = null,
    val isNextEpisodeOffer: Boolean = false,
    val finished: Boolean = false,
    val ariaLabel: String? = null
)

data class ContinueWatchingResponse(
    val ok: Boolean = false,
    val items: List<WatchHistoryEntryDto> = emptyList()
)

data class ContinueWatchingActionRequest(
    val action: String,
    val itemKey: String? = null,
    val scope: String? = null,
    val updatedAtMs: Long? = null
)

data class WatchlistEntryDto(
    val id: String = "",
    @SerializedName("movie_id") val movieId: String = "",
    val movie: MovieDto? = null
)

data class PaymentRecordDto(
    val id: String = "",
    val reference: String = "",
    @SerializedName("plan_name") val planName: String = "",
    @SerializedName("amount_ugx") val amountUgx: Int = 0,
    val phone: String = "",
    val status: String = "",
    @SerializedName("created_at") val createdAt: String = ""
)

data class AccountResponse(
    val profile: ProfileDto = ProfileDto(),
    val subscription: ViewingAccessStatusDto = ViewingAccessStatusDto(),
    val promo: PromoStatusDto = PromoStatusDto(),
    val watchHistory: List<WatchHistoryEntryDto> = emptyList(),
    val watchlist: List<WatchlistEntryDto> = emptyList(),
    val payments: List<PaymentRecordDto> = emptyList()
)

data class StreamRequest(
    val movieId: String? = null,
    val episodeId: String? = null,
    val forceRefresh: Boolean? = null
)

data class StreamQualityDto(
    val resolution: Int? = null,
    val label: String? = null,
    val url: String? = null,
    val downloadUrl: String? = null,
    val sizeMb: Double? = null,
    val codec: String? = null
)

data class SubtitleTrackDto(
    val id: String = "",
    val lan: String? = null,
    val lanName: String? = null,
    val url: String? = null,
    val isDefault: Boolean = false
)

data class StreamResponse(
    val ok: Boolean = false,
    val url: String? = null,
    val embedUrl: String? = null,
    val bunnyLibraryId: String? = null,
    val bunnyVideoId: String? = null,
    val fallbackUrl: String? = null,
    val qualities: List<StreamQualityDto> = emptyList(),
    val captions: List<SubtitleTrackDto> = emptyList(),
    val subtitleUrl: String? = null,
    val subtitleLabel: String? = null,
    val previewRemaining: Int? = null,
    val resumePosition: Int? = null,
    val provider: String? = null,
    val reason: String? = null,
    val message: String? = null,
    @SerializedName("fallbackUrls") val fallbackUrls: List<String> = emptyList()
)

// -----------------------------------------------------------------------------
// Sports Gateway DTOs (nullable/defaulted for defensive parsing)
// -----------------------------------------------------------------------------

data class SportsLeagueDto(
    val id: String = "",
    val name: String = "",
    val localName: String? = null
)

data class SportsTeamDto(
    val id: String = "",
    val name: String = "",
    val abbreviation: String? = null,
    val score: Int? = null,
    val logo: String? = null
)

data class SportsTeamsDto(
    val home: SportsTeamDto = SportsTeamDto(),
    val away: SportsTeamDto = SportsTeamDto()
)

data class SportsLiveStreamDto(
    val available: Boolean = false,
    val format: String? = null,
    val url: String? = null,
    val authorized: Boolean? = null
)

data class SportsClipDto(
    val id: String = "",
    val title: String = "",
    val url: String? = null,
    val cover: String? = null,
    val durationSeconds: Int? = null,
    val createdAt: String? = null
)

data class SportsMatchDto(
    val id: String = "",
    val sport: String = "football",
    val league: String = "",
    val leagueId: String = "",
    val round: String? = null,
    val season: String? = null,
    val teams: SportsTeamsDto = SportsTeamsDto(),
    val status: String = "scheduled",
    val startTime: String = "",
    val endTime: String? = null,
    val liveStream: SportsLiveStreamDto? = null,
    val replay: List<SportsClipDto> = emptyList(),
    val highlights: List<SportsClipDto> = emptyList()
)

data class SportsFeedResponse(
    val ok: Boolean = false,
    val leagues: List<SportsLeagueDto> = emptyList(),
    val live: List<SportsMatchDto> = emptyList(),
    val fixtures: List<SportsMatchDto> = emptyList(),
    val replays: List<SportsMatchDto> = emptyList(),
    val highlights: List<SportsMatchDto> = emptyList(),
    val pollIntervalSec: Int = 0,
    val error: String? = null
)

data class SportsEventResponse(
    val ok: Boolean = false,
    val item: SportsMatchDto? = null,
    val refreshIntervalSec: Int = 30,
    val reason: String? = null,
    val message: String? = null,
    val error: String? = null
)

data class PreviewBeatRequest(
    val action: String
)

data class PreviewBeatResponse(
    val remaining: Long? = null,
    val unlimited: Boolean = false
)

data class DownloadAuthResponse(
    val ok: Boolean = false,
    val url: String? = null,
    val filename: String? = null,
    val sizeBytes: Long? = null,
    val resumable: Boolean = false,
    val reason: String? = null,
    val message: String? = null,
    val error: String? = null
)

data class AccountActionRequest(
    val action: String,
    val movieId: String? = null,
    val episodeId: String? = null,
    val progressSeconds: Int? = null,
    val durationSeconds: Int? = null,
    val fullName: String? = null,
    val phone: String? = null,
    val code: String? = null,
    val contentPreference: String? = null
)

data class AccountActionResponse(
    val ok: Boolean = false,
    val inWatchlist: Boolean? = null,
    val outcome: String? = null,
    val promoCode: String? = null,
    val benefitType: String? = null,
    val accessDurationDays: Int? = null,
    val accessExpiresAt: String? = null,
    val discountPercentage: Int? = null,
    val contentPreference: String? = null,
    val message: String? = null,
    val error: String? = null
)

data class PaymentActionRequest(
    val action: String,
    val planCode: String? = null,
    val phone: String? = null,
    val paymentId: String? = null
)

data class PaymentActionResponse(
    val ok: Boolean = false,
    val paymentId: String? = null,
    val reference: String? = null,
    val amountUgx: Int = 0,
    val planName: String? = null,
    val status: String? = null,
    val reason: String? = null,
    val message: String? = null,
    val error: String? = null
)

data class LocalDownloadItem(
    val id: String = "",
    val contentId: String = "",
    val isEpisode: Boolean = false,
    val title: String = "",
    val subtitle: String = "",
    val posterUrl: String = "",
    val filename: String = "",
    val downloadManagerId: Long = -1L,
    val status: String = "downloading",
    val progressPercent: Int = 0,
    val totalBytes: Long = 0L,
    val localUri: String? = null,
    val failureReason: String? = null,
    val storageLocationLabel: String? = "Downloads/MovieStream",
    val destinationMode: String? = "DOWNLOADS_PUBLIC",
    val customFolderTreeUri: String? = null,
    val exportedToCustomFolder: Boolean = false,
    val exportRetryCount: Int = 0
) {
    val safeLocationLabel: String
        get() = storageLocationLabel?.takeIf { it.isNotBlank() } ?: "Downloads/MovieStream"
}

// -----------------------------------------------------------------------------
// Refer & Earn Rewards DTOs
// -----------------------------------------------------------------------------

data class ReferralStatsDto(
    val totalReferrals: Int = 0,
    val successfulSubscriptions: Int = 0,
    val totalEarned: Int = 0,
    val pendingRewards: Int = 0,
    val reservedWithdrawals: Int = 0,
    val totalWithdrawn: Int = 0,
    val availableBalance: Int = 0
)

data class ReferralHistoryItemDto(
    val id: String = "",
    val referredUserLabel: String = "",
    val registrationDate: String = "",
    val subscriptionStatus: String = "registered",
    val rewardAmount: Int = 0,
    val currency: String = "UGX",
    val rewardStatus: String = "awaiting_subscription",
    val paymentDate: String? = null
)

data class ReferralWithdrawalDto(
    val id: String = "",
    @SerializedName("user_id") val userId: String = "",
    val amount: Int = 0,
    @SerializedName("payment_network") val paymentNetwork: String = "",
    @SerializedName("phone_number") val phoneNumber: String = "",
    val status: String = "pending",
    @SerializedName("transaction_reference") val transactionReference: String? = null,
    @SerializedName("admin_notes") val adminNotes: String? = null,
    @SerializedName("created_at") val createdAt: String = "",
    @SerializedName("processed_at") val processedAt: String? = null
)

data class ReferralDashboardResponse(
    val programEnabled: Boolean = true,
    val withdrawalsEnabled: Boolean = true,
    val rewardPerReferral: Int = 500,
    val minimumWithdrawal: Int = 2000,
    val currency: String = "UGX",
    val referralCode: String = "",
    val referralLink: String = "",
    val whatsAppShareUrl: String = "",
    val stats: ReferralStatsDto = ReferralStatsDto(),
    val history: List<ReferralHistoryItemDto> = emptyList(),
    val withdrawals: List<ReferralWithdrawalDto> = emptyList(),
    val error: String? = null
)

data class ReferralActionRequest(
    val action: String,
    val amount: Int? = null,
    val paymentNetwork: String? = null,
    val phoneNumber: String? = null,
    val code: String? = null
)

data class ReferralWithdrawResponse(
    val ok: Boolean = false,
    val withdrawal: ReferralWithdrawalDto? = null,
    val availableBalance: Int = 0,
    val error: String? = null
)

// -----------------------------------------------------------------------------
// Maximum 3 Devices Per User & Device Management DTOs
// -----------------------------------------------------------------------------

data class DeviceItemDto(
    val id: String = "",
    val deviceName: String = "",
    val deviceType: String = "Android",
    val platform: String = "android",
    val status: String = "active",
    val registeredAt: String = "",
    val lastActiveAt: String = "",
    val isCurrentDevice: Boolean = false,
    val blockedUntil: String? = null
)

data class DevicesListResponse(
    val ok: Boolean = true,
    val devices: List<DeviceItemDto> = emptyList(),
    val activeCount: Int = 0,
    val maxDevices: Int = 3,
    val remainingSlots: Int = 3,
    val summary: String = "",
    val error: String? = null
)

data class DeviceActionRequest(
    val action: String,
    val deviceId: String? = null,
    val deviceName: String? = null,
    val deviceType: String? = null,
    val deviceRecordId: String? = null,
    val deviceSwapToken: String? = null
)

data class DeviceLimitBlockedError(
    val error: String = "You have reached your 3-device limit. Remove an existing device to continue.",
    val code: String = "DEVICE_LIMIT_REACHED",
    val maxDevices: Int = 3,
    val activeCount: Int = 3,
    val devices: List<DeviceItemDto> = emptyList(),
    val deviceSwapToken: String? = null
)
