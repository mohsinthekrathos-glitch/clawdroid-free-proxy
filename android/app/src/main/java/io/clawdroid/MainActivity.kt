package io.clawdroid

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.navigation
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import io.clawdroid.backend.config.ConfigApiClient
import io.clawdroid.backend.config.ConfigSectionDetailScreen
import io.clawdroid.backend.config.ConfigSectionListScreen
import io.clawdroid.backend.config.ConfigViewModel
import io.clawdroid.core.data.remote.WebSocketClient
import io.clawdroid.core.ui.theme.ClawDroidTheme
import io.clawdroid.feature.chat.screen.ChatScreen
import io.clawdroid.feature.chat.screen.SettingsScreen
import io.clawdroid.navigation.NavRoutes
import io.clawdroid.settings.AppSettingsScreen
import io.clawdroid.setup.FREE_MODEL_PRESETS
import io.clawdroid.setup.SetupWizardScreen
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.koin.androidx.compose.koinViewModel
import org.koin.compose.koinInject

class MainActivity : ComponentActivity() {

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* User choice recorded; no further action needed. */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestNotificationPermissionIfNeeded()
        enableEdgeToEdge()
        setContent {
            ClawDroidTheme {
                val navController = rememberNavController()
                val wsClient: WebSocketClient = koinInject()
                val configApiClient: ConfigApiClient = koinInject()
                val scope = rememberCoroutineScope()

                var activeModel by remember { mutableStateOf("auto") }
                var availableModels by remember { mutableStateOf(FREE_MODEL_PRESETS) }

                LaunchedEffect(Unit) {
                    runCatching {
                        val cfg = configApiClient.getConfig()
                        val llmObj = cfg["llm"]?.jsonObject
                        val rawModel = llmObj?.get("model")?.jsonPrimitive?.contentOrNull.orEmpty()
                        if (rawModel.isNotBlank()) {
                            activeModel = rawModel.removePrefix("openai/")
                        }
                        val baseUrl = llmObj?.get("base_url")?.jsonPrimitive?.contentOrNull
                            ?.trim()?.trimEnd('/').orEmpty()
                        val apiKey = llmObj?.get("api_key")?.jsonPrimitive?.contentOrNull.orEmpty()
                        if (baseUrl.isNotEmpty()) {
                            val http = HttpClient(OkHttp)
                            try {
                                val res = http.get("$baseUrl/models") {
                                    if (apiKey.isNotEmpty()) {
                                        header("Authorization", "Bearer $apiKey")
                                    }
                                }
                                if (res.status.isSuccess()) {
                                    val ids = Json.parseToJsonElement(res.bodyAsText())
                                        .jsonObject["data"]
                                        ?.jsonArray
                                        ?.mapNotNull { it.jsonObject["id"]?.jsonPrimitive?.contentOrNull }
                                        .orEmpty()
                                    if (ids.isNotEmpty()) {
                                        availableModels = ids
                                    }
                                }
                            } finally {
                                http.close()
                            }
                        }
                    }
                }

                // Observe setup_required state from server
                LaunchedEffect(Unit) {
                    wsClient.setupRequired.collect { required ->
                        if (required) {
                            val current = navController.currentDestination?.route
                            if (current != NavRoutes.SETUP) {
                                navController.navigate(NavRoutes.SETUP) {
                                    launchSingleTop = true
                                }
                            }
                        }
                    }
                }

                NavHost(navController = navController, startDestination = NavRoutes.CHAT) {
                    composable(NavRoutes.CHAT) {
                        ChatScreen(
                            onNavigateToSettings = { navController.navigate(NavRoutes.SETTINGS) },
                            currentModel = activeModel,
                            availableModels = availableModels,
                            onModelSelected = { modelId ->
                                val previous = activeModel
                                activeModel = modelId
                                scope.launch {
                                    runCatching {
                                        val payload = buildJsonObject {
                                            put("llm", buildJsonObject {
                                                put("model", JsonPrimitive("openai/$modelId"))
                                            })
                                        }
                                        configApiClient.saveConfig(payload)
                                    }.onSuccess {
                                        Toast.makeText(
                                            this@MainActivity,
                                            "Model switched to $modelId",
                                            Toast.LENGTH_SHORT,
                                        ).show()
                                    }.onFailure { err ->
                                        activeModel = previous
                                        Toast.makeText(
                                            this@MainActivity,
                                            "Failed to switch model: ${err.message ?: "error"}",
                                            Toast.LENGTH_SHORT,
                                        ).show()
                                    }
                                }
                            },
                        )
                    }
                    composable(NavRoutes.SETTINGS) {
                        SettingsScreen(
                            onNavigateBack = { navController.popBackStack() },
                            onNavigateToBackendSettings = { navController.navigate(NavRoutes.BACKEND_SETTINGS) },
                            onNavigateToAppSettings = { navController.navigate(NavRoutes.appSettings()) },
                        )
                    }
                    navigation(
                        route = NavRoutes.BACKEND_SETTINGS,
                        startDestination = NavRoutes.BACKEND_SETTINGS_LIST,
                    ) {
                        composable(NavRoutes.BACKEND_SETTINGS_LIST) { entry ->
                            val parentEntry = remember(entry) {
                                navController.getBackStackEntry(NavRoutes.BACKEND_SETTINGS)
                            }
                            val viewModel: ConfigViewModel = koinViewModel(viewModelStoreOwner = parentEntry)
                            ConfigSectionListScreen(
                                onNavigateBack = { navController.popBackStack() },
                                onSectionSelected = { sectionKey ->
                                    navController.navigate("backend_settings/$sectionKey")
                                },
                                onNavigateToAppSettings = {
                                    navController.navigate(NavRoutes.appSettings(localOnly = true))
                                },
                                viewModel = viewModel,
                            )
                        }
                        composable(
                            NavRoutes.BACKEND_SETTINGS_SECTION,
                            arguments = listOf(navArgument("sectionKey") { type = NavType.StringType }),
                        ) { entry ->
                            val parentEntry = remember(entry) {
                                navController.getBackStackEntry(NavRoutes.BACKEND_SETTINGS)
                            }
                            val viewModel: ConfigViewModel = koinViewModel(viewModelStoreOwner = parentEntry)
                            ConfigSectionDetailScreen(
                                sectionKey = entry.arguments?.getString("sectionKey") ?: "",
                                onNavigateBack = { navController.popBackStack() },
                                viewModel = viewModel,
                            )
                        }
                    }
                    composable(
                        NavRoutes.APP_SETTINGS,
                        arguments = listOf(
                            navArgument("localOnly") {
                                type = NavType.BoolType
                                defaultValue = false
                            },
                        ),
                    ) {
                        AppSettingsScreen(
                            onNavigateBack = { navController.popBackStack() },
                        )
                    }
                    composable(NavRoutes.SETUP) {
                        SetupWizardScreen(
                            onSetupComplete = {
                                navController.navigate(NavRoutes.CHAT) {
                                    popUpTo(NavRoutes.CHAT) { inclusive = true }
                                }
                            },
                        )
                    }
                }
            }
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }
}
