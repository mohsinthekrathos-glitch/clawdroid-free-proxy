package providers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestNewAnyLLMAdapter_KeylessProxyAndToolCalling(t *testing.T) {
	var seenModel string
	var seenToolsLen int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
		var body struct {
			Model string                   `json:"model"`
			Tools []map[string]interface{} `json:"tools"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode request: %v", err)
		}
		seenModel = body.Model
		seenToolsLen = len(body.Tools)

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"id":      "chatcmpl-mock",
			"object":  "chat.completion",
			"created": 1700000000,
			"model":   body.Model,
			"choices": []map[string]interface{}{
				{
					"index": 0,
					"message": map[string]interface{}{
						"role":    "assistant",
						"content": nil,
						"tool_calls": []map[string]interface{}{
							{
								"id":   "call_123",
								"type": "function",
								"function": map[string]interface{}{
									"name":      "web_search",
									"arguments": `{"query":"test"}`,
								},
							},
						},
					},
					"finish_reason": "tool_calls",
				},
			},
		})
	}))
	defer srv.Close()

	adapter, err := NewAnyLLMAdapter("auto", "", srv.URL+"/v1")
	if err != nil {
		t.Fatalf("NewAnyLLMAdapter failed: %v", err)
	}
	if adapter.GetDefaultModel() != "openai/auto" {
		t.Fatalf("GetDefaultModel() = %q, want openai/auto", adapter.GetDefaultModel())
	}

	resp, err := adapter.Chat(
		context.Background(),
		[]Message{{Role: "user", Content: "search test"}},
		[]ToolDefinition{{
			Type: "function",
			Function: ToolFunctionDefinition{
				Name:        "web_search",
				Description: "Search the web",
				Parameters:  map[string]interface{}{"type": "object"},
			},
		}},
		"openai/auto",
		nil,
	)
	if err != nil {
		t.Fatalf("Chat failed: %v", err)
	}
	if seenModel != "auto" {
		t.Errorf("upstream model = %q, want auto", seenModel)
	}
	if seenToolsLen != 1 {
		t.Errorf("upstream tools len = %d, want 1", seenToolsLen)
	}
	if len(resp.ToolCalls) != 1 || resp.ToolCalls[0].Name != "web_search" {
		t.Errorf("unexpected tool calls: %+v", resp.ToolCalls)
	}
}
