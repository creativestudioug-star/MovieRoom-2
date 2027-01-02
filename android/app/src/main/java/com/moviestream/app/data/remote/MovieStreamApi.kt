package com.moviestream.app.data.remote

import com.moviestream.app.data.model.AccountActionRequest
import com.moviestream.app.data.model.AccountActionResponse
import com.moviestream.app.data.model.AccountResponse
import com.moviestream.app.data.model.AppUpdateResponse
import com.moviestream.app.data.model.AuthRequest
import com.moviestream.app.data.model.AuthResponse
import com.moviestream.app.data.model.CatalogResponse
import com.moviestream.app.data.model.ContinueWatchingActionRequest
import com.moviestream.app.data.model.ContinueWatchingResponse
import com.moviestream.app.data.model.DownloadAuthResponse
import com.moviestream.app.data.model.HealthResponse
import com.moviestream.app.data.model.MovieDetailResponse
import com.moviestream.app.data.model.PaymentActionRequest
import com.moviestream.app.data.model.PaymentActionResponse
import com.moviestream.app.data.model.PreviewBeatRequest
import com.moviestream.app.data.model.PreviewBeatResponse
import com.moviestream.app.data.model.SeriesDetailResponse
import com.moviestream.app.data.model.StreamRequest
import com.moviestream.app.data.model.StreamResponse
import com.moviestream.app.data.model.DeviceActionRequest
import com.moviestream.app.data.model.DevicesListResponse
import com.moviestream.app.data.model.ReferralActionRequest
import com.moviestream.app.data.model.ReferralDashboardResponse
import com.moviestream.app.data.model.ReferralWithdrawResponse
import com.moviestream.app.data.model.SportsEventResponse
import com.moviestream.app.data.model.SportsFeedResponse
import com.moviestream.app.data.model.ViewingAccessStatusDto
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.POST
import retrofit2.http.Query

interface MovieStreamApi {

    @GET("api/mobile/health")
    suspend fun getHealth(): Response<HealthResponse>

    @GET("api/mobile/app-update")
    suspend fun checkAppUpdate(
        @Query("versionCode") versionCode: Int,
        @Query("versionName") versionName: String
    ): Response<AppUpdateResponse>

    @POST("api/mobile/auth")
    suspend fun auth(@Body request: AuthRequest): Response<AuthResponse>

    @GET("api/mobile/catalog")
    suspend fun getCatalog(
        @Query("type") type: String? = null,
        @Query("q") query: String? = null,
        @Query("genre") genre: String? = null,
        @Query("category") category: String? = null,
        @Query("vj") vj: String? = null,
        @Query("year") year: Int? = null,
        @Query("sort") sort: String? = null,
        @Query("catalogue") catalogue: String? = null,
        @Query("page") page: Int? = null,
        @Query("limit") limit: Int? = null
    ): Response<CatalogResponse>

    @GET("api/mobile/catalog")
    suspend fun getMovieDetail(
        @Query("type") type: String = "movie",
        @Query("slug") slug: String
    ): Response<MovieDetailResponse>

    @GET("api/mobile/catalog")
    suspend fun getSeriesDetail(
        @Query("type") type: String = "series-detail",
        @Query("slug") slug: String
    ): Response<SeriesDetailResponse>

    @GET("api/mobile/account")
    suspend fun getAccount(): Response<AccountResponse>

    @POST("api/mobile/account")
    suspend fun accountAction(@Body request: AccountActionRequest): Response<AccountActionResponse>

    @GET("api/mobile/continue-watching")
    suspend fun getContinueWatching(
        @Query("type") type: String = "all",
        @Query("limit") limit: Int = 20
    ): Response<ContinueWatchingResponse>

    @POST("api/mobile/continue-watching")
    suspend fun continueWatchingAction(
        @Body request: ContinueWatchingActionRequest
    ): Response<ContinueWatchingResponse>

    @GET("api/mobile/stream")
    suspend fun getViewingAccess(): Response<ViewingAccessStatusDto>

    @POST("api/mobile/stream")
    suspend fun authorizeStream(@Body request: StreamRequest): Response<StreamResponse>

    @POST("api/mobile/preview-heartbeat")
    suspend fun previewBeat(@Body request: PreviewBeatRequest): Response<PreviewBeatResponse>

    @POST("api/mobile/download")
    suspend fun authorizeDownload(@Body request: StreamRequest): Response<DownloadAuthResponse>

    @POST("api/mobile/payments")
    suspend fun paymentAction(@Body request: PaymentActionRequest): Response<PaymentActionResponse>

    @GET("api/mobile/referrals")
    suspend fun getReferralDashboard(): Response<ReferralDashboardResponse>

    @POST("api/mobile/referrals")
    suspend fun referralAction(@Body request: ReferralActionRequest): Response<ReferralWithdrawResponse>

    @GET("api/mobile/devices")
    suspend fun getDevices(): Response<DevicesListResponse>

    @POST("api/mobile/devices")
    suspend fun deviceAction(@Body request: DeviceActionRequest): Response<DevicesListResponse>

    @GET("api/mobile/sports")
    suspend fun getSportsFeed(
        @Query("action") action: String = "feed",
        @Query("leagueId") leagueId: String? = null,
        @Query("sport") sport: String? = null,
        @Query("days") days: Int = 3
    ): Response<SportsFeedResponse>

    @GET("api/mobile/sports")
    suspend fun getSportsEvent(
        @Query("action") action: String = "event",
        @Query("id") matchId: String,
        @Query("live") live: Int? = null,
        @Query("refresh") refresh: Int? = null
    ): Response<SportsEventResponse>
}
