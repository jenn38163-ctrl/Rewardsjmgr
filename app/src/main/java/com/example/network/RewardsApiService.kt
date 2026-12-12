package com.example.network

import com.squareup.moshi.JsonClass
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.POST
import retrofit2.http.Path

@JsonClass(generateAdapter = true)
data class GatewayOrderDto(
    val id: String,
    val orderNumber: String,
    val title: String,
    val amountInr: Int,
    val state: String, // PENDING, PROCESSING, COMPLETED, FAILED_RETRYABLE, FAILED_TERMINAL, REFUNDED
    val provider: String = "ZENDIT",
    val recipient: String = "",
    val voucherCode: String? = null,
    val voucherPin: String? = null,
    val itemType: String = "GIFT_CARD",
    val createdAt: String? = null,
    val updatedAt: String? = null,
    val retryCount: Int = 0,
    val failureReason: String? = null
)

@JsonClass(generateAdapter = true)
data class CreateOrderRequest(
    val itemType: String, // GIFT_CARD, ESIM_PLAN, MOBILE_TOPUP
    val title: String,
    val amountInr: Int,
    val recipient: String,
    val idempotencyKey: String
)

@JsonClass(generateAdapter = true)
data class WalletBalanceResponse(
    val balanceInr: Double
)

@JsonClass(generateAdapter = true)
data class LoyaltyPassResponse(
    val jwt: String,
    val saveUrl: String
)

@JsonClass(generateAdapter = true)
data class TopUpRequest(
    val amountCents: Long,
    val currency: String = "INR",
    val googlePayToken: String
)

@JsonClass(generateAdapter = true)
data class TopUpResponse(
    val transactionId: String,
    val newBalanceCents: Long,
    val status: String
)

@JsonClass(generateAdapter = true)
data class RegisterPushRequest(
    val token: String,
    val platform: String = "ANDROID"
)

interface RewardsApiService {
    @GET("wallet/balance")
    suspend fun getWalletBalance(): WalletBalanceResponse

    @POST("wallet/passes/loyalty")
    suspend fun createLoyaltyPass(): LoyaltyPassResponse

    @POST("wallet/device-push")
    suspend fun registerDevicePush(
        @Body request: RegisterPushRequest
    ): Response<Unit>

    @POST("payments/google-pay/top-up")
    suspend fun submitGooglePayTopUp(
        @Header("Idempotency-Key") idempotencyKey: String,
        @Body request: TopUpRequest
    ): Response<TopUpResponse>

    @GET("orders")
    suspend fun getOrders(): List<GatewayOrderDto>

    @POST("orders")
    suspend fun placeOrder(
        @Body request: CreateOrderRequest
    ): GatewayOrderDto

    @POST("orders/{orderId}/retry")
    suspend fun retryOrder(
        @Path("orderId") orderId: String
    ): GatewayOrderDto
}
