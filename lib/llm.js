/** DSH LLM 服务封装：列出模型库、用选中的模型写 ComfyUI 提示词。
 *  只通过 ctx.get('llm') 访问宿主服务，不 import 任何 @deepseek-ai/* 包。 */

class LlmError extends Error {
  constructor(message, status = 503) {
    super(message)
    this.status = status
  }
}

export function getLlm(ctx) {
  let service
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm
  } catch {
    service = ctx?.llm
  }
  if (!service) throw new LlmError('当前 DSH 会话没有可用的 llm 服务', 503)
  return service
}

/** 当前默认选择的 { provider, model }。优先 agentDefaultModel，其次 llm 服务自身。 */
export function defaultSelection(ctx, service = getLlm(ctx)) {
  // agentDefaultModel.currentSelection() 是 DSH 文档里的默认模型来源
  for (const name of ['agentDefaultModel', 'defaultModel']) {
    try {
      const provider = typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
      if (provider && typeof provider.currentSelection === 'function') {
        const selection = provider.currentSelection()
        if (selection?.provider && selection?.model) {
          return { provider: String(selection.provider), model: String(selection.model) }
        }
      }
    } catch { /* ignore */ }
  }
  // 兜底：从 llm 服务读已配置选择（不同版本方法名不同）
  for (const method of ['currentSelection', 'getSelection', 'defaultRoute']) {
    try {
      if (typeof service[method] === 'function') {
        const selection = service[method]()
        if (selection?.provider && selection?.model) {
          return { provider: String(selection.provider), model: String(selection.model) }
        }
      }
    } catch { /* ignore */ }
  }
  return { provider: '', model: '' }
}

/** 列出 DSH 模型库：按 provider 分组，附默认选择。失败时返回空列表和错误说明，不抛出。 */
export async function listChatModels(ctx) {
  const service = getLlm(ctx)
  const fallback = defaultSelection(ctx, service)
  const groups = []
  let warning = ''
  const listProviders = typeof service.listProviders === 'function' ? service.listProviders() : []
  for (const provider of listProviders ?? []) {
    const id = typeof provider === 'string' ? provider : provider?.id
    if (!id) continue
    const name = (typeof provider === 'object' && provider.name) || id
    let models = []
    try {
      models = (await service.listModels(id)) ?? []
    } catch (error) {
      warning = warning || `部分 provider（${id}）模型读取失败：${error?.message ?? String(error)}`
    }
    groups.push({
      provider: String(id),
      name: String(name),
      models: models.map((model) => {
        const modelId = typeof model === 'string' ? model : model?.id
        return {
          id: String(modelId ?? ''),
          name: String((typeof model === 'object' && (model.name || model.displayName)) || modelId || ''),
        }
      }).filter((model) => model.id !== ''),
    })
  }
  if (groups.length === 0 && !warning) warning = 'DSH 模型库返回空列表，请先在 DSH 设置里配置模型 provider。'
  return { groups, default: fallback, warning }
}

/** 生成写提示词的系统提示。 */
const SYSTEM_PROMPT = [
  '你是 Stable Diffusion / Flux 提示词工程师。根据用户中文想法、当前正向与负向提示词、所用 checkpoint，',
  '输出一段可直接用于出图的英文提示词。要求：具体、视觉化、包含主体/外观/环境/光线/镜头/风格；',
  '如果是标签类模型（NoobAI/Illustrious/Pony/Anima）用逗号分隔的 danbooru 标签；',
  '如果是 Flux/SD3/Qwen 用自然英文描述。不要解释，不要 Markdown，只输出提示词正文。',
].join('')

function userPromptText(args) {
  const lines = [`用户想法：${String(args?.idea ?? '')}`]
  if (args?.positive) lines.push(`现有正向提示词：${String(args.positive)}`)
  if (args?.negative) lines.push(`现有负向提示词：${String(args.negative)}`)
  if (args?.checkpoint) lines.push(`当前模型：${String(args.checkpoint)}`)
  return lines.join('\n')
}

function buildMessages(args, inlineSystem = false) {
  const text = inlineSystem ? `${SYSTEM_PROMPT}\n\n${userPromptText(args)}` : userPromptText(args)
  return [{ role: 'user', content: [{ type: 'text', text }] }]
}

// DSH 0.2.2 的 llm.stream 把供应商错误/超限变成 finish chunk，而不是抛异常。
// 全部收集起来，避免把所有失败都误报成「AI 没有返回提示词内容」。
async function collectStream(service, request) {
  const state = { text: '', blockTexts: [], reasoning: '', finish: null }
  for await (const chunk of service.stream(request)) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') state.text += chunk.text
    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') state.reasoning += chunk.text
    else if (chunk.type === 'block-end') {
      const block = chunk.block
      if ((block?.kind === 'text' || block?.type === 'text') && typeof block.text === 'string') state.blockTexts.push(block.text)
    } else if (chunk.type === 'finish') state.finish = chunk.reason ?? null
  }
  // 少数适配器只发完整 block，不发 delta。
  if (state.text.trim() === '' && state.blockTexts.length > 0) state.text = state.blockTexts.join('')
  return state
}

function finishKind(finish) {
  return typeof finish === 'string' ? finish : (finish?.kind ?? '')
}

function finishMessage(state) {
  const kind = finishKind(state.finish)
  const failure = state.finish?.failure
  const detail = [failure?.message, failure?.code].filter(Boolean).join(' · ')
  if (kind === 'error' || kind === 'aborted') {
    return `模型调用失败：${detail || kind}`
  }
  if (kind === 'max-tokens') {
    return '模型达到输出上限，没有返回提示词' + (state.reasoning ? '（只输出了思考内容）' : '') + '；请换非推理模型或重试'
  }
  if (kind === 'tool-calls') return '模型返回了工具调用而不是提示词，请换普通对话模型重试'
  return 'AI 没有返回提示词内容' + (state.reasoning ? '（模型只输出了思考内容，可换非推理模型重试）' : '')
}

/** 用 DSH 会话模型（或显式指定）写提示词。
 *  provider/model 均省略时，回退到 DSH 默认选择；仍拿不到才报错。 */
export async function writePromptWith(ctx, args = {}, options = {}) {
  const service = getLlm(ctx)
  if (typeof service.stream !== 'function') throw new LlmError('llm 服务不支持 stream()', 503)
  const fallback = defaultSelection(ctx, service)
  const provider = String(args.provider ?? options.configProvider ?? fallback.provider ?? '').trim()
  const model = String(args.model ?? options.configModel ?? fallback.model ?? '').trim()
  if (!provider || !model) {
    throw new LlmError('没解析到模型，请先在 DSH 设置里配置模型，或在面板里选择一个模型', 400)
  }
  const signal = options.signal ?? AbortSignal.timeout(60_000)
  const request = {
    provider,
    model,
    system: SYSTEM_PROMPT,
    messages: buildMessages(args),
    signal,
  }
  let state = await collectStream(service, request)
  // 兼容忽略 system 字段的模型：把要求直接拼进用户消息，再试一次。
  // 明确的供应商错误/超限不重试，直接把真实原因回显给用户。
  if (state.text.trim() === '' && !['error', 'aborted', 'max-tokens', 'tool-calls'].includes(finishKind(state.finish))) {
    const { system: _system, ...withoutSystem } = request
    state = await collectStream(service, { ...withoutSystem, messages: buildMessages(args, true) })
  }
  if (state.text.trim() === '') throw new LlmError(finishMessage(state), 502)
  return state.text.trim()
}
