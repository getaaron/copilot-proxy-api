import { afterEach, describe, expect, mock, test } from "bun:test"
import { Hono } from "hono"

import type { Model, ModelsResponse } from "~/services/copilot/get-models"

import { state } from "~/lib/state"
import { modelRoutes } from "~/routes/models/route"

afterEach(() => {
  state.copilotToken = undefined
  state.showDisabledModels = false
  state.models = undefined
  mock.restore()
})

function createApp(): Hono {
  const app = new Hono()
  app.route("/v1/models", modelRoutes)
  return app
}

function cacheTestModels(): void {
  state.models = {
    object: "list",
    data: [
      {
        id: "gpt-5.5",
        object: "model",
        name: "GPT-5.5",
        model_picker_enabled: true,
        preview: false,
        vendor: "openai",
        version: "1",
        supported_endpoints: ["/responses"],
        capabilities: {
          family: "gpt-5.5",
          limits: {},
          object: "model_capabilities",
          supports: {
            parallel_tool_calls: true,
            reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
          },
          tokenizer: "o200k_base",
          type: "chat",
        },
      },
    ],
  } satisfies ModelsResponse
}

function firstCachedModel(): Model {
  const model = state.models?.data[0]
  if (!model) throw new Error("Expected cached model")
  return model
}

describe("models route", () => {
  test("generates Codex limits and effort from the selected Copilot model", async () => {
    cacheTestModels()
    const model = state.models?.data[0]
    if (!model) throw new Error("Expected model")
    model.capabilities.limits = {
      max_context_window_tokens: 400000,
      max_prompt_tokens: 272000,
    }
    const response = await createApp().request(
      "/v1/models/gpt-5.5/codex-config",
    )
    const config = await response.text()
    expect(config).toContain("model_context_window = 400000")
    expect(config).toContain("model_auto_compact_token_limit = 244800")
    expect(config).toContain('model_reasoning_effort = "high"')
  })
  test("forwards Codex query parameters and preserves its native empty catalog", async () => {
    cacheTestModels()
    state.copilotToken = "test-token"
    const sourceModel = firstCachedModel()
    const fetchMock = mock((input: string | URL | Request) => {
      const requestUrl = input instanceof Request ? input.url : input.toString()
      expect(requestUrl).toBe(
        "https://api.githubcopilot.com/models?client_version=0.1.0&originator=codex",
      )
      const disabled = { ...sourceModel, id: "disabled" }
      disabled.policy = { state: "disabled", terms: "" }
      return Response.json({
        object: "list",
        data: [disabled, { ...sourceModel, id: "enabled" }],
      })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const response = await createApp().request(
      "/v1/models?client_version=0.1.0&originator=codex",
    )
    expect(await response.json()).toEqual({ models: [] })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test("forwards query parameters on ordinary model-list requests", async () => {
    cacheTestModels()
    const sourceModel = firstCachedModel()
    const disabled = { ...sourceModel, id: "disabled" }
    disabled.policy = { state: "disabled", terms: "" }
    const fetchMock = mock((input: string | URL | Request) => {
      const requestUrl = input instanceof Request ? input.url : input.toString()
      expect(requestUrl).toBe(
        "https://api.githubcopilot.com/models?filter=chat&filter=responses",
      )
      return Response.json({ object: "list", data: [sourceModel, disabled] })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const response = await createApp().request(
      "/v1/models?filter=chat&filter=responses",
    )
    const body = (await response.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((model) => model.id)).toEqual(["gpt-5.5"])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test("hides explicitly disabled models and keeps models without policy", async () => {
    cacheTestModels()
    const sourceModel = firstCachedModel()
    const disabled = { ...sourceModel, id: "disabled" }
    disabled.policy = { state: "disabled", terms: "Unavailable" }
    const unknown = { ...sourceModel, id: "unknown" }
    state.models?.data.push(disabled, unknown)

    const response = await createApp().request("/v1/models")
    const body = (await response.json()) as {
      data: Array<{ id: string }>
    }

    expect(body.data.map((model) => model.id)).toEqual(["gpt-5.5", "unknown"])
  })

  test("show-disabled-models includes disabled models", async () => {
    cacheTestModels()
    const disabled = { ...firstCachedModel(), id: "disabled" }
    disabled.policy = { state: "disabled", terms: "Unavailable" }
    state.models?.data.push(disabled)
    state.showDisabledModels = true

    const response = await createApp().request("/v1/models")
    const body = (await response.json()) as {
      data: Array<{ id: string }>
    }

    expect(body.data.map((model) => model.id)).toEqual(["gpt-5.5", "disabled"])
  })

  test("advertises Claude Code effort and thinking capabilities", async () => {
    state.models = {
      object: "list",
      data: [
        {
          id: "claude-opus-5",
          object: "model",
          name: "Claude Opus 5",
          model_picker_enabled: true,
          preview: false,
          vendor: "anthropic",
          version: "1",
          supported_endpoints: ["/chat/completions"],
          capabilities: {
            family: "claude-opus-5",
            limits: {},
            object: "model_capabilities",
            supports: {
              adaptive_thinking: true,
              reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
            },
            tokenizer: "cl100k_base",
            type: "chat",
          },
        },
      ],
    } satisfies ModelsResponse

    const response = await createApp().request("/v1/models")
    const body = (await response.json()) as {
      data: Array<{
        capabilities: unknown
        supported_capabilities: Array<string>
      }>
      has_more: boolean
      models?: unknown
      object: string
    }

    expect(response.status).toBe(200)
    expect(body.object).toBe("list")
    expect(body.has_more).toBe(false)
    expect(body.models).toBeUndefined()
    expect(body.data[0].capabilities).toEqual(state.models.data[0].capabilities)
    expect(body.data[0].supported_capabilities).toEqual([
      "effort",
      "xhigh_effort",
      "max_effort",
      "thinking",
      "adaptive_thinking",
      "interleaved_thinking",
    ])
  })
})
