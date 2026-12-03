/**
 * gpu-swap-image — 本地模型路由（Host 半边的一个独立模块）
 *
 * 目的：把 llama-server 正在提供的模型，按「一条一条」的粒度并进 DSH 的
 *       llm-pi-ai provider `qwen3-local`，而不是整表替换。
 *
 * 三条硬约束（都来自实测，别改回去）：
 *  1. 落盘走 **platform 层** `$DSH_HOME/cordis.patch.yml`，只写单条覆盖：
 *       - id: qwen3-local
 *         name: '@deepseek-ai/dsh-llm-pi-ai'
 *         config:
 *           providers:
 *             qwen3-local:
 *               models:
 *                 - id: xxx            # ← 一条只代表一个模型
 *                   name: ...
 *      applyPatches 对非 insert 补丁是「按键覆盖 target[key] = value」，数组是整体替换的，
 *      所以要让「其它模型不动」，每个模型各自占一条补丁、只写自己那一个元素。
 *  2. 生效不必重启：cordis 的 fiber.config 是 raw config，Entry.update() 会走
 *      fiber.update → resolveConfig() 重新跑一遍 schema，然后 emit loader/volatile-update。
 *  3. 没有内置目录的 provider（qwen3-local 就是）在 strict 校验下必须自带 models 表，
 *      且不能同时给 modelOverrides —— 所以每条补丁都只碰 models 一个键。
 */
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/* ------------------------------------------------------------------ 常量 */

export const PROVIDER_ID = 'qwen3-local'
export const PROVIDER_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai'
/**
 * 覆盖式补丁的目标条目 id。
 * 实测：cordis patch 的 id 是「被覆盖的那条 loader 条目」，而 qwen3-local 是
 * llm-pi-ai 条目 config.providers 下的一个键 —— 所以目标必须是 llm-pi-ai。
 * 写成 qwen3-local 会得到 `patch: entry qwen3-local not found`，整条被跳过。
 */
export const PROVIDER_TARGET_ID = 'llm-pi-ai'
/** 默认上下文窗口的一半：llama-server 没有「最大输出」这个概念，只能自己定。 */
export const DEFAULT_MAX_TOKENS_RATIO = 0.5

/* ------------------------------------------------------------------ 常量 */

/** 解析 YAML 标量（只覆盖 patch 文件里会出现的形态）。 */
export function parseScalar(raw) {
  const s = String(raw ?? '').trim()
  if (s === '' || s === '~' || s === 'null') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10)
  if (/^-?\d*\.\d+$/.test(s)) return Number.parseFloat(s)
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return s.slice(1, -1)
  return s
}

export function quoteScalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const s = String(value)
  if (s === '') return "''"
  // YAML 里 `@` / 反引号 / `,[]{}#&*!|>'"%` 开头、或含 `: `/` #` 的标量不能直接裸写
  if (/^[A-Za-z0-9_./+\-]/.test(s) && /^[A-Za-z0-9_./@:+\- ]*$/.test(s) && !/: | #|:$/.test(s) && !/^[-+]?\d*\.?\d+$/.test(s) && !/^(true|false|null|~)$/.test(s)) return s
  return `'${s.replace(/'/g, "''")}'`
}

/** 按缩进把一行拆成 { indent, text }；空行/注释返回 null。 */
function splitLine(line) {
  if (!/^[ ]*[^\s#]/.test(line)) return null
  const indent = /^[ ]*/.exec(line)[0].length
  return { indent, text: line.slice(indent) }
}

/**
 * 解析 cordis.patch.yml 的顶层操作列表。
 * 返回 [{ kind:'insert'|'patch', id, name, insertId, startLine, endLine, elementLines }]
 * —— 只认两份写入端会出现的结构：`- insert:`（可能带 `id:`）与「覆盖式条目」。
 */
export function parsePatchOps(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const ops = []
  let cur = null
  const flush = (endLine) => {
    if (cur) {
      cur.endLine = endLine
      ops.push(cur)
    }
    cur = null
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const parsed = splitLine(line)
    if (!parsed) {
      if (cur) cur.lines.push(line)
      continue
    }
    if (parsed.indent === 0 && /^-\s/.test(parsed.text)) {
      flush(i - 1)
      cur = {
        kind: 'patch',
        id: undefined,
        name: undefined,
        insertId: undefined,
        startLine: i,
        endLine: i,
        elementLines: [],
        lines: [line],
      }
      const head = parsed.text.replace(/^-\s+/, '')
      if (head === 'insert:' || /^insert:\s+/.test(head) || /^insert:\s*$/.test(head)) {
        cur.kind = 'insert'
        const v = parseScalar(head.slice('insert:'.length))
        cur.insertId = v === null ? undefined : v
        cur.endLine = i
        continue
      }
      if (head === '' || head === 'insert') {
        // 裸 `- ` 开头的 list（insert 的条目）交给下游逐行解析
        cur.kind = 'list'
        cur.endLine = i
        continue
      }
      // 覆盖式条目：`- id: xxx` / `- name: xxx` 或更复杂的 `- { ... }`
      cur.kind = 'patch'
      const colon = head.indexOf(':')
      if (colon > 0) {
        const k = head.slice(0, colon).trim()
        const rest = head.slice(colon + 1)
        if (k === 'id') cur.id = parseScalar(rest) ?? undefined
        if (k === 'name') cur.name = parseScalar(rest) ?? undefined
      }
      continue
    }
    if (cur) cur.lines.push(line)
    if (!cur) continue
    if (cur.kind === 'patch' && parsed.indent === 2) {
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(parsed.text)
      if (m) {
        const v = parseScalar(m[2])
        if (m[1] === 'id' && v != null && cur.id === undefined) cur.id = v
        if (m[1] === 'name' && v != null && cur.name === undefined) cur.name = v
      }
    } else if (cur.kind === 'insert' && /^-\s/.test(parsed.text)) {
      // insert 里每个 `- id:` 都是一条被插入的条目；只记第一条（本插件自己写的就是一条）
      const m = /^-\s+id:\s*(.*)$/.exec(parsed.text)
      if (m) {
        const v = parseScalar(m[1])
        if (v != null && cur.elementId === undefined) cur.elementId = v
      }
    }
    cur.endLine = i
  }
  flush(lines.length - 1)
  return ops
}

/**
 * 把一段文本里出现的所有条目 id 按顺序列出来（insert 里的条目 + 覆盖式补丁的 id）。
 * 用来判断「某个 entry id 已经被谁占用」，避免两条 insert 撞同一个 id。
 */
export function entryIds(text) {
  const ids = []
  for (const op of parsePatchOps(text)) {
    if (op.kind === 'insert') {
      for (const el of parseInsertElements(op)) ids.push(el.id)
    } else if (op.kind === 'patch' && op.id) {
      ids.push(op.id)
    }
  }
  return ids.filter(Boolean)
}

/**
 * 把一条 insert 操作拆成若干被插入的条目：`{ id, name, lines, startLine }`（行号是文件内绝对行号）。
 * 只认 `- id:` 开头的 element；`- insert:` 下没有 id 的写法宿主也会跳过，这里直接忽略。
 */
export function parseInsertElements(op) {
  const lines = op.lines ?? []
  const base = op.startLine
  const out = []
  let cur = null
  let elemIndent = -1
  for (let i = 0; i < lines.length; i++) {
    const p = splitLine(lines[i])
    if (!p) {
      if (cur) cur.lines.push(lines[i])
      continue
    }
    if (/^-\s+(id|id:)/.test(p.text) || /^-\s*$/.test(p.text)) {
      if (elemIndent < 0) elemIndent = p.indent
      if (p.indent === elemIndent) {
        if (cur) out.push(cur)
        cur = { id: undefined, name: undefined, lines: [lines[i]], startLine: base + i }
        const m = /^-\s+id:\s*(.*)$/.exec(p.text)
        if (m) cur.id = parseScalar(m[1]) ?? undefined
        continue
      }
    }
    if (!cur) continue
    cur.lines.push(lines[i])
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(p.text)
    if (m && m[1] === 'id' && cur.id === undefined) cur.id = parseScalar(m[2]) ?? undefined
    if (m && m[1] === 'name' && cur.name === undefined) cur.name = parseScalar(m[2]) ?? undefined
  }
  if (cur) out.push(cur)
  return out.filter((el) => typeof el.id === 'string' && el.id.length > 0)
}

/**
 * 在一段补丁文本里找出「某个 provider 所在的那一行」，并把它所在的整段（insert 元素或覆盖条目）读出来。
 * 只读不写——写永远落在 platform 层。
 *
 * 三种来源都认：
 *   - profile 层 `- insert: → - id: llm-pi-ai → config.providers.<pid>`（入口 id 常是 provider 名本身）
 *   - 插件插入的 `- insert: → - id: route-qwen3-local-xxx → config.providers.<pid>`
 *   - 覆盖式 `- id: <entry> → config.providers.<pid>`
 */
export function readModelsFromPatchText(text, providerId = PROVIDER_ID) {
  const source = String(text ?? '')
  const lines = source.split(/\r?\n/)
  const segs = []
  for (const op of parsePatchOps(source)) {
    if (op.kind === 'insert') {
      for (const el of parseInsertElements(op)) segs.push({ entryId: el.id, entryName: el.name, startLine: el.startLine, body: el.lines })
    } else if (op.kind === 'patch' && op.id) {
      segs.push({ entryId: op.id, entryName: op.name, startLine: op.startLine, body: op.lines })
    }
  }
  for (const seg of segs) {
    const layer = collectKeys(seg.body.join('\n'))
    if (layer.providerLine < 0) continue
    if (!layer.models.length && Object.keys(layer.provider).length === 0) continue
    return {
      ...layer,
      entryId: seg.entryId,
      entryName: seg.entryName,
      blockText: seg.body.join('\n'),
      startLine: seg.startLine,
      endLine: seg.startLine + seg.body.length - 1,
      lines,
    }
  }
  return null
}

/**
 * 收集一段 YAML（条目片段，缩进各不相同）里 `providers.<PROVIDER_ID>` 下的键。
 * 只关心：displayName / api / baseURL / apiKeyEnv / models[*]。
 * 注意：先认 models，再认 provider 级字段——两段分支不能互相吃掉。
 */
function collectKeys(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const out = {
    provider: {},
    models: [],
    providerLine: -1,
    modelsLine: -1,
    entryLine: -1,
  }
  let providerIndent = -1
  let modelsIndent = -1
  let inModels = false
  let pending = null
  const flushPending = () => {
    if (pending) out.models.push(pending)
    pending = null
  }
  for (let i = 0; i < lines.length; i++) {
    const p = splitLine(lines[i])
    if (!p) continue

    if (inModels) {
      // 回到 provider 的键层级（等于或更浅）→ 离开 models 与 provider
      if (p.indent <= modelsIndent) {
        inModels = false
        modelsIndent = -1
        out.providerLine = -1
        providerIndent = -1
        flushPending()
        continue
      }
      // models 列表：缩进比 `models:` 深的所有行都归它
      if (p.indent > modelsIndent) {
        const itemHead = /^-\s+(.*)$/.exec(p.text)
        if (itemHead) {
          flushPending()
          pending = {}
          const km = /^([A-Za-z0-9_$.-]+):\s*(.*)$/.exec(itemHead[1])
          if (km) pending[km[1]] = parseScalar(km[2])
          continue
        }
        if (pending) {
          const km = /^([A-Za-z0-9_$.-]+):\s*(.*)$/.exec(p.text)
          if (km) pending[km[1]] = parseScalar(km[2])
        }
        continue
      }
      inModels = false
      flushPending()
    }

    const keyed = /^([A-Za-z0-9_$.-]+):\s*(.*)$/.exec(p.text)
    if (!keyed) continue
    const [, key, rest] = keyed

    if (out.providerLine < 0) {
      // 找 provider 块：`<PROVIDER_ID>:` 且下面还有内容
      if (key === PROVIDER_ID && rest.trim() === '') {
        out.providerLine = i
        providerIndent = p.indent
      }
      continue
    }
    // 已经离开 provider 块（同级或更浅的键）就停
    if (p.indent <= providerIndent) {
      out.providerLine = -1
      providerIndent = -1
      continue
    }
    if (key === 'models' && rest.trim() === '') {
      inModels = true
      modelsIndent = p.indent
      out.modelsLine = i
      continue
    }
    // 同一层上出现和 provider 同名的键 → 说明已经离开它了（providers 表里下一个就是同缩进）
    if (key === PROVIDER_ID) {
      out.providerLine = -1
      providerIndent = -1
      continue
    }
    out.provider[key] = parseScalar(rest)
  }
  flushPending()
  out.models = out.models.filter((m) => typeof m.id === 'string' && m.id.length > 0)
  return out
}

/**
 * 把 collectKeys 的结果按「一个 models 表」的语义喂给回调：
 * 先给 provider 级字段（api / baseURL / apiKeyEnv…），再逐条给模型。
 * 回调自己决定合并策略。
 */
export function collectProviderModels(layer, onModel) {
  for (const m of layer.models || []) onModel(m, 'model')
  return layer
}

/** 从一段 YAML 片段里取 `models:` 之后的 `- id:` 列表。 */
export function parseModelsList(lines) {
  const models = []
  let modelsIndent = -1
  let itemIndent = -1
  let pending = null
  for (const raw of lines) {
    const p = splitLine(raw)
    if (!p) continue
    if (modelsIndent < 0) {
      const m = /^models:\s*$/.exec(p.text)
      if (m) modelsIndent = p.indent
      continue
    }
    if (p.indent <= modelsIndent) break
    const isItem = /^-\s+/.test(p.text) || p.text === '-'
    if (isItem) {
      if (itemIndent < 0) itemIndent = p.indent
      if (p.indent === itemIndent) {
        if (pending) models.push(pending)
        pending = { id: undefined, name: undefined }
        const head = p.text.replace(/^-\s*/, '')
        const km = /^([A-Za-z0-9_$.-]+):\s*(.*)$/.exec(head)
        if (km) pending[km[1]] = parseScalar(km[2])
        continue
      }
    }
    if (!pending) continue
    const km = /^([A-Za-z0-9_$.-]+):\s*(.*)$/.exec(p.text)
    if (km) pending[km[1]] = parseScalar(km[2])
  }
  if (pending) models.push(pending)
  return models.filter((m) => typeof m.id === 'string' && m.id.length > 0)
}

/* ------------------------------------------------------------ llama 端点 */

export function llmBaseUrl(port = 8080, host = '127.0.0.1') {
  return `http://${host}:${port}/v1`
}

/** llama-server 的 `/v1/models`(OpenAI 兼容) → 统一形状。 */
export function parseLlamaModels(body) {
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  const out = []
  for (const item of list) {
    const id = typeof item?.id === 'string' ? item.id : typeof item?.model === 'string' ? item.model : null
    if (!id) continue
    const meta = item?.meta && typeof item.meta === 'object' ? item.meta : {}
    const nCtx = Number.isFinite(Number(meta.n_ctx)) && Number(meta.n_ctx) > 0 ? Number(meta.n_ctx) : null
    const nCtxTrain = Number.isFinite(Number(meta.n_ctx_train)) && Number(meta.n_ctx_train) > 0 ? Number(meta.n_ctx_train) : null
    out.push({
      id,
      name: id,
      contextWindow: nCtx ?? nCtxTrain,
      contextWindowTrain: nCtxTrain,
      maxTokens: nCtx ? Math.max(1, Math.floor(nCtx * DEFAULT_MAX_TOKENS_RATIO)) : nCtxTrain ? Math.max(1, Math.floor(nCtxTrain * DEFAULT_MAX_TOKENS_RATIO)) : undefined,
      meta: {
        ftype: typeof meta.ftype === 'string' ? meta.ftype : undefined,
        size: Number.isFinite(Number(meta.size)) ? Number(meta.size) : undefined,
        n_params: Number.isFinite(Number(meta.n_params)) ? Number(meta.n_params) : undefined,
      },
      inputModalities: Array.isArray(item?.architecture?.input_modalities) ? item.architecture.input_modalities : undefined,
    })
  }
  return out
}

/** 给一行模型算指纹：换了一个 GGUF（同 id 不同体积/量化）时必须能看出来。 */
export function modelFingerprint(m) {
  const meta = m?.meta || {}
  const size = m.sizeBytes != null ? m.sizeBytes : meta.size
  const nParams = m.nParams != null ? m.nParams : meta.n_params
  const ftype = m.ftype || meta.ftype || ''
  const train = m.contextWindowTrain != null ? m.contextWindowTrain : meta.n_ctx_train
  const parts = [
    m.id,
    ftype,
    size == null ? '' : String(size),
    nParams == null ? '' : String(nParams),
    train == null ? '' : String(train),
  ]
  return parts.join('|')
}

export function discoverCheckpointPath(file) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'gpu-swap-image', 'model-check.json')
}

export function readCheckpoint(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

export function writeCheckpoint(file, data) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** 一个 JSON 请求，永不抛：失败折成 { ok:false, error }。 */
async function fetchJson(url, { timeout = 8000, fetchImpl = globalThis.fetch } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: 'application/json' } })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    return { ok: true, body: await res.json() }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  } finally {
    clearTimeout(timer)
  }
}

/** 拉一次 `/v1/models`；两种地址都试（baseURL 带 /v1 与不带 /v1）。 */
export async function fetchLlamaModels(baseUrl, { timeout = 8000, fetchImpl = globalThis.fetch } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('本地 LLM 地址为空')
  const candidates = [base]
  if (/\/v1$/i.test(base)) candidates.push(base.replace(/\/v1$/i, ''))
  else candidates.push(base + '/v1')
  const errors = []
  for (const root of candidates) {
    const url = `${root}/models`
    const got = await fetchJson(url, { timeout, fetchImpl })
    if (!got.ok) {
      errors.push(`${url} → ${got.error}`)
      continue
    }
    return { url, models: parseLlamaModels(got.body) }
  }
  throw new Error(`拿不到本地模型清单：${errors.join('；')}`)
}

/**
 * llama-server 的 `/props`：只取「用户没显式给 -c 时真实生效的上下文长度」。
 * llama.cpp 的 -c 在 /models 的 meta.n_ctx 里也报，但老版本会缺；/props 更稳。
 * 返回 { nCtx } 或 { error }，永不抛。
 */
export async function fetchLlamaProps(baseUrl, { timeout = 8000, fetchImpl = globalThis.fetch } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  if (!base) return { error: '本地 LLM 地址为空' }
  const candidates = [base]
  if (/\/v1$/i.test(base)) candidates.push(base.replace(/\/v1$/i, ''))
  else candidates.push(base + '/v1')
  for (const root of candidates) {
    const url = `${root}/props`
    const got = await fetchJson(url, { timeout, fetchImpl })
    if (!got.ok) continue
    const s = got.body?.default_generation_settings || {}
    const nCtx = Number(s?.n_ctx)
    if (Number.isFinite(nCtx) && nCtx > 0) {
      return { url, nCtx, maxTokens: Number(s?.params?.max_tokens) || null }
    }
  }
  return { error: '拿不到 /props' }
}

/* ------------------------------------------------- 数据库层：现有路由表 */

/**
 * 读取 profile 层的 patch 文本，得到 qwen3-local 的三个关键事实：
 * models 全表、api、baseURL，以及它出现的行号（用于给用户指路）。
 */
export function locateProvider(patchText) {
  const got = readModelsFromPatchText(patchText)
  if (!got) return null
  const provider = got.provider || {}
  return {
    ...got,
    api: typeof provider.api === 'string' ? provider.api : null,
    baseURL: typeof provider.baseURL === 'string' ? provider.baseURL : null,
    displayName: typeof provider.displayName === 'string' ? provider.displayName : null,
  }
}

/**
 * 把 platform 层里针对 qwen3-local 的补丁按顺序应用上去（单条粒度）：
 *  - `- id: qwen3-local` + models 里只有一条 → 覆盖/追加那一个模型
 *  - models 里那一条是 `- id: <x>` 且为 null 的写法不会被这里产生（删除走 delete 动作）
 * 返回新的 models 数组（不修改入参）。
 */
export function applySingleModelPatch(models, patchModels) {
  const list = Array.isArray(models) ? models.map((m) => ({ ...m })) : []
  for (const pm of patchModels || []) {
    if (!pm || typeof pm.id !== 'string' || !pm.id) continue
    const at = list.findIndex((m) => m.id === pm.id)
    if (at < 0) list.push({ ...pm })
    else list[at] = { ...list[at], ...pm }
  }
  return list
}

/**
 * 当前生效的模型路由 = profile 全表 ⊕ platform 层的插入条目与覆盖补丁。
 * 顺序与宿主 applyPatches 一致：先认插入的条目，再按出现顺序认覆盖补丁（都落进同一张模型表）。
 */
export function effectiveModels(profileText, platformText) {
  const base = locateProvider(profileText)
  const models = base ? applySingleModelPatch(base.models, null) : []
  const ops = parsePatchOps(platformText)
  // 每条模型记住「它现在住哪」：profile 表（entryId=null）还是某个 platform 条目
  const owner = new Map()
  const merge = (layer, entryId = null) => {
    if (!layer || layer.providerLine < 0) return
    for (const m of layer.models) {
      const at = models.findIndex((x) => x.id === m.id)
      if (at < 0) models.push({ ...m, entryId })
      else models[at] = { ...models[at], ...m, entryId }
      owner.set(m.id, entryId)
    }
  }
  for (const op of ops) {
    if (op.kind === 'insert') {
      // 宿主的 insert 是「按条目 id 插进条目表」；每个条目各带一份 providers.<pid>
      for (const el of parseInsertElements(op)) merge(collectKeys(el.lines.join('\n')), el.id)
    } else if (op.kind === 'patch') {
      merge(collectKeys(op.lines.join('\n')), op.id || null)
    }
  }
  return { base, models, ops, owner }
}

/* --------------------------------------------------- 文本层：写单条覆盖 */

const MODEL_FIELDS = ['id', 'name', 'contextWindow', 'maxTokens']

function modelLines(model, indent) {
  const pad = ' '.repeat(indent)
  const itemPad = ' '.repeat(indent)
  const out = [`${pad}- id: ${quoteScalar(model.id)}`]
  for (const key of MODEL_FIELDS) {
    if (key === 'id') continue
    const v = model[key]
    if (v === undefined || v === null || v === '') continue
    out.push(`${itemPad}  ${key}: ${quoteScalar(v)}`)
  }
  return out
}

/**
 * 生成一条针对单个模型的 platform 层补丁。
 *
 * 两种形态（都是「逐层只写一个键」，宿主 patch 会逐层按键覆盖，
 * 不会把别人写在同一层的其它模型冲掉）：
 *
 *  A. targetId 给定（默认 llm-pi-ai，覆盖式）：
 *       - id: llm-pi-ai
 *         name: '@deepseek-ai/dsh-llm-pi-ai'
 *         config:
 *           providers:          # 只写 providers
 *             qwen3-local:      # 只写 qwen3-local
 *               models:         # 只写 models（数组整体替换）
 *                 - <只此一条>
 *     ⚠ 数组整体替换 → 同一层出现两条覆盖补丁时，后一条会把前一条的 models 冲掉。
 *       所以本文件默认给每个模型各用一条 **insert** 形态的补丁（见 B），由宿主
 *       的 insert 叠加规则把它们合并成多模型；这里保留 A 形态给单模型/兼容用。
 *
 *  B. targetId 为空，items 里一条：
 *       - insert:
 *           - id: qwen3-local-<slug>
 *             name: '@deepseek-ai/dsh-llm-pi-ai'
 *             config.providers.qwen3-local.models: [ 这一条 ]
 */
export function renderModelPatch(model, { api = 'openai-completions', baseURL = null, targetId = null, entryId = null, provider = null } = {}) {
  const lines = [`# --- ${PROVIDER_ID} / ${model.id} (gpu-swap-image) ---`]
  if (targetId) {
    lines.push(`- id: ${quoteScalar(targetId)}`, `  name: ${quoteScalar(PROVIDER_PLUGIN)}`, '  config:', '    providers:', `      ${PROVIDER_ID}:`)
  } else {
    lines.push('- insert:', `    - id: ${quoteScalar(entryId || modelEntryId(model.id))}`, `      name: ${quoteScalar(PROVIDER_PLUGIN)}`, '      config:', '        providers:', `          ${PROVIDER_ID}:`)
  }
  const pad = targetId ? 8 : 12
  const sp = ' '.repeat(pad)
  // insert 形态要成为「完整的 provider 行」：把 profile 上的 provider 级字段一起带上
  if (provider) {
    if (provider.displayName) lines.push(`${sp}displayName: ${quoteScalar(provider.displayName)}`)
    if (provider.baseURL || baseURL) lines.push(`${sp}baseURL: ${quoteScalar(provider.baseURL || baseURL)}`)
    if (provider.api || api) lines.push(`${sp}api: ${quoteScalar(provider.api || api)}`)
    if (provider.apiKeyEnv) lines.push(`${sp}apiKeyEnv: ${quoteScalar(provider.apiKeyEnv)}`)
  } else {
    if (baseURL) lines.push(`${sp}baseURL: ${quoteScalar(baseURL)}`)
    if (api) lines.push(`${sp}api: ${quoteScalar(api)}`)
  }
  lines.push(`${sp}models:`, ...modelLines(model, pad + 2))
  return lines.join('\n') + '\n'
}

/** 每个模型一条 insert 条目时的条目 id：qwen3-local-<slug>。 */
export function modelEntryId(modelId) {
  const slug = String(modelId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return `${PROVIDER_ID}-${slug || 'model'}`
}

/**
 * 生成「若干模型、每条一个 insert 条目」的 platform 层补丁。
 * 宿主的 insert 是往条目表里追加而不是覆盖，所以多条 insert 天然并存，
 * 不会像覆盖式补丁那样互相冲掉（这是本插件默认的写入形态）。
 */
export function renderInsertBlock(models, { api = 'openai-completions', baseURL = null, entryIdOf = modelEntryId } = {}) {
  const list = (Array.isArray(models) ? models : [models]).filter((m) => m && typeof m.id === 'string' && m.id)
  if (!list.length) return ''
  const head = [
    `# --- gpu-swap-image: ${PROVIDER_ID} 本地模型（每条一个 insert 条目，互不覆盖）---`,
    '# 本段整体由插件维护：保存即整体重写，删除模型即从本段移除。',
    '- insert:',
  ]
  const body = []
  for (const m of list) {
    body.push(
      `    - id: ${quoteScalar(entryIdOf(m.id))}`,
      `      name: ${quoteScalar(PROVIDER_PLUGIN)}`,
      '      config:',
      '        providers:',
      `          ${PROVIDER_ID}:`,
    )
    const pad = 12
    if (baseURL) body.push(`${' '.repeat(pad)}baseURL: ${quoteScalar(baseURL)}`)
    if (api) body.push(`${' '.repeat(pad)}api: ${quoteScalar(api)}`)
    body.push(`${' '.repeat(pad)}models:`, ...modelLines(m, pad + 2))
  }
  return [...head, ...body].join('\n') + '\n'
}

/** 在文本末尾追加若干条补丁；必要时补换行，保留原有尾部换行习惯。 */
export function appendPatches(text, patches) {
  const src = String(text ?? '')
  const body = patches.filter(Boolean).join('\n')
  if (!body) return src
  const head = src.length === 0 ? '' : src.endsWith('\n') ? src + '\n' : src + '\n\n'
  return head + body
}

/** 删掉 platform 层里的部分补丁块（按行区间，从后往前删，索引不漂）。 */
export function dropRanges(text, ranges) {
  const lines = String(text ?? '').split(/\r?\n/)
  const sorted = [...ranges].sort((a, b) => b.start - a.start)
  for (const r of sorted) {
    let start = r.start
    // 把紧贴顶部的注释行一起带走
    while (start - 1 >= 0 && /^\s*#/.test(lines[start - 1] || '')) start--
    let end = r.end
    // 顺带吃掉紧随其后的空行，避免越删越空
    while (end + 1 < lines.length && (lines[end + 1] || '').trim() === '') end++
    lines.splice(start, end - start + 1)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}

/** 删掉 platform 层里指向这些 entryId 的所有补丁块（insert 块整块带走，覆盖式条目按 id 带走）。 */
export function dropOpsByEntryId(text, wanted) {
  const targets = wanted instanceof Set ? wanted : new Set(wanted || [])
  if (!targets.size) return String(text ?? '')
  const ranges = []
  for (const op of parsePatchOps(text)) {
    if (op.kind === 'insert') {
      const els = parseInsertElements(op)
      const hit = els.filter((el) => el.id && targets.has(el.id))
      if (!hit.length) continue
      if (hit.length === els.length) ranges.push({ start: op.startLine, end: op.endLine })
      else for (const el of hit) ranges.push({ start: el.startLine, end: el.startLine + el.lines.length - 1 })
    } else if (op.kind === 'patch' && op.id && targets.has(op.id)) {
      ranges.push({ start: op.startLine, end: op.endLine })
    }
  }
  return ranges.length ? dropRanges(text, ranges) : String(text ?? '')
}

/* ---------------------------------------------------- 面向宿主的编排层 */

/**
 * 一整套「发现 → 比对 → 单条写入 → 热生效 → 回读验证」的编排。
 * 全部依赖注入，方便在测试里用假的 fs / fetch / reload。
 *
 * 写入形态（已用宿主 applyPatches 实测确认）：
 *   每个模型 = 一条自己 id 的 insert 条目（route-qwen3-local-<slug>），
 *   改它 = 再写一条以该条目 id 为目标的覆盖补丁（host 先 insert 再按 id 建表，能定位到）。
 *   → 加一个模型 = 追加 insert；删一个模型 = 删掉它的 insert + 所有指向它的覆盖补丁。
 *   → 别人的补丁、profile 层的 provider 表都不碰。
 */
export function createModelRoute({
  platformPatchPath,
  profilePatchPath,
  checkpointPath,
  llmPort = 8080,
  llmHost = '127.0.0.1',
  log = () => {},
  fetchImpl = globalThis.fetch,
  reloadRoute = null,
  now = () => new Date().toISOString(),
  entryPrefix = MODEL_ENTRY_PREFIX,
  // 可选：直接改 profile 层那个 llm-pi-ai 条目（宿主 configEditor.edit 提供）。
  // 传了就走「原地改已有条目」，不传才退回 platform 层 appendPatches。
  editProviderConfig = null,
  applyPatchesTo = (profile, patchText) =>
    effectiveModels('', patchText, { profileModels: Array.isArray(profile) ? profile : [] }),
} = {}) {
  const readIfExists = (p) => {
    try {
      return p && existsSync(p) ? readFileSync(p, 'utf8') : ''
    } catch {
      return ''
    }
  }

  /** 宿主的 patch 合并在 economy 下是「先全部 insert 再逐条覆盖」；这里用 effectiveModels 模拟同一语义。 */
  const compose = (profileText, platformText) => effectiveModels(profileText, platformText)

  /** 当前路由表：profile 层原始表 + platform 层叠加后的结果。 */
  function currentRoutes() {
    const profileText = readIfExists(profilePatchPath)
    const platformText = readIfExists(platformPatchPath)
    const base = locateProvider(profileText)
    const eff = compose(profileText, platformText)
    return {
      provider: {
        id: PROVIDER_ID,
        api: (base && base.provider && base.provider.api) || 'openai-completions',
        baseURL: (base && base.provider && base.provider.baseURL) || llmBaseUrl(llmPort, llmHost),
        displayName: (base && base.provider && base.provider.displayName) || null,
        found: !!base,
        profileLine: base ? base.startLine + 1 : null,
      },
      models: eff.models,
      providerKeys: (base && base.provider) || {},
      ops: eff.ops,
      platformText,
      profileText,
    }
  }

  /** 把本地 llama-server 提供的模型与路由表逐条比对。 */
  async function list() {
    let routes
    try {
      routes = currentRoutes()
    } catch (err) {
      return { ok: false, error: `读路由表失败：${String((err && err.message) || err)}` }
    }
    const cp = readCheckpoint(checkpointPath)
    let rows
    let source = null
    let listError = null
    try {
      const live = await fetchLlamaModels(routes.provider.baseURL, { fetchImpl })
      source = live.url
      rows = live.models.map((m) => {
        const inRoute = routes.models.find((x) => x.id === m.id)
        const entryId = (inRoute && inRoute.entryId) || null
        const fingerprint = modelFingerprint(m)
        const last = cp[m.id]
        const stale = !!(last && last.fingerprint && last.fingerprint !== fingerprint)
        let status
        if (!inRoute) status = 'missing'
        else if (stale) status = 'stale'
        // llama 只有一个模型时会用别名当名字，这跟路由里的中文显示名不算冲突\n        else if (inRoute.name && inRoute.name !== (m.name || m.id) && inRoute.name !== m.id) status = 'renamed'
        else status = 'same'
        return {
          id: m.id,
          name: inRoute ? inRoute.name || m.name || m.id : m.name || m.id,
          entryId,
          suggestedName: m.name || m.id,
          liveId: m.id,
          idle: m.idle ?? null,
          inRoute: !!inRoute,
          offline: false,
          status,
          contextWindow: inRoute && inRoute.contextWindow != null ? inRoute.contextWindow : null,
          maxTokens: inRoute && inRoute.maxTokens != null ? inRoute.maxTokens : null,
          liveContextWindow: m.contextWindow ?? null,
          liveContextWindowTrain: m.contextWindowTrain ?? null,
          liveMaxTokens: m.maxTokens ?? null,
          ftype: (m.meta && m.meta.ftype) || null,
          sizeBytes: (m.meta && m.meta.size) || null,
          fingerprint,
          lastSeen: last ? last.seenAt || null : null,
        }
      })
    } catch (err) {
      // LLM 没起来也要能出表：给「路由里已有的模型」让用户改名/删除
      listError = String((err && err.message) || err)
      rows = []
      for (const m of routes.models) {
        rows.push({
          id: m.id,
          entryId: m.entryId || null,
          name: m.name || m.id,
          suggestedName: m.name || m.id,
          inRoute: true,
          offline: true,
          status: 'offline',
          contextWindow: m.contextWindow != null ? m.contextWindow : null,
          maxTokens: m.maxTokens != null ? m.maxTokens : null,
          fingerprint: null,
        })
      }
    }
    // 路由里有、这次没探到的（含被卸载的、profile 自带而 llama 没报的）：列出来但标 offline
    for (const m of routes.models) {
      if (rows.some((r) => r.id === m.id)) continue
      rows.push({
        id: m.id,
        name: m.name || m.id,
        suggestedName: m.name || m.id,
        inRoute: true,
        offline: true,
        status: 'offline',
        contextWindow: m.contextWindow != null ? m.contextWindow : null,
        maxTokens: m.maxTokens != null ? m.maxTokens : null,
        fingerprint: null,
      })
    }
    // 上下文参数只用来给默认值；拿不到就按一半算
    let props = null
    try {
      props = await fetchLlamaProps(routes.provider.baseURL, { fetchImpl })
    } catch {
      props = null
    }
    return {
      ok: true,
      source,
      listError,
      provider: routes.provider,
      props,
      platformPatchPath,
      profilePatchPath,
      rows,
    }
  }

  /**
   * 把选中的模型写进 platform 层。
   * selection: [{ id, name?, contextWindow?, maxTokens?, confirmed? }]
   * 不存在 → 追加一条 insert；存在且字段有变 → 追加一条以该条目 id 为目标的覆盖补丁。
   */
  async function apply(selection = []) {
    const chosen = (Array.isArray(selection) ? selection : []).filter((r) => r && typeof r.id === 'string' && r.id.trim())
    if (!chosen.length) return { ok: false, error: '没有选中任何模型' }

    let routes
    try {
      routes = currentRoutes()
    } catch (err) {
      return { ok: false, error: `读路由表失败：${String((err && err.message) || err)}` }
    }
    if (routes.provider.api && routes.provider.api !== 'openai-completions') {
      return { ok: false, error: `provider ${PROVIDER_ID} 的协议是 ${routes.provider.api}，本按钮只会写 openai-completions 的路由` }
    }

    const live = await list()
    if (!live.ok) return { ok: false, error: live.error }
    const known = new Map((live.rows || []).map((r) => [r.id, r]))

    // 逐条算出「这一版要写的模型」，并对照现有路由判断要不要动
    const ops = []      // [{ kind:'insert'|'patch', entryId, model, action }]
    const plan = []
    const taken = new Set(entryIds(routes.platformText))
  const slots = slotMap(routes.profileText, routes.platformText)
    for (const item of chosen) {
      const id = item.id.trim()
      const knownRow = known.get(id)
      const ex = routes.models.find((m) => m.id === id)
      // 这个模型现在由谁「拥有」：profile 条目 prio=0 / 插件 insert prio=1 / 插件覆盖补丁 prio=2+
      const slot = slots.get(id) || null

      if (ex && knownRow && knownRow.status === 'stale' && !item.confirmed) {
        return { ok: false, error: `模型 ${id} 的文件已经变化，请先确认（勾选「我确认」）再保存` }
      }
      if (!live.source && !ex && !item.confirmed) {
        return { ok: false, error: `本地 LLM 不在服务状态，无法确认新模型 ${id} 是否还在；请先开启本地，或勾选「我确认」再保存` }
      }
      if (!knownRow && !ex && !item.confirmed) {
        return { ok: false, error: `本地 LLM 现在没有 ${id} 这个模型；如果你确实要先写进配置，勾选「我确认」再保存` }
      }

      const next = { id }
      if (ex) {
        // 已存在：只写「和现在不一样」的字段，保持补丁最小
        const name = item.name === undefined ? ex.name : String(item.name).trim()
        if (name && name !== ex.name) next.name = name
        else if (ex.name) next.name = ex.name
        const cw = Number.isFinite(item.contextWindow) ? item.contextWindow : ex.contextWindow
        if (Number.isFinite(cw) && cw !== ex.contextWindow) next.contextWindow = cw
        else if (ex.contextWindow != null) next.contextWindow = ex.contextWindow
        const mx = Number.isFinite(item.maxTokens) ? item.maxTokens : ex.maxTokens
        if (Number.isFinite(mx) && mx !== ex.maxTokens) next.maxTokens = mx
        else if (ex.maxTokens != null) next.maxTokens = ex.maxTokens
        // 上下文变了而 maxTokens 没单独指定 → 跟着重算一半
        if (Number.isFinite(item.contextWindow) && !Number.isFinite(item.maxTokens) && Number.isFinite(item.contextWindow)) {
          next.maxTokens = Math.max(1, Math.floor(item.contextWindow * DEFAULT_MAX_TOKENS_RATIO))
        }
        const explicitName = typeof item.name === 'string' && item.name.trim() !== '' && item.name.trim() !== (knownRow && knownRow.suggestedName)
        const explicitCtx = Number.isFinite(item.contextWindow) && item.contextWindow !== ex.contextWindow
        const changed = (explicitName && next.name !== ex.name)
          || explicitCtx
          || (Number.isFinite(item.maxTokens) && item.maxTokens !== ex.maxTokens)
          || modelFingerprint(next) !== modelFingerprint({ id: ex.id, name: ex.name, contextWindow: ex.contextWindow, maxTokens: ex.maxTokens })
        if (!changed) {
          plan.push({ id, action: 'unchanged', model: next })
          continue
        }
        // 只写一条新的覆盖补丁指向「当前拥有这个模型的条目」，不整表重写
        if (slot && slot.prio > 0) {
          ops.push({ kind: 'patch', entryId: slot.entryId, model: next })
          plan.push({ id, action: 'update', model: next, entryId: slot.entryId })
        } else {
          // profile 层原生的模型（prio=0，插件不能改 profile）：
          // insert 一条带完整 provider 字段的新条目——宿主里它就是同名 provider 的另一行，
          // pi-ai 按 provider id 合并，后出现的这行会盖住 profile 的值。
          const eid = uniqueEntryId(routes.platformText, id, taken)
          ops.push({ kind: 'insert', entryId: eid, model: next, full: true })
          plan.push({ id, action: 'add-override', model: next, entryId: eid })
        }
      } else {
        // 新模型：id + 显示名 + contextWindow/maxTokens（从 llama 实测值取默认）
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : knownRow?.suggestedName || id
        const cw = Number.isFinite(item.contextWindow) && item.contextWindow > 0
          ? item.contextWindow
          : knownRow && knownRow.liveContextWindow > 0
            ? knownRow.liveContextWindow
            : null
        const mx = Number.isFinite(item.maxTokens) && item.maxTokens > 0
          ? item.maxTokens
          : cw
            ? Math.max(1, Math.floor(cw * DEFAULT_MAX_TOKENS_RATIO))
            : null
        next.name = name
        if (cw) next.contextWindow = cw
        if (mx) next.maxTokens = mx
        const eid = uniqueEntryId(routes.platformText, id, taken)
        ops.push({ kind: 'insert', entryId: eid, model: next, full: true })
        plan.push({ id, action: 'add', model: next, entryId: eid })
      }
    }

    if (!ops.length) {
      log('info', '本地模型没有变化，未改动 platform 层')
      return { ok: true, plan, platformPatchPath, reload: { reloaded: false, reason: '没有变化' }, models: routes.models }
    }

    // ---- 路线 A（首选）：原地改 profile 层那个 llm-pi-ai 条目的 providers.<id>.models
    //
    // 为什么不能走 platform 层 appendPatches：
    //   1) 新建一条 llm-pi-ai 条目 → 该条目会重新声明插件自带的全部 provider（amazon-bedrock 等），
    //      宿主报 `configurable provider "xxx" is already declared`，整条激活失败；
    //   2) 写一条覆盖补丁 `- id: llm-pi-ai` + config → applyPatches 对顶层键是
    //      `target[key] = value` 的浅赋值，会把整个 config 换掉，同层的 opencode-go 等
    //      provider 全部丢失（用户已实测踩到）。
    // 所以正确做法是交给宿主 configEditor.edit()：它把「当前完整合成配置」交给我们改，
    // 我们只动 providers.<id>.models 这一个键，其余 provider 原样保留。
    if (typeof editProviderConfig === 'function') {
      const nextModels = (Array.isArray(routes.models) ? routes.models : []).map((m) => ({ ...m }))
      const byId = new Map(nextModels.map((m) => [m.id, m]))
      for (const op of ops) {
        const cur = byId.get(op.model.id)
        if (cur) Object.assign(cur, op.model)
        else nextModels.push({ ...op.model })
      }
      let wrote = true
      try {
        await editProviderConfig({ providerId: PROVIDER_ID, models: nextModels })
      } catch (err) {
        // 宿主没给 configEditor（headless / ACP 组合包）→ 退回 platform 层写法，别让保存直接失败
        if (err && err.code === 'EDITOR_MISSING') {
          wrote = false
          log('warn', '宿主没有 configEditor，本次退回 platform 层补丁写法')
        } else {
          return { ok: false, error: `写回 profile 配置失败：${String((err && err.message) || err)}` }
        }
      }
      if (wrote) {
        // 回读校验
        let check
        try {
          check = currentRoutes()
        } catch (err) {
          return { ok: false, error: `写后回读失败：${String((err && err.message) || err)}` }
        }
        for (const p of plan) {
          if (p.action === 'unchanged') continue
          if (!check.models.some((m) => m.id === p.id)) {
            return { ok: false, error: `写后校验失败：路由表里没有 ${p.id}` }
          }
        }
        const cp2 = readCheckpoint(checkpointPath)
        const byId2 = new Map((live.rows || []).map((r) => [r.id, r]))
        for (const p of plan) {
          if (p.action === 'unchanged') continue
          const row = byId2.get(p.id)
          cp2[p.id] = {
            fingerprint: row ? row.fingerprint : null,
            name: p.model.name ?? null,
            contextWindow: p.model.contextWindow ?? null,
            maxTokens: p.model.maxTokens ?? null,
            savedAt: now(),
          }
        }
        writeCheckpoint(checkpointPath, cp2)
        const reload = typeof reloadRoute === 'function'
          ? await reloadRoute()
          : { reloaded: false, reason: '宿主没有提供热重载' }
        return { ok: true, plan, via: 'profile', platformPatchPath, profilePatchPath, reload, models: check.models }
      }
    }

    // ---- 落盘：拼出新文本 → 校验 → 备份 → tmp + rename
    // insert 形态写「provider 全字段」，覆盖补丁只写这一个模型的 models 数组
    const provider = {
      ...(routes.providerKeys || {}),
      api: routes.provider.api || 'openai-completions',
      baseURL: routes.provider.baseURL,
    }
    // ⚠ provider 已经在 profile 层声明过（routes.provider.found）时绝不能再写一遍 provider 级字段：
    //   宿主里每个 provider id 只能在一个条目上声明，第二次出现就是
    //   「configurable provider "xxx" is already declared」，该条目直接激活失败。
    //   这种情况 insert 只带 models 一行，其余字段继承 profile 层。
    const providerAlreadyDeclared = routes.provider.found === true
    const blocks = ops.map((op) => renderModelPatch(op.model, {
      api: provider.api,
      baseURL: provider.baseURL,
      provider: providerAlreadyDeclared ? null : provider,
      targetId: op.kind === 'patch' ? op.entryId : null,
      entryId: op.entryId,
    }))
    const before = routes.platformText
    // 先清掉同 entryId 的旧补丁，再写新的 —— 否则每保存一次就多追加一条指向同一 id 的覆盖补丁，
    // 文件会无限膨胀（宿主 applyPatches 是「后写覆盖前写」，旧条目留着既占地方又容易看错）。
    const replaced = new Set(ops.map((op) => op.entryId).filter(Boolean))
    const swept = dropOpsByEntryId(before, replaced)
    const after = appendPatches(swept, blocks)
    let check
    try {
      check = compose(routes.profileText, after)
    } catch (err) {
      return { ok: false, error: `生成的补丁读不回来，已放弃写入：${String((err && err.message) || err)}` }
    }
    for (const p of plan) {
      if (p.action === 'unchanged') continue
      if (!check.models.some((m) => m.id === p.id)) {
        return { ok: false, error: `写前校验失败：叠加后的路由表里没有 ${p.id}，已放弃写入` }
      }
    }
    const written = writePlatform(after)
    if (!written.ok) return written

    // ---- 指纹档案：记下「这一版已被人工确认」
    const cp = readCheckpoint(checkpointPath)
    const byId = new Map((live.rows || []).map((r) => [r.id, r]))
    for (const p of plan) {
      if (p.action === 'unchanged') continue
      const row = byId.get(p.id)
      cp[p.id] = {
        fingerprint: row ? row.fingerprint : null,
        sizeBytes: row ? row.sizeBytes : null,
        ftype: row ? row.ftype : null,
        id: p.id,
        seenAt: now(),
      }
    }
    writeCheckpoint(checkpointPath, cp)

    const reload = await hotReload()
    log('info', `本地模型已写入 platform 层：${plan.map((p) => `${p.action}:${p.id}`).join(', ')}；热生效=${reload.reloaded}`)
    return { ok: true, plan, platformPatchPath, reload, models: currentRoutes().models }
  }

  /**
   * 从 platform 层删掉某个模型：删掉「拥有」它的 insert 条目或覆盖补丁，以及所有指向同一 id 的补丁。
   * profile 层不动（那是用户的原始表，插件只会在它上面追加）。
   */
  async function remove(ids) {
    const wanted = (Array.isArray(ids) ? ids : [ids]).filter((x) => typeof x === 'string' && x)
    if (!wanted.length) return { ok: false, error: '没有指定要删除的模型' }
    const text = readIfExists(platformPatchPath)
    const profileText = readIfExists(profilePatchPath)
    const ops = parsePatchOps(text)
    const slots = slotMap(profileText, text)
    const targets = new Set()
    const removed = []
    const kept = []
    for (const id of wanted) {
      const slot = slots.get(id)
      if (slot && slot.prio > 0) {
        targets.add(slot.entryId)
        removed.push(id)
      } else {
        kept.push(id)
      }
    }
    if (!removed.length) {
      return {
        ok: false,
        error: kept.length
          ? `这些模型在 profile 层（不是本插件写的），本插件不删它们：${kept.join(', ')}`
          : `platform 层里找不到这些模型：${wanted.join(', ')}`,
      }
    }
    // 这些条目自己的 insert 块 / 覆盖补丁都要走，否则留下悬空 id 宿主会 warn
    const ranges = []
    for (const op of ops) {
      if (op.kind === 'insert') {
        const els = parseInsertElements(op)
        const hit = els.filter((el) => targets.has(el.id))
        if (!hit.length) continue
        if (hit.length === els.length) {
          ranges.push({ start: op.startLine, end: op.endLine })
        } else {
          for (const el of hit) ranges.push({ start: el.startLine, end: el.startLine + el.lines.length - 1 })
        }
      } else if (op.kind === 'patch' && op.id && targets.has(op.id)) {
        ranges.push({ start: op.startLine, end: op.endLine })
      }
    }
    // 只剩空壳（insert 下一条都没有）的块也带走
    const after = dropRanges(text, ranges)
    let check
    try {
      check = compose(profileText, after)
    } catch (err) {
      return { ok: false, error: `删完读不回来，已放弃：${String((err && err.message) || err)}` }
    }
    // 删掉我们插的那条之后，模型仍可能在 profile 层里活着 —— 那不是失败，是我们本来就不该动它。
    // 只有「删完之后模型彻底不见了」才算成功；仍在 profile 里的，单独列进 stillInProfile 提示用户。
    const stillInProfile = removed.filter((id) => check.models.some((m) => m.id === id))
    for (const id of removed) {
      if (stillInProfile.includes(id)) continue
      const still = check.models.some((m) => m.id === id)
      if (still) {
        return { ok: false, error: `删前校验失败：${id} 在叠加后的路由表里仍然存在，已放弃` }
      }
    }
    const written = writePlatform(after)
    if (!written.ok) return written
    const reload = await hotReload()
    log('info', `已从 platform 层删除模型：${removed.join(', ')}；热生效=${reload.reloaded}`)
    return { ok: true, removed, kept, stillInProfile, platformPatchPath, reload, models: currentRoutes().models }
  }
  function writePlatform(nextText) {
    let backup = ''
    try {
      backup = readIfExists(platformPatchPath)
      mkdirSync(dirname(platformPatchPath), { recursive: true })
      const tmp = `${platformPatchPath}.tmp-${Date.now()}`
      writeFileSync(tmp, nextText, 'utf8')
      renameSync(tmp, platformPatchPath)
      return { ok: true }
    } catch (err) {
      try {
        if (backup !== '' || existsSync(platformPatchPath)) writeFileSync(platformPatchPath, backup, 'utf8')
      } catch {
        /* 还原失败也要把原始错误报出去 */
      }
      return { ok: false, error: `写 platform 层失败：${String((err && err.message) || err)}` }
    }
  }

  /** 热生效：把合并后的表交给宿主重挂路由；失败不影响已落盘的配置。 */
  async function hotReload() {
    if (typeof reloadRoute !== 'function') return { reloaded: false, reason: '宿主没有提供热生效通道' }
    try {
      const next = currentRoutes()
      const res = await reloadRoute(next.models)
      return res && typeof res === 'object' ? res : { reloaded: !!res }
    } catch (err) {
      return { reloaded: false, reason: String((err && err.message) || err) }
    }
  }

  /**
   * 每个模型 id 现在由谁「拥有」：{ entryId, prio }。
   *   prio 0 = profile 层原始条目；1 = 插件的 insert 条目；2+ = 插件的覆盖补丁（按出现顺序）
   * 后写覆盖前写 —— 与宿主 applyPatches 的语义一致。
   */
  function slotMap(profileText, platformText) {
    const map = new Map()
    const base = locateProvider(profileText)
    for (const m of (base && base.models) || []) map.set(m.id, { entryId: PROVIDER_ID, prio: 0 })
    let seq = 1
    for (const op of parsePatchOps(platformText)) {
      if (op.kind === 'insert') {
        for (const el of parseInsertElements(op)) {
          if (!isOwnEntryId(el.id, entryPrefix)) continue
          const layer = collectKeys(el.lines.join('\n'))
          for (const m of layer.models) map.set(m.id, { entryId: el.id, prio: seq })
        }
        seq++
      } else if (op.kind === 'patch' && op.id && isOwnEntryId(op.id, entryPrefix)) {
        const layer = collectKeys(op.lines.join('\n'))
        if (layer.providerLine < 0) continue
        for (const m of layer.models) map.set(m.id, { entryId: op.id, prio: seq })
        seq++
      }
    }
    return map
  }

  void applyPatchesTo
  return { list, apply, remove, currentRoutes }
}

/** 本插件插入的条目 id 前缀：route-qwen3-local- */
export const MODEL_ENTRY_PREFIX = 'route-qwen3-local-'

export function isOwnEntryId(id, prefix = MODEL_ENTRY_PREFIX) {
  return typeof id === 'string' && id.startsWith(prefix)
}

/** 与已有条目 id 去重：route-qwen3-local-<slug>，撞了加 -2/-3。 */
function uniqueEntryId(text, modelId, taken = new Set(entryIds(text))) {
  const base = `${MODEL_ENTRY_PREFIX}${entryModelSlug(MODEL_ENTRY_PREFIX, modelId)}`
  let id = base
  let n = 2
  while (taken.has(id)) id = `${base}-${n++}`
  taken.add(id)
  return id
}

/** 取 "前缀之后" 的那段 slug：route-qwen3-local-my-local-model → my-local-model */
function entryModelSlug(prefix, modelId) {
  const full = modelEntryId(modelId)
  return full.startsWith(PROVIDER_ID + '-') ? full.slice(PROVIDER_ID.length + 1) : full
  void prefix
}
