package com.example.ui.components

import android.app.Activity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Payment
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.BuildConfig
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.ResolvableApiException
import com.google.android.gms.wallet.*
import org.json.JSONArray
import org.json.JSONObject

@Composable
fun GooglePayButton(
    amount: String,
    currencyCode: String = "INR",
    enabled: Boolean = true,
    onPaymentSuccess: (paymentToken: String) -> Unit,
    onPaymentFailed: (error: String) -> Unit,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current

    val paymentsClient = remember {
        val env = if (BuildConfig.DEBUG) {
            WalletConstants.ENVIRONMENT_TEST
        } else {
            WalletConstants.ENVIRONMENT_PRODUCTION
        }
        Wallet.getPaymentsClient(
            context,
            Wallet.WalletOptions.Builder()
                .setEnvironment(env)
                .build()
        )
    }

    val resolutionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartIntentSenderForResult()
    ) { result ->
        when (result.resultCode) {
            Activity.RESULT_OK -> {
                result.data?.let { intent ->
                    PaymentData.getFromIntent(intent)?.let { paymentData ->
                        val paymentJson = JSONObject(paymentData.toJson())
                        val token = paymentJson
                            .optJSONObject("paymentMethodData")
                            ?.optJSONObject("tokenizationData")
                            ?.optString("token")
                            .orEmpty()
                        if (token.isNotBlank()) {
                            onPaymentSuccess(token)
                        } else {
                            onPaymentSuccess(paymentData.toJson())
                        }
                    } ?: onPaymentFailed("Failed to parse PaymentData")
                } ?: onPaymentFailed("Empty result from Google Pay")
            }
            Activity.RESULT_CANCELED -> onPaymentFailed("Payment cancelled by user")
            else -> onPaymentFailed("Payment failed with result code ${result.resultCode}")
        }
    }

    Button(
        enabled = enabled,
        onClick = {
            try {
                val requestJson = buildPaymentDataRequestJson(amount, currencyCode)
                val request = PaymentDataRequest.fromJson(requestJson)
                paymentsClient.loadPaymentData(request).addOnCompleteListener { task ->
                    if (task.isSuccessful) {
                        val paymentData = task.result
                        if (paymentData != null) {
                            val paymentJson = JSONObject(paymentData.toJson())
                            val token = paymentJson
                                .optJSONObject("paymentMethodData")
                                ?.optJSONObject("tokenizationData")
                                ?.optString("token")
                                .orEmpty()
                            onPaymentSuccess(token.ifBlank { paymentData.toJson() })
                        } else {
                            onPaymentFailed("Empty PaymentData returned")
                        }
                    } else {
                        val ex = task.exception
                        if (ex is ResolvableApiException) {
                            try {
                                val intentSenderRequest = IntentSenderRequest.Builder(ex.resolution).build()
                                resolutionLauncher.launch(intentSenderRequest)
                            } catch (sendEx: Exception) {
                                onPaymentFailed(sendEx.message ?: "Unable to launch Google Pay sheet")
                            }
                        } else if (ex is ApiException) {
                            onPaymentFailed("Google Pay error (${ex.statusCode}): ${ex.message}")
                        } else {
                            onPaymentFailed(ex?.message ?: "Unknown Google Pay error")
                        }
                    }
                }
            } catch (e: Exception) {
                onPaymentFailed(e.message ?: "Unknown Google Pay error")
            }
        },
        modifier = modifier
            .testTag("google_pay_button")
            .height(48.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(24.dp)),
        colors = ButtonDefaults.buttonColors(containerColor = Color.Black)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
            modifier = Modifier.fillMaxSize()
        ) {
            Icon(
                imageVector = Icons.Default.Payment,
                contentDescription = "Google Pay",
                tint = Color.White,
                modifier = Modifier.size(20.dp)
            )
            Spacer(modifier = Modifier.width(8.dp))
            Text(
                text = if (enabled) "Pay with Google Pay" else "Processing Payment...",
                color = Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = 15.sp
            )
        }
    }
}

private fun buildPaymentDataRequestJson(amount: String, currencyCode: String): String {
    val tokenizationParams = JSONObject()
        .put("gateway", BuildConfig.GOOGLE_PAY_GATEWAY)
        .put("gatewayMerchantId", BuildConfig.GOOGLE_PAY_MERCHANT_ID)

    val tokenizationSpec = JSONObject()
        .put("type", "PAYMENT_GATEWAY")
        .put("parameters", tokenizationParams)

    val cardParams = JSONObject()
        .put("allowedAuthMethods", JSONArray(listOf("PAN_ONLY", "CRYPTOGRAM_3DS")))
        .put("allowedCardNetworks", JSONArray(listOf("AMEX", "DISCOVER", "JCB", "MASTERCARD", "VISA")))

    val cardPaymentMethod = JSONObject()
        .put("type", "CARD")
        .put("parameters", cardParams)
        .put("tokenizationSpecification", tokenizationSpec)

    val transactionInfo = JSONObject()
        .put("totalPriceStatus", "FINAL")
        .put("totalPrice", amount)
        .put("currencyCode", currencyCode)

    val merchantInfo = JSONObject()
        .put("merchantName", "Rewards Gateway")

    return JSONObject()
        .put("apiVersion", 2)
        .put("apiVersionMinor", 0)
        .put("allowedPaymentMethods", JSONArray().put(cardPaymentMethod))
        .put("transactionInfo", transactionInfo)
        .put("merchantInfo", merchantInfo)
        .toString()
}

@Composable
fun GoogleWalletAddPassButton(
    passName: String,
    enabled: Boolean = true,
    onPassAdded: () -> Unit,
    modifier: Modifier = Modifier
) {
    Button(
        enabled = enabled,
        onClick = { onPassAdded() },
        modifier = modifier
            .testTag("google_wallet_add_pass_button")
            .height(48.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(24.dp)),
        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1F2937))
    ) {
        Text(
            text = if (enabled) "Add $passName to Google Wallet" else "Generating Pass...",
            color = Color(0xFF38BDF8),
            fontWeight = FontWeight.SemiBold,
            fontSize = 14.sp
        )
    }
}
