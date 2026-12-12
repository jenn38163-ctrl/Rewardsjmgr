package com.example.network

import java.util.UUID

/**
 * Routes encrypted Google Pay tokens to the NestJS backend (/payments/google-pay/top-up).
 * All Fiserv/First Data API secrets and HMAC signing stay strictly on the server.
 */
class FirstDataPaymentService(
    private val api: RewardsApiService = NetworkClient.apiService
) {
    suspend fun processTopUp(
        amountCents: Long,
        currency: String = "INR",
        googlePayTokenJson: String,
        idempotencyKey: String = UUID.randomUUID().toString()
    ): Result<TopUpResponse> {
        return try {
            val request = TopUpRequest(
                amountCents = amountCents,
                currency = currency,
                googlePayToken = googlePayTokenJson
            )
            val response = api.submitGooglePayTopUp(
                idempotencyKey = idempotencyKey,
                request = request
            )
            val body = response.body()
            if (response.isSuccessful && body != null) {
                Result.success(body)
            } else {
                val errBody = response.errorBody()?.string().orEmpty()
                Result.failure(Exception("Payment failed (${response.code()}): $errBody"))
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }
}
