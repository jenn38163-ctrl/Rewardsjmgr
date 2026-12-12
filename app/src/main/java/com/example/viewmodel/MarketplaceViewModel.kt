package com.example.viewmodel

import android.content.Context
import androidx.compose.ui.graphics.Color
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.example.data.local.DoubleEntryLedgerManager
import com.example.data.local.RewardsDatabase
import com.example.model.*
import com.example.network.CreateOrderRequest
import com.example.network.FirstDataPaymentService
import com.example.network.GatewayOrderDto
import com.example.network.NetworkClient
import com.example.network.SessionManager
import com.example.ui.theme.*
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GoogleAuthProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.*

data class MarketplaceUiState(
    val isAuthenticated: Boolean = false,
    val isAuthLoading: Boolean = false,
    val authError: String? = null,
    val currentTab: MarketplaceTab = MarketplaceTab.HOME,
    val searchQuery: String = "",
    val activeShopCategory: ShopCategory = ShopCategory.GIFT_CARDS,
    val activeOrderFilter: String = "All",
    val activeEsimRegion: String = "All",
    val selectedGiftCard: GiftCardProduct? = null,
    val selectedEsimPlan: EsimPlan? = null,
    val selectedOrderDetails: MarketplaceOrder? = null,
    val showResellerModal: Boolean = false,
    val showNotificationDialog: Boolean = false,
    val showTopUpSheet: Boolean = false,
    val showCheckoutSheet: Boolean = false,
    val isProcessingPayment: Boolean = false,
    val isFetchingOrders: Boolean = false,
    val isRetryingOrder: Boolean = false,
    val isGeneratingPass: Boolean = false,
    val gatewayLatencyMs: Long = 24,
    val lastSyncedTime: String = "Not synced",
    val successMessage: String? = null,
    val errorMessage: String? = null,
    val giftCards: List<GiftCardProduct> = emptyList(),
    val esimPlans: List<EsimPlan> = emptyList(),
    val topUpPlans: List<TopUpPlan> = emptyList(),
    val orders: List<MarketplaceOrder> = emptyList(),
    val transactions: List<TransactionRecord> = emptyList(),
    val profile: ResellerProfile = ResellerProfile(),
    val walletBalanceInr: Double = 0.0,
    val pendingTopUpIdempotencyKey: String? = null,
    val pendingOrderIdempotencyKey: String? = null
)

class MarketplaceViewModel : ViewModel() {

    private val _uiState = MutableStateFlow(MarketplaceUiState())
    val uiState: StateFlow<MarketplaceUiState> = _uiState.asStateFlow()

    private val paymentService = FirstDataPaymentService(NetworkClient.apiService)
    private var ledgerManager: DoubleEntryLedgerManager? = null
    private val firebaseAuth: FirebaseAuth? = runCatching { FirebaseAuth.getInstance() }.getOrNull()

    init {
        loadInitialCatalog()
        checkExistingSession()
    }

    private fun checkExistingSession() {
        val currentUser = firebaseAuth?.currentUser
        if (currentUser != null) {
            onAuthenticated(currentUser)
        }
    }

    private fun onAuthenticated(user: FirebaseUser) {
        val displayName = user.displayName?.takeIf { it.isNotBlank() }
            ?: user.email?.substringBefore('@')
            ?: "Rewards Member"
        val email = user.email.orEmpty()
        val initials = displayName
            .split(" ")
            .filter { it.isNotBlank() }
            .take(2)
            .joinToString("") { it.first().uppercase() }
            .ifBlank { "RM" }

        _uiState.update {
            it.copy(
                isAuthenticated = true,
                isAuthLoading = false,
                authError = null,
                profile = it.profile.copy(
                    name = displayName,
                    email = email,
                    initials = initials
                )
            )
        }

        viewModelScope.launch {
            runCatching {
                val tokenResult = user.getIdToken(false).await()
                tokenResult.token?.let { SessionManager.setAuthToken(it) }
            }
            fetchWalletBalance()
            fetchOrdersFromGateway()
        }
    }

    fun signInWithEmail(email: String, password: String) {
        val auth = firebaseAuth ?: run {
            setAuthError("Firebase Authentication is unavailable.")
            return
        }
        _uiState.update { it.copy(isAuthLoading = true, authError = null) }
        viewModelScope.launch {
            try {
                val result = auth.signInWithEmailAndPassword(email, password).await()
                val user = result.user ?: throw IllegalStateException("No user returned")
                onAuthenticated(user)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isAuthLoading = false,
                        authError = e.message ?: "Sign-in failed."
                    )
                }
            }
        }
    }

    fun signUpWithEmail(email: String, password: String) {
        val auth = firebaseAuth ?: run {
            setAuthError("Firebase Authentication is unavailable.")
            return
        }
        _uiState.update { it.copy(isAuthLoading = true, authError = null) }
        viewModelScope.launch {
            try {
                val result = auth.createUserWithEmailAndPassword(email, password).await()
                val user = result.user ?: throw IllegalStateException("No user returned")
                onAuthenticated(user)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isAuthLoading = false,
                        authError = e.message ?: "Account creation failed."
                    )
                }
            }
        }
    }

    fun signInWithGoogleToken(idToken: String) {
        val auth = firebaseAuth ?: run {
            setAuthError("Firebase Authentication is unavailable.")
            return
        }
        _uiState.update { it.copy(isAuthLoading = true, authError = null) }
        viewModelScope.launch {
            try {
                val cred = GoogleAuthProvider.getCredential(idToken, null)
                val result = auth.signInWithCredential(cred).await()
                val user = result.user ?: throw IllegalStateException("No user returned")
                onAuthenticated(user)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isAuthLoading = false,
                        authError = e.message ?: "Google authentication failed."
                    )
                }
            }
        }
    }

    fun setAuthError(message: String) {
        _uiState.update { it.copy(isAuthLoading = false, authError = message) }
    }

    fun signOut() {
        firebaseAuth?.signOut()
        SessionManager.clearSession()
        _uiState.update {
            it.copy(
                isAuthenticated = false,
                orders = emptyList(),
                transactions = emptyList(),
                walletBalanceInr = 0.0,
                currentTab = MarketplaceTab.HOME,
                selectedOrderDetails = null,
                pendingTopUpIdempotencyKey = null,
                pendingOrderIdempotencyKey = null
            )
        }
    }

    fun initLedger(context: Context) {
        if (ledgerManager == null) {
            val db = RewardsDatabase.getInstance(context.applicationContext)
            ledgerManager = DoubleEntryLedgerManager(db.ledgerDao())
            viewModelScope.launch(Dispatchers.IO) {
                val cachedCents = ledgerManager?.getCachedUserWalletBalanceCents()
                if (cachedCents != null && _uiState.value.walletBalanceInr == 0.0) {
                    _uiState.update { it.copy(walletBalanceInr = cachedCents / 100.0) }
                }
            }
        }
    }

    fun fetchWalletBalance() {
        if (!_uiState.value.isAuthenticated) return
        viewModelScope.launch {
            try {
                val res = withContext(Dispatchers.IO) { NetworkClient.apiService.getWalletBalance() }
                _uiState.update { it.copy(walletBalanceInr = res.balanceInr) }
            } catch (_: Exception) {
                // Keep cached Room balance if backend is momentarily unreachable
            }
        }
    }

    fun processGooglePayTopUp(
        amountCents: Long,
        currency: String = "INR",
        googlePayTokenJson: String
    ) {
        val idempotencyKey = _uiState.value.pendingTopUpIdempotencyKey ?: UUID.randomUUID().toString()
        _uiState.update {
            it.copy(
                isProcessingPayment = true,
                errorMessage = null,
                pendingTopUpIdempotencyKey = idempotencyKey
            )
        }

        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                paymentService.processTopUp(
                    amountCents = amountCents,
                    currency = currency,
                    googlePayTokenJson = googlePayTokenJson,
                    idempotencyKey = idempotencyKey
                )
            }

            result.fold(
                onSuccess = { topUpResponse ->
                    withContext(Dispatchers.IO) {
                        ledgerManager?.syncTopUpFromServer(
                            transactionId = topUpResponse.transactionId,
                            amountCents = amountCents,
                            newBalanceCents = topUpResponse.newBalanceCents
                        )
                    }
                    val addedInr = (amountCents / 100L).toInt()
                    val newTx = TransactionRecord(
                        id = topUpResponse.transactionId,
                        title = "Google Pay Wallet Top-Up",
                        dateFormatted = SimpleDateFormat("dd MMM", Locale.US).format(Date()),
                        amountInr = addedInr,
                        isCompleted = true
                    )
                    _uiState.update {
                        it.copy(
                            isProcessingPayment = false,
                            pendingTopUpIdempotencyKey = null,
                            walletBalanceInr = topUpResponse.newBalanceCents / 100.0,
                            transactions = listOf(newTx) + it.transactions,
                            successMessage = "Wallet credited! Balance: ₹${String.format(Locale.US, "%.2f", topUpResponse.newBalanceCents / 100.0)}"
                        )
                    }
                },
                onFailure = { err ->
                    _uiState.update {
                        it.copy(
                            isProcessingPayment = false,
                            errorMessage = err.message ?: "Google Pay top-up failed. You can safely retry."
                        )
                    }
                }
            )
        }
    }

    fun createGoogleWalletLoyaltyPass(onSaveUrlReady: (String) -> Unit) {
        if (_uiState.value.isGeneratingPass) return
        _uiState.update { it.copy(isGeneratingPass = true, errorMessage = null) }
        viewModelScope.launch {
            try {
                val res = withContext(Dispatchers.IO) {
                    NetworkClient.apiService.createLoyaltyPass()
                }
                _uiState.update { it.copy(isGeneratingPass = false) }
                onSaveUrlReady(res.saveUrl)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isGeneratingPass = false,
                        errorMessage = e.message ?: "Unable to generate Google Wallet pass."
                    )
                }
            }
        }
    }

    private fun loadInitialCatalog() {
        val defaultGiftCards = listOf(
            GiftCardProduct(
                id = "gc_amazon",
                title = "Amazon",
                subtitle = "Amazon.in Gift Card",
                minPriceInr = 100,
                isPopular = true,
                gradientStart = AmazonGradientStart,
                gradientEnd = AmazonGradientEnd,
                denominations = listOf(100, 250, 500, 1000, 2000, 5000)
            ),
            GiftCardProduct(
                id = "gc_googleplay",
                title = "Google Play",
                subtitle = "Google Play Gift Card",
                minPriceInr = 100,
                isPopular = true,
                gradientStart = GooglePlayGradientStart,
                gradientEnd = GooglePlayGradientEnd,
                denominations = listOf(100, 300, 500, 1000, 1500)
            ),
            GiftCardProduct(
                id = "gc_flipkart",
                title = "Flipkart",
                subtitle = "Flipkart Digital E-Voucher",
                minPriceInr = 150,
                isPopular = true,
                gradientStart = FlipkartGradientStart,
                gradientEnd = FlipkartGradientEnd,
                denominations = listOf(150, 500, 1000, 2500)
            ),
            GiftCardProduct(
                id = "gc_netflix",
                title = "Netflix",
                subtitle = "Netflix Gift Card",
                minPriceInr = 299,
                isPopular = false,
                gradientStart = NetflixGradientStart,
                gradientEnd = NetflixGradientEnd,
                denominations = listOf(299, 499, 649, 1000)
            ),
            GiftCardProduct(
                id = "gc_steam",
                title = "Steam",
                subtitle = "Steam Wallet Gift Card",
                minPriceInr = 250,
                isPopular = false,
                gradientStart = SteamGradientStart,
                gradientEnd = SteamGradientEnd,
                denominations = listOf(250, 500, 1000, 2500)
            ),
            GiftCardProduct(
                id = "gc_spotify",
                title = "Spotify",
                subtitle = "Spotify Premium Voucher",
                minPriceInr = 119,
                isPopular = false,
                gradientStart = Color(0xFF1DB954),
                gradientEnd = Color(0xFF121212),
                denominations = listOf(119, 299, 599, 1189)
            ),
            GiftCardProduct(
                id = "gc_apple",
                title = "Apple Store",
                subtitle = "App Store & iTunes Code",
                minPriceInr = 200,
                isPopular = false,
                gradientStart = Color(0xFF475569),
                gradientEnd = Color(0xFF0F172A),
                denominations = listOf(200, 500, 1000, 2000, 5000)
            ),
            GiftCardProduct(
                id = "gc_playstation",
                title = "PlayStation",
                subtitle = "PSN Wallet Top-up Code",
                minPriceInr = 500,
                isPopular = false,
                gradientStart = Color(0xFF003791),
                gradientEnd = Color(0xFF001F52),
                denominations = listOf(500, 1000, 2000, 4000)
            )
        )

        val defaultEsims = listOf(
            EsimPlan(
                id = "esim_global_1gb",
                title = "Global 1GB",
                subtitle = "1GB Data — 30 countries",
                dataAllowance = "1 GB",
                validity = "30 days",
                countriesCovered = 30,
                priceInr = 299,
                region = "Global",
                isPopular = true
            ),
            EsimPlan(
                id = "esim_asia_3gb",
                title = "Asia 3GB",
                subtitle = "3GB Data — 15 Asian countries",
                dataAllowance = "3 GB",
                validity = "30 days",
                countriesCovered = 15,
                priceInr = 499,
                region = "Asia",
                isPopular = true
            ),
            EsimPlan(
                id = "esim_europe_5gb",
                title = "Europe 5GB",
                subtitle = "5GB High-Speed — 33 EU Nations",
                dataAllowance = "5 GB",
                validity = "30 days",
                countriesCovered = 33,
                priceInr = 699,
                region = "Europe",
                isPopular = false
            ),
            EsimPlan(
                id = "esim_usa_10gb",
                title = "USA & Canada 10GB",
                subtitle = "10GB 5G Ultra Wideband",
                dataAllowance = "10 GB",
                validity = "30 days",
                countriesCovered = 2,
                priceInr = 999,
                region = "Americas",
                isPopular = false
            ),
            EsimPlan(
                id = "esim_global_unlimited",
                title = "Global 20GB Pro",
                subtitle = "20GB Unlimited Global Roaming",
                dataAllowance = "20 GB",
                validity = "60 days",
                countriesCovered = 80,
                priceInr = 1799,
                region = "Global",
                isPopular = false
            )
        )

        val defaultTopUps = listOf(
            TopUpPlan("topup_jio_239", "Jio", 239, "28 Days", "1.5 GB/day", "Unlimited Calls", "Trending 1.5GB/day 5G welcome plan"),
            TopUpPlan("topup_jio_299", "Jio", 299, "28 Days", "2.0 GB/day", "Unlimited Calls", "2GB/Day high speed + Jio Cinema"),
            TopUpPlan("topup_airtel_299", "Airtel", 299, "28 Days", "1.5 GB/day", "Unlimited Calls", "True 5G Unlimited data included"),
            TopUpPlan("topup_airtel_719", "Airtel", 719, "84 Days", "1.5 GB/day", "Unlimited Calls", "Best value 3-month plan"),
            TopUpPlan("topup_vi_299", "Vodafone Idea", 299, "28 Days", "1.5 GB/day", "Unlimited Calls", "Binge all night free 12am-6am")
        )

        _uiState.update {
            it.copy(
                giftCards = defaultGiftCards,
                esimPlans = defaultEsims,
                topUpPlans = defaultTopUps
            )
        }
    }

    private fun GatewayOrderDto.toMarketplaceOrder(): MarketplaceOrder {
        return MarketplaceOrder(
            id = id,
            orderNumber = orderNumber,
            title = title,
            dateFormatted = createdAt?.take(10) ?: "Today",
            amountInr = amountInr,
            status = GatewayOrderState.fromString(state),
            provider = provider,
            recipient = recipient,
            voucherCode = voucherCode,
            voucherPin = voucherPin,
            itemType = itemType,
            retryCount = retryCount,
            failureReason = failureReason
        )
    }

    fun fetchOrdersFromGateway() {
        if (!_uiState.value.isAuthenticated) return
        viewModelScope.launch {
            _uiState.update { it.copy(isFetchingOrders = true) }
            val startTime = System.currentTimeMillis()

            try {
                val remoteOrders = withContext(Dispatchers.IO) {
                    NetworkClient.apiService.getOrders()
                }
                val latency = (System.currentTimeMillis() - startTime).coerceAtLeast(18)
                val timeStr = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
                val mappedOrders = remoteOrders.map { it.toMarketplaceOrder() }
                val completedCount = mappedOrders.count { it.status == GatewayOrderState.COMPLETED }
                val totalSpent = mappedOrders
                    .filter { it.status == GatewayOrderState.COMPLETED }
                    .sumOf { it.amountInr }
                val txs = mappedOrders.map {
                    TransactionRecord(
                        id = it.id,
                        title = it.title,
                        dateFormatted = it.dateFormatted,
                        amountInr = it.amountInr,
                        isCompleted = it.status == GatewayOrderState.COMPLETED
                    )
                }

                _uiState.update {
                    it.copy(
                        orders = mappedOrders,
                        transactions = txs,
                        isFetchingOrders = false,
                        gatewayLatencyMs = latency,
                        lastSyncedTime = "Synced at $timeStr",
                        profile = it.profile.copy(
                            totalOrders = mappedOrders.size,
                            completedOrders = completedCount,
                            totalSpentInr = totalSpent
                        )
                    )
                }
            } catch (e: Exception) {
                val latency = (System.currentTimeMillis() - startTime).coerceAtLeast(25)
                _uiState.update {
                    it.copy(
                        isFetchingOrders = false,
                        gatewayLatencyMs = latency,
                        errorMessage = "Order sync failed: ${e.message ?: "Network error"}"
                    )
                }
            }
        }
    }

    fun retryOrder(orderId: String) {
        if (_uiState.value.isRetryingOrder) return
        viewModelScope.launch {
            _uiState.update { it.copy(isRetryingOrder = true, errorMessage = null) }
            try {
                val updatedDto = withContext(Dispatchers.IO) {
                    NetworkClient.apiService.retryOrder(orderId)
                }
                val updatedOrder = updatedDto.toMarketplaceOrder()
                _uiState.update { state ->
                    val updatedList = state.orders.map { if (it.id == orderId) updatedOrder else it }
                    val completedCount = updatedList.count { it.status == GatewayOrderState.COMPLETED }
                    state.copy(
                        isRetryingOrder = false,
                        orders = updatedList,
                        profile = state.profile.copy(completedOrders = completedCount),
                        successMessage = "Order ${updatedOrder.orderNumber} updated (${updatedOrder.status.label})",
                        selectedOrderDetails = updatedOrder
                    )
                }
                fetchWalletBalance()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isRetryingOrder = false,
                        errorMessage = e.message ?: "Failed to retry order."
                    )
                }
            }
        }
    }

    fun setTab(tab: MarketplaceTab) {
        _uiState.update { it.copy(currentTab = tab) }
    }

    fun setSearchQuery(query: String) {
        _uiState.update { it.copy(searchQuery = query) }
    }

    fun setShopCategory(category: ShopCategory) {
        _uiState.update { it.copy(activeShopCategory = category) }
    }

    fun setOrderFilter(filter: String) {
        _uiState.update { it.copy(activeOrderFilter = filter) }
    }

    fun setEsimRegion(region: String) {
        _uiState.update { it.copy(activeEsimRegion = region) }
    }

    fun selectGiftCard(card: GiftCardProduct?) {
        _uiState.update { it.copy(selectedGiftCard = card, pendingOrderIdempotencyKey = null) }
    }

    fun selectEsimPlan(plan: EsimPlan?) {
        _uiState.update { it.copy(selectedEsimPlan = plan, pendingOrderIdempotencyKey = null) }
    }

    fun selectOrderDetails(order: MarketplaceOrder?) {
        _uiState.update { it.copy(selectedOrderDetails = order) }
    }

    fun showResellerModal(show: Boolean) {
        _uiState.update { it.copy(showResellerModal = show) }
    }

    fun showNotificationDialog(show: Boolean) {
        _uiState.update { it.copy(showNotificationDialog = show) }
    }

    fun showTopUpSheet(show: Boolean) {
        _uiState.update { it.copy(showTopUpSheet = show, pendingOrderIdempotencyKey = null) }
    }

    fun placeOrder(
        title: String,
        amountInr: Int,
        provider: String,
        recipient: String,
        itemType: String
    ) {
        val idempotencyKey = _uiState.value.pendingOrderIdempotencyKey ?: UUID.randomUUID().toString()
        val backendItemType = when (itemType.lowercase(Locale.US)) {
            "gift card", "gift_card" -> "GIFT_CARD"
            "esim plan", "esim_plan" -> "ESIM_PLAN"
            else -> "MOBILE_TOPUP"
        }

        _uiState.update {
            it.copy(
                isProcessingPayment = true,
                errorMessage = null,
                pendingOrderIdempotencyKey = idempotencyKey
            )
        }

        viewModelScope.launch {
            try {
                val createdDto = withContext(Dispatchers.IO) {
                    NetworkClient.apiService.placeOrder(
                        CreateOrderRequest(
                            itemType = backendItemType,
                            title = title,
                            amountInr = amountInr,
                            recipient = recipient.ifBlank { _uiState.value.profile.email.ifBlank { "customer@rewards.io" } },
                            idempotencyKey = idempotencyKey
                        )
                    )
                }

                val newOrder = createdDto.toMarketplaceOrder()
                val newTx = TransactionRecord(
                    id = newOrder.id,
                    title = newOrder.title,
                    dateFormatted = SimpleDateFormat("dd MMM", Locale.US).format(Date()),
                    amountInr = newOrder.amountInr,
                    isCompleted = newOrder.status == GatewayOrderState.COMPLETED
                )

                val updatedOrders = listOf(newOrder) + _uiState.value.orders
                val updatedTxs = listOf(newTx) + _uiState.value.transactions
                val updatedProfile = _uiState.value.profile.copy(
                    totalOrders = updatedOrders.size,
                    completedOrders = updatedOrders.count { it.status == GatewayOrderState.COMPLETED },
                    totalSpentInr = updatedOrders
                        .filter { it.status == GatewayOrderState.COMPLETED }
                        .sumOf { it.amountInr }
                )

                _uiState.update {
                    it.copy(
                        isProcessingPayment = false,
                        pendingOrderIdempotencyKey = null,
                        selectedGiftCard = null,
                        selectedEsimPlan = null,
                        showTopUpSheet = false,
                        orders = updatedOrders,
                        transactions = updatedTxs,
                        profile = updatedProfile,
                        successMessage = "Order ${newOrder.orderNumber}: ${newOrder.status.label}",
                        selectedOrderDetails = newOrder
                    )
                }
                fetchWalletBalance()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isProcessingPayment = false,
                        errorMessage = e.message ?: "Order failed. Top up wallet or retry safely."
                    )
                }
            }
        }
    }

    fun dismissMessage() {
        _uiState.update { it.copy(successMessage = null, errorMessage = null) }
    }
}
