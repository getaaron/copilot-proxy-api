import { Hono } from "hono"

import { forwardError } from "~/lib/error"
import { getModelContextLimit, getModelPromptLimit } from "~/lib/model-limits"
import { state } from "~/lib/state"
import { cacheModels } from "~/lib/utils"
import { getModels } from "~/services/copilot/get-models"

export const modelRoutes = new Hono()

modelRoutes.get("/:id/codex-config", (c) => {
  const model = state.models?.data.find((item) => item.id === c.req.param("id"))
  if (!model) return c.json({ error: { message: "Model not found" } }, 404)
  if (
    model.supported_endpoints
    && !model.supported_endpoints.includes("/responses")
  ) {
    return c.json(
      { error: { message: "Model does not support Responses" } },
      400,
    )
  }
  const context = getModelContextLimit(model.id, model.capabilities.limits)
  const prompt = getModelPromptLimit(model.id, model.capabilities.limits)
  const efforts = model.capabilities.supports.reasoning_effort
  const effort = efforts?.includes("high") ? "high" : efforts?.[0]
  const settings = [
    `model = ${JSON.stringify(model.id)}`,
    'model_provider = "copilot_proxy"',
    `model_context_window = ${context}`,
    `model_auto_compact_token_limit = ${Math.floor(Math.min(context, prompt) * 0.9)}`,
  ]
  if (effort)
    settings.push(`model_reasoning_effort = ${JSON.stringify(effort)}`)
  return c.text(settings.join("\n") + "\n")
})

modelRoutes.get("/", async (c) => {
  try {
    const query = new URL(c.req.url).searchParams
    const upstream = query.size > 0 ? await getModels(query) : undefined

    // Codex appends client_version and expects its own model-catalog schema.
    // An empty catalog keeps Codex's bundled metadata and instructions; partial
    // remote entries would replace them instead of merging individual fields.
    if (query.has("client_version")) {
      return c.json({ models: [] })
    }

    if (!upstream && !state.models) {
      // This should be handled by startup logic, but as a fallback.
      await cacheModels()
    }

    const models = toOpenAiModelList(
      filterDisabledModels(upstream?.data ?? state.models?.data ?? []),
    )

    return c.json({
      object: "list",
      data: models,
      has_more: false,
    })
  } catch (error) {
    return await forwardError(c, error)
  }
})

function filterDisabledModels(
  models: Array<NonNullable<typeof state.models>["data"][number]>,
) {
  return state.showDisabledModels ? models : (
      models.filter((model) => model.policy?.state !== "disabled")
    )
}

function toOpenAiModelList(
  models: Array<NonNullable<typeof state.models>["data"][number]>,
) {
  return models.map((model) => ({
    id: model.id,
    object: "model",
    type: "model",
    created: 0,
    created_at: new Date(0).toISOString(),
    owned_by: model.vendor,
    display_name: model.name,
    capabilities: model.capabilities,
    supported_endpoints: model.supported_endpoints,
    supported_capabilities: inferClaudeCodeCapabilities(model),
  }))
}

function inferClaudeCodeCapabilities(
  model: NonNullable<typeof state.models>["data"][number],
): Array<string> {
  const capabilities = new Set<string>()
  const supports = model.capabilities.supports

  if (supports.reasoning_effort?.length) {
    capabilities.add("effort")
    if (supports.reasoning_effort.includes("xhigh")) {
      capabilities.add("xhigh_effort")
    }
    if (supports.reasoning_effort.includes("max")) {
      capabilities.add("max_effort")
    }
  }

  if (supports.adaptive_thinking) {
    capabilities.add("thinking")
    capabilities.add("adaptive_thinking")
    capabilities.add("interleaved_thinking")
  }

  return [...capabilities]
}
