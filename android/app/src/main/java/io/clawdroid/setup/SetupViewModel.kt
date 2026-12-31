package io.clawdroid.setup

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.clawdroid.backend.api.GatewaySettings
import io.clawdroid.backend.api.GatewaySettingsStore
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID

const val DEFAULT_PROXY_BASE_URL = "https://clawdroid-free-proxy.workers.dev/v1"
const val DEFAULT_PROXY_MODEL = "openai/auto"

val FREE_MODEL_PRESETS = listOf(
    "auto",
    "gemini-flash",
    "llama-3.3-70b",
    "gpt-oss-120b",
    "qwen-3.6-27b",
    "gpt-4.1-mini",
    "openrouter-free",
    "mistral-small",
    "pollinations",
)

data class SetupUiState(
    val currentStep: Int = 0,
    val loading: Boolean = false,
    val error: String? = null,
    // Step 1: Gateway
    val gatewayPort: String = "18790",
    val gatewayApiKey: String = "",
    val step1Done: Boolean = false,
    // Step 2: LLM
    val llmModel: String = DEFAULT_PROXY_MODEL,
    val llmApiKey: String = "",
    val llmBaseUrl: String = DEFAULT_PROXY_BASE_URL,
    val proxyTesting: Boolean = false,
    val proxyStatusMessage: String? = null,
    val proxyStatusOk: Boolean? = null,
    val step2Skipped: Boolean = false,
    // Step 3: Workspace
    val workspace: String = "",
    val dataDir: String = "",
    val step3Skipped: Boolean = false,
) {
    val gatewayPortError: String?
        get() {
            if (gatewayPort.isEmpty()) return null
            val port = gatewayPort.toIntOrNull() ?: return "Invalid number"
            return if (port !in 1..65535) "1-65535" else null
        }

    val canProceedStep1: Boolean
        get() = gatewayPort.isNotEmpty() && gatewayPortError == null && gatewayApiKey.isNotEmpty()
}

class SetupViewModel(
    private val setupApiClient: SetupApiClient,
    private val settingsStore: GatewaySettingsStore,
) : ViewModel() {

    private val _uiState = MutableStateFlow(SetupUiState())
    val uiState: StateFlow<SetupUiState> = _uiState.asStateFlow()

    fun onGatewayPortChange(value: String) {
        if (value.isEmpty() || value.toIntOrNull() != null) {
            _uiState.update { it.copy(gatewayPort = value, error = null) }
        }
    }

    fun onGatewayApiKeyChange(value: String) {
        _uiState.update { it.copy(gatewayApiKey = value, error = null) }
    }

    fun generateApiKey() {
        _uiState.update { it.copy(gatewayApiKey = UUID.randomUUID().toString(), error = null) }
    }

    fun onLlmModelChange(value: String) = _uiState.update { it.copy(llmModel = value) }
    fun onLlmModelPresetSelected(alias: String) = _uiState.update { it.copy(llmModel = "openai/$alias") }
    fun onLlmApiKeyChange(value: String) = _uiState.update { it.copy(llmApiKey = value) }
    fun onLlmBaseUrlChange(value: String) = _uiState.update {
        it.copy(llmBaseUrl = value, proxyStatusMessage = null, proxyStatusOk = null)
    }

    fun resetProxyUrlToDefault() = _uiState.update {
        it.copy(
            llmBaseUrl = DEFAULT_PROXY_BASE_URL,
            llmModel = DEFAULT_PROXY_MODEL,
            proxyStatusMessage = null,
            proxyStatusOk = null,
        )
    }

    fun testProxyConnection() {
        val rawUrl = _uiState.value.llmBaseUrl.trim().trimEnd('/')
        if (rawUrl.isEmpty()) {
            _uiState.update { it.copy(proxyStatusOk = false, proxyStatusMessage = "Enter a proxy Base URL first") }
            return
        }
        val healthUrl = rawUrl.removeSuffix("/v1") + "/health"
        viewModelScope.launch {
            _uiState.update { it.copy(proxyTesting = true, proxyStatusMessage = null, proxyStatusOk = null) }
            val client = HttpClient(OkHttp)
            try {
                val res = client.get(healthUrl)
                if (res.status.isSuccess()) {
                    val json = Json.parseToJsonElement(res.bodyAsText()).jsonObject
                    val providerCount = json["providers"]?.jsonArray?.size ?: 0
                    val authReq = json["authRequired"]?.jsonPrimitive?.content == "true"
                    val note = if (authReq) " (token required)" else " (public free access)"
                    _uiState.update {
                        it.copy(
                            proxyTesting = false,
                            proxyStatusOk = true,
                            proxyStatusMessage = "Connected · $providerCount providers ready$note",
                        )
                    }
                } else {
                    _uiState.update {
                        it.copy(
                            proxyTesting = false,
                            proxyStatusOk = false,
                            proxyStatusMessage = "Proxy returned HTTP ${res.status.value}",
                        )
                    }
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        proxyTesting = false,
                        proxyStatusOk = false,
                        proxyStatusMessage = e.message ?: "Connection failed",
                    )
                }
            } finally {
                client.close()
            }
        }
    }

    fun onWorkspaceChange(value: String) = _uiState.update { it.copy(workspace = value) }
    fun onDataDirChange(value: String) = _uiState.update { it.copy(dataDir = value) }



    fun submitInit() {
        val state = _uiState.value
        if (!state.canProceedStep1) return
        _uiState.update { it.copy(step1Done = true, currentStep = 1) }
    }

    fun skipStep(step: Int) {
        _uiState.update {
            when (step) {
                2 -> it.copy(step2Skipped = true, currentStep = 2)
                3 -> it.copy(step3Skipped = true, currentStep = 3)
                else -> it
            }
        }
    }

    fun nextStep(step: Int) {
        _uiState.update { it.copy(currentStep = step) }
    }

    fun previousStep() {
        _uiState.update {
            if (it.currentStep > 0) it.copy(currentStep = it.currentStep - 1) else it
        }
    }

    fun submitComplete(onComplete: () -> Unit) {
        viewModelScope.launch {
            val state = _uiState.value
            if (state.loading) return@launch

            _uiState.update { it.copy(loading = true, error = null) }

            try {
                // 1. Create config.json with gateway settings
                val port = state.gatewayPort.toIntOrNull() ?: 18790
                val initBody = buildJsonObject {
                    put("gateway", buildJsonObject {
                        put("port", JsonPrimitive(port))
                        put("api_key", JsonPrimitive(state.gatewayApiKey))
                    })
                }
                setupApiClient.init(initBody)

                // 2. Merge remaining settings into config.json
                // Pass the new apiKey directly so the request can authenticate
                // without updating settingsStore yet (which would trigger a
                // process restart and kill the gateway mid-request).
                val completeBody = buildJsonObject {
                    if (!state.step2Skipped) {
                        put("llm", buildJsonObject {
                            if (state.llmModel.isNotBlank()) put("model", JsonPrimitive(state.llmModel))
                            if (state.llmApiKey.isNotBlank()) put("api_key", JsonPrimitive(state.llmApiKey))
                            if (state.llmBaseUrl.isNotBlank()) put("base_url", JsonPrimitive(state.llmBaseUrl))
                        })
                    }
                    if (!state.step3Skipped) {
                        put("agents", buildJsonObject {
                            put("defaults", buildJsonObject {
                                if (state.workspace.isNotBlank()) put("workspace", JsonPrimitive(state.workspace))
                                if (state.dataDir.isNotBlank()) put("data_dir", JsonPrimitive(state.dataDir))
                            })
                        })
                    }
                }
                setupApiClient.complete(completeBody, overrideApiKey = state.gatewayApiKey)

                // 3. Persist gateway settings locally (triggers process restart)
                settingsStore.update(GatewaySettings(httpPort = port, apiKey = state.gatewayApiKey))

                _uiState.update { it.copy(loading = false) }
                onComplete()
            } catch (e: Exception) {
                _uiState.update { it.copy(loading = false, error = e.message ?: "Setup failed") }
            }
        }
    }
}
