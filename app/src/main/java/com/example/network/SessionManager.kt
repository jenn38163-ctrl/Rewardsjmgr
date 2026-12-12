package com.example.network

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

object SessionManager {
    private const val TAG = "SessionManager"
    private const val PREFS_NAME = "rewards_secure_session_prefs"
    private const val KEY_AUTH_TOKEN = "auth_token"

    @Volatile
    private var securePrefs: SharedPreferences? = null

    fun init(context: Context) {
        if (securePrefs == null) {
            synchronized(this) {
                if (securePrefs == null) {
                    securePrefs = createEncryptedPrefs(context.applicationContext)
                }
            }
        }
    }

    private fun createEncryptedPrefs(appContext: Context): SharedPreferences {
        return try {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()

            EncryptedSharedPreferences.create(
                appContext,
                PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (e: Exception) {
            Log.e(TAG, "Failed to initialize EncryptedSharedPreferences", e)
            throw IllegalStateException("Secure session storage unavailable", e)
        }
    }

    fun getAuthToken(): String? {
        return securePrefs?.getString(KEY_AUTH_TOKEN, null)
    }

    fun setAuthToken(token: String) {
        securePrefs?.edit()?.putString(KEY_AUTH_TOKEN, token)?.apply()
    }

    fun saveAuthToken(token: String) {
        setAuthToken(token)
    }

    fun clearSession() {
        securePrefs?.edit()?.clear()?.apply()
    }
}
