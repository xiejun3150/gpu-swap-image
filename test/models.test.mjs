// 本地模型路由（lib/models.js）的单测。
// 默认只跑纯逻辑；设置下面两个环境变量后，会额外用宿主真实实现做校验：
//   GSI_TEST_YAML_ENTRY=<.../node_modules/yaml/dist/index.js>
//   GSI_TEST_APPLY_PATCHES=<.../appboot_index.js 或 applyonly.mjs>
//   GSI_ASSERT_AXES=1  用于确认 applyPatches 真的会被执行（不设则跳过该用例）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MODEL_ENTRY_PREFIX,
  PROVIDER_ID,
  PROVIDER_PLUGIN,
  appendPatches,
  createModelRoute,
  effectiveModels,
  entryIds,
  fetchLlamaModels,
  fetchLlamaProps,
  isOwnEntryId,
  locateProvider,
  modelEntryId,
  modelFingerprint,
  parseInsertElements,
  parseLlamaModels,
  parsePatchOps,
  parseScalar,
  quoteScalar,
  renderModelPatch,
  applySingleModelPatch,
} from '../lib/models.js'

// 宿主 applyPatches 的输入是「补丁数组」，`- insert:` 那一项会原样留在结果里，
// 真正的条目在它的 .insert 里面。断言前先摊平，只留真正的条目。
const flat = (tree) => {
  const out = []
  for (const e of tree) {
    if (Array.isArray(e?.insert)) out.push(...e.insert)
    else out.push(e)
  }
  return out
}

const PROFILE = `# profile 层：用户自己的表
- insert:
    - id: llm-pi-ai
      name: '@deepseek-ai/dsh-llm-pi-ai'
      config:
        providers:
          credit-hub:
            api: openai-completions
            baseURL: https://x.invalid/v1
            models:
              - id: some-cloud-model
          qwen3-local:
            displayName: Local Provider
            api: openai-completions
            baseURL: http://127.0.0.1:8080/v1
            apiKeyEnv: LOCAL_API_KEY
            models:
              - id: my-local-model
                name: My Local Model
                contextWindow: 8192
                maxTokens: 2048
- insert:
    - id: subagent-model-selection-settings
      config:
        allowedModels: {}
`

const LLAMA_ONE = {
  models: [
    {
      name: 'my-local-model',
      model: 'my-local-model',
      meta: { n_ctx: 3072, n_ctx_train: 262144, ftype: 'Q4_K - Medium', size: 18550716416 },
    },
  ],
  data: [
    {
      id: 'my-local-model',
      object: 'model',
      owned_by: 'llamacpp',
      meta: { n_ctx: 3072, n_ctx_train: 262144, ftype: 'Q4_K - Medium', size: 18550716416 },
    },
  ],
  object: 'list',
}

const LLAMA_TWO = {
  data: [
    { id: 'my-local-model', meta: { n_ctx: 3072, n_ctx_train: 262144, size: 18550716416, ftype: 'Q4_K - Medium' } },
    { id: 'qwen3-coder-30b-a3b', meta: { n_ctx: 16384, n_ctx_train: 262144, size: 18000000000, ftype: 'Q4_K - Medium' } },
  ],
  object: 'list',
}

function fakeFetch(byUrl) {
  return async (url) => {
    const hit = byUrl(url)
    if (hit === undefined) return { ok: false, status: 502, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => hit }
  }
}

function sandbox({ platform = '', profile = PROFILE, live = LLAMA_ONE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gsi-models-'))
  const platformPatchPath = join(dir, 'cordis.patch.yml')
  const profilePatchPath = join(dir, 'profile.cordis.patch.yml')
  const checkpointPath = join(dir, 'model-check.json')
  writeFileSync(platformPatchPath, platform, 'utf8')
  writeFileSync(profilePatchPath, profile, 'utf8')
  const reloads = []
  const route = createModelRoute({
    platformPatchPath,
    profilePatchPath,
    checkpointPath,
    llmPort: 8080,
    fetchImpl: fakeFetch((url) =>
      /\/models(\?|$)/.test(url) ? live : /\/props(\?|$)/.test(url) ? { default_generation_settings: { n_ctx: 3072, params: { max_tokens: -1 } } } : undefined,
    ),
    reloadRoute: async (models) => {
      reloads.push(models)
      return { reloaded: true }
    },
  })
  return { dir, platformPatchPath, profilePatchPath, checkpointPath, route, reloads, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/* ------------------------------------------------------------- 纯函数 */

test('quoteScalar：@ 开头与含 : 的值要引号，数字/标识符裸写', () => {
  assert.equal(quoteScalar('@deepseek-ai/dsh-llm-pi-ai'), "'@deepseek-ai/dsh-llm-pi-ai'")
  assert.equal(quoteScalar('My Local Model（本地）'), "'My Local Model（本地）'")
  assert.equal(quoteScalar('openai-completions'), 'openai-completions')
  assert.equal(quoteScalar(8192), '8192')
  assert.equal(quoteScalar('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1')
  assert.equal(quoteScalar("a'b"), "'a''b'")
})

test('parseScalar：引号/空/纯文本', () => {
  assert.equal(parseScalar("'x'"), 'x')
  assert.equal(parseScalar(''), null)
  assert.equal(parseScalar('  x  '), 'x')
})

test('parsePatchOps：认得 insert 与覆盖式条目，行号连续', () => {
  const text = ['# 头', '- insert:', '    - id: a', '      name: p', '- id: b', '  name: q', '  config:', '    x: 1'].join('\n')
  const ops = parsePatchOps(text)
  assert.equal(ops.length, 2)
  assert.equal(ops[0].kind, 'insert')
  assert.equal(ops[0].startLine, 1)
  assert.equal(ops[0].endLine, 3)
  assert.equal(ops[1].kind, 'patch')
  assert.equal(ops[1].id, 'b')
  assert.equal(ops[1].endLine, 7)
})

test('parseInsertElements：一插多条时按内层 indent 拆开', () => {
  const text = ['- insert:', '    - id: a', '      name: p', '      config:', '        x: 1', '    - id: b', '      name: q'].join('\n')
  const [op] = parsePatchOps(text)
  const els = parseInsertElements(op)
  assert.deepEqual(els.map((e) => e.id), ['a', 'b'])
  assert.equal(els[1].lines[0], '    - id: b')
  assert.equal(els[1].startLine, 5)
})

test('entryIds / isOwnEntryId / modelEntryId', () => {
  const text = ['- insert:', '    - id: route-x', '      name: p', '- id: route-y', '  name: q'].join('\n')
  assert.deepEqual(entryIds(text), ['route-x', 'route-y'])
  assert.equal(isOwnEntryId(MODEL_ENTRY_PREFIX + 'abc'), true)
  assert.equal(isOwnEntryId('route-other'), false)
  assert.equal(modelEntryId('My-Local-Model'), 'qwen3-local-my-local-model')
  assert.match(modelEntryId(''), /^qwen3-local-model/)
})

test('locateProvider：从 profile 读出 api/baseURL/displayName/models', () => {
  const got = locateProvider(PROFILE)
  assert.ok(got)
  assert.equal(got.api, 'openai-completions')
  assert.equal(got.baseURL, 'http://127.0.0.1:8080/v1')
  assert.equal(got.displayName, 'Local Provider')
  assert.equal(got.models.length, 1)
  assert.equal(got.models[0].id, 'my-local-model')
  assert.equal(got.models[0].contextWindow, 8192)
  assert.equal(locateProvider('# 空'), null)
})

test('applySingleModelPatch：按 id 合并不改入参', () => {
  const src = [{ id: 'a', name: 'A', contextWindow: 1 }]
  const out = applySingleModelPatch(src, [{ id: 'a', name: 'A2' }, { id: 'b', name: 'B' }])
  assert.equal(src[0].name, 'A')
  assert.deepEqual(out, [{ id: 'a', name: 'A2', contextWindow: 1 }, { id: 'b', name: 'B' }])
})

test('parseLlamaModels：data[] 与 models[] 两种都认，导出 contextWindow/maxTokens', () => {
  const fromData = parseLlamaModels(LLAMA_TWO)
  assert.deepEqual(fromData.map((m) => m.id), ['my-local-model', 'qwen3-coder-30b-a3b'])
  assert.equal(fromData[0].contextWindow, 3072)
  assert.equal(fromData[0].maxTokens, 1536)
  assert.equal(fromData[0].contextWindowTrain, 262144)
  const fromModels = parseLlamaModels(LLAMA_ONE)
  assert.equal(fromModels.length, 1)
  assert.equal(fromModels[0].id, 'my-local-model')
  assert.equal(fromModels[0].contextWindow, 3072)
})

test('modelFingerprint：同 id 不同体积算变化', () => {
  const a = modelFingerprint({ id: 'x', contextWindow: 1 })
  const b = modelFingerprint({ id: 'x', contextWindow: 1 })
  const c = modelFingerprint({ id: 'x', contextWindow: 1, sizeBytes: 9 })
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test('renderModelPatch：insert 形态带 provider 全字段，覆盖形态只写一条 models', () => {
  const ins = renderModelPatch(
    { id: 'm1', name: 'M1', contextWindow: 3072, maxTokens: 1536 },
    { provider: { displayName: '本地', api: 'openai-completions', baseURL: 'http://127.0.0.1:8080/v1', apiKeyEnv: 'K' }, entryId: 'route-a' },
  )
  const [op] = parsePatchOps(ins)
  assert.equal(op.kind, 'insert')
  const el = parseInsertElements(op)[0]
  assert.equal(el.id, 'route-a')
  assert.equal(el.name, PROVIDER_PLUGIN)
  for (const line of ['displayName:', 'api:', 'baseURL:', 'apiKeyEnv:', 'models:', '- id: m1', 'contextWindow: 3072', 'maxTokens: 1536']) {
    assert.ok(ins.includes(line), `缺 ${line}`)
  }
  const ov = renderModelPatch({ id: 'm1', name: 'M1' }, { targetId: 'route-a' })
  const [op2] = parsePatchOps(ov)
  assert.equal(op2.kind, 'patch')
  assert.equal(op2.id, 'route-a')
  assert.equal(op2.name, PROVIDER_PLUGIN)
  assert.ok(!ov.includes('displayName:'), '覆盖形态不该重写 provider 级字段')
})

test('effectiveModels：profile 表 + platform 的 insert 条目', () => {
  const platform = renderModelPatch({ id: 'qwen3-coder-30b-a3b', name: 'Coder', contextWindow: 16384, maxTokens: 8192 }, { provider: { api: 'openai-completions' }, entryId: 'route-b' })
  const eff = effectiveModels(PROFILE, platform)
  assert.deepEqual(eff.models.map((m) => m.id), ['my-local-model', 'qwen3-coder-30b-a3b'])
  assert.equal(eff.models[1].contextWindow, 16384)
})

test('effectiveModels：不把别的 provider 的模型混进来', () => {
  const patch = `- id: route-x\n  name: '${PROVIDER_PLUGIN}'\n  config:\n    providers:\n      other-local:\n        api: openai-completions\n        models:\n          - id: nope\n`
  const eff = effectiveModels(PROFILE, patch)
  assert.deepEqual(eff.models.map((m) => m.id), ['my-local-model'])
})

test('fetchLlamaModels：/v1 不通时回落裸根', async () => {
  const calls = []
  const got = await fetchLlamaModels('http://h:1/v1', {
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === 'http://h:1/v1/models') return { ok: false, status: 502, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => LLAMA_ONE }
    },
  })
  assert.deepEqual(calls, ['http://h:1/v1/models', 'http://h:1/models'])
  assert.equal(got.models.length, 1)
})

test('fetchLlamaProps：拿 n_ctx', async () => {
  const got = await fetchLlamaProps('http://h:1/v1', {
    fetchImpl: async (url) =>
      url === 'http://h:1/props'
        ? { ok: true, status: 200, json: async () => ({ default_generation_settings: { n_ctx: 4096, params: { max_tokens: -1 } } }) }
        : { ok: false, status: 404, json: async () => ({}) },
  })
  assert.equal(got.nCtx, 4096)
})

/* --------------------------------------------------------- 编排层行为 */

test('list：本地模型与路由逐条比对（same / missing）', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    const got = await box.route.list()
    assert.equal(got.ok, true)
    const byId = new Map(got.rows.map((r) => [r.id, r]))
    assert.equal(byId.get('my-local-model').status, 'same')
    assert.equal(byId.get('qwen3-coder-30b-a3b').status, 'missing')
    assert.equal(byId.get('qwen3-coder-30b-a3b').liveContextWindow, 16384)
  } finally {
    box.cleanup()
  }
})

test('list：LLM 离线时也出表，已有模型标 offline', async () => {
  const box = sandbox()
  try {
    const route = createModelRoute({
      platformPatchPath: box.platformPatchPath,
      profilePatchPath: box.profilePatchPath,
      checkpointPath: box.checkpointPath,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    const got = await route.list()
    assert.equal(got.ok, true)
    assert.equal(got.source, null)
    const row = got.rows.find((r) => r.id === 'my-local-model')
    assert.equal(row.status, 'offline')
  } finally {
    box.cleanup()
  }
})

test('apply：新模型 → 追加一条 insert 条目，带 contextWindow/maxTokens', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    const res = await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    assert.equal(res.ok, true, res.error)
    assert.equal(res.plan[0].action, 'add')
    const text = readFileSync(box.platformPatchPath, 'utf8')
    const els = parsePatchOps(text).flatMap((op) => (op.kind === 'insert' ? parseInsertElements(op) : []))
    assert.equal(els.length, 1)
    assert.equal(els[0].id, 'route-qwen3-local-qwen3-coder-30b-a3b')
    assert.ok(text.includes('contextWindow: 16384'), text)
    assert.ok(text.includes('maxTokens: 8192'), text)
    assert.equal(box.reloads.length, 1)
    assert.deepEqual(box.reloads[0].map((m) => m.id), ['my-local-model', 'qwen3-coder-30b-a3b'])
  } finally {
    box.cleanup()
  }
})

test('apply：已有模型改名 → 写一条指向自己条目的覆盖补丁', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    const first = await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    assert.equal(first.ok, true, first.error)
    const second = await box.route.apply([{ id: 'qwen3-coder-30b-a3b', name: '代码模型' }])
    assert.equal(second.ok, true, second.error)
    assert.equal(second.plan[0].action, 'update')
    const text = readFileSync(box.platformPatchPath, 'utf8')
    const ops = parsePatchOps(text)
    const patches = ops.filter((o) => o.kind === 'patch')
    assert.equal(patches.length, 1)
    assert.equal(patches[0].id, 'route-qwen3-local-qwen3-coder-30b-a3b')
    const eff = effectiveModels(PROFILE, text)
    const m = eff.models.find((x) => x.id === 'qwen3-coder-30b-a3b')
    assert.equal(m.name, '代码模型')
    assert.equal(m.contextWindow, 16384, '没被覆盖的字段要留着')
  } finally {
    box.cleanup()
  }
})

test('apply：没有变化时不写文件、不重载', async () => {
  const box = sandbox()
  try {
    const res = await box.route.apply([{ id: 'my-local-model', name: 'My Local Model' }])
    assert.equal(res.ok, true, res.error)
    assert.equal(res.plan[0].action, 'unchanged')
    assert.equal(readFileSync(box.platformPatchPath, 'utf8'), '')
    assert.equal(box.reloads.length, 0)
  } finally {
    box.cleanup()
  }
})

test('apply：新模型在 LLM 离线且没勾「我确认」→ 拒绝写入', async () => {
  const box = sandbox()
  try {
    const route = createModelRoute({
      platformPatchPath: box.platformPatchPath,
      profilePatchPath: box.profilePatchPath,
      checkpointPath: box.checkpointPath,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    const res = await route.apply([{ id: 'brand-new-model' }])
    assert.equal(res.ok, false)
    assert.match(res.error, /不在服务状态/)
    assert.equal(readFileSync(box.platformPatchPath, 'utf8'), '')
    const forced = await route.apply([{ id: 'brand-new-model', confirmed: true }])
    assert.equal(forced.ok, true, forced.error)
    assert.ok(readFileSync(box.platformPatchPath, 'utf8').includes('brand-new-model'))
  } finally {
    box.cleanup()
  }
})

test('apply：文件变化（stale）未确认 → 拒绝', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    const bigger = { data: [{ ...LLAMA_TWO.data[1], meta: { ...LLAMA_TWO.data[1].meta, size: 1 } }] }
    const route = createModelRoute({
      platformPatchPath: box.platformPatchPath,
      profilePatchPath: box.profilePatchPath,
      checkpointPath: box.checkpointPath,
      fetchImpl: fakeFetch((url) => (/\/models/.test(url) ? bigger : undefined)),
    })
    const res = await route.apply([{ id: 'qwen3-coder-30b-a3b', name: '新名字' }])
    assert.equal(res.ok, false)
    assert.match(res.error, /文件已经变化/)
  } finally {
    box.cleanup()
  }
})

test('apply：profile 原生模型改名 → 追加 models 行（provider 已声明不重复写），且不动 profile 文件', async () => {
  const box = sandbox()
  try {
    const before = readFileSync(box.profilePatchPath, 'utf8')
    const res = await box.route.apply([{ id: 'my-local-model', name: '我的本地模型' }])
    assert.equal(res.ok, true, res.error)
    assert.equal(res.plan[0].action, 'add-override')
    assert.equal(readFileSync(box.profilePatchPath, 'utf8'), before, 'profile 层不许被改')
    const text = readFileSync(box.platformPatchPath, 'utf8')
    // provider 已在 profile 层声明（routes.provider.found），宿主会报
    // 「configurable provider "xxx" is already declared」，所以这里只写 models，
    // 不再重复 displayName/api/baseURL/apiKeyEnv。
    for (const line of ['- id: my-local-model', 'name:']) {
      assert.ok(text.includes(line), text)
    }
    assert.ok(!text.includes('displayName:'), `provider 已声明时不该重复写 displayName:\n${text}`)
    const eff = effectiveModels(PROFILE, text)
    const m = eff.models.find((x) => x.id === 'my-local-model')
    assert.equal(m.name, '我的本地模型')
  } finally {
    box.cleanup()
  }
})

test('apply：多条一起保存，逐条写、互不覆盖', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    const res = await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }, { id: 'my-local-model', name: '主模型' }])
    assert.equal(res.ok, true, res.error)
    const text = readFileSync(box.platformPatchPath, 'utf8')
    const eff = effectiveModels(PROFILE, text)
    assert.deepEqual(eff.models.map((m) => m.id), ['my-local-model', 'qwen3-coder-30b-a3b'])
    assert.equal(eff.models[0].name, '主模型')
    assert.equal(eff.models[1].contextWindow, 16384)
    assert.equal(box.reloads.length, 1, '一批只重载一次')
  } finally {
    box.cleanup()
  }
})

test('apply：不动别的 provider 的补丁（rea-mcp 那类）', async () => {
  const foreign = '- insert:\n    - id: rea-mcp\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        disabled: true\n'
  const box = sandbox({ platform: foreign, live: LLAMA_TWO })
  try {
    const res = await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    assert.equal(res.ok, true, res.error)
    const text = readFileSync(box.platformPatchPath, 'utf8')
    assert.ok(text.startsWith(foreign.trimEnd()), text)
    assert.equal(entryIds(text).filter((x) => x === 'rea-mcp').length, 1)
  } finally {
    box.cleanup()
  }
})

test('remove：删自己插的模型 → 条目一起走（同 entryId 的旧补丁会被清掉，不会累加）', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b', name: '代码模型' }])
    // v0.5.16 起写盘前会 dropOpsByEntryId 清掉同 entryId 的旧补丁，所以第二次 apply
    // 不会让文件变成 2 条 —— 同一模型永远只留 1 条。
    assert.equal(parsePatchOps(readFileSync(box.platformPatchPath, 'utf8')).length, 1)
    const res = await box.route.remove(['qwen3-coder-30b-a3b'])
    assert.equal(res.ok, true, res.error)
    assert.deepEqual(res.removed, ['qwen3-coder-30b-a3b'])
    const text = readFileSync(box.platformPatchPath, 'utf8')
    assert.ok(!text.includes('qwen3-coder-30b-a3b'), text)
    assert.deepEqual(effectiveModels(PROFILE, text).models.map((m) => m.id), ['my-local-model'])
    assert.equal(box.reloads.length, 3)
  } finally {
    box.cleanup()
  }
})

test('remove：profile 原生的模型不删，给出提示', async () => {
  const box = sandbox()
  try {
    const res = await box.route.remove(['my-local-model'])
    assert.equal(res.ok, false)
    assert.match(res.error, /profile 层/)
  } finally {
    box.cleanup()
  }
})

test('remove：只删一条时不让别的模型的块跟着消失', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    await box.route.apply([{ id: 'my-local-model', name: '主模型' }])
    const res = await box.route.remove(['qwen3-coder-30b-a3b'])
    assert.equal(res.ok, true, res.error)
    const text = readFileSync(box.platformPatchPath, 'utf8')
    assert.ok(!text.includes('qwen3-coder-30b-a3b'), text)
    assert.ok(text.includes('my-local-model'), text)
    const eff = effectiveModels(PROFILE, text)
    assert.equal(eff.models.length, 1)
    assert.equal(eff.models[0].name, '主模型')
  } finally {
    box.cleanup()
  }
})

test('remove：回读校验失败（模型删不掉）→ 不落盘', async () => {
  const box = sandbox()
  try {
    writeFileSync(
      box.platformPatchPath,
      renderModelPatch({ id: 'keep-me', name: 'K' }, { provider: { api: 'openai-completions' }, entryId: 'route-keep' }),
      'utf8',
    )
    const before = readFileSync(box.platformPatchPath, 'utf8')
    const route = createModelRoute({
      platformPatchPath: box.platformPatchPath,
      profilePatchPath: box.profilePatchPath,
      checkpointPath: box.checkpointPath,
      fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({}) }),
      applyPatchesTo: () => ({ base: null, models: [{ id: 'keep-me' }], ops: [] }),
    })
    const res = await route.remove(['keep-me'])
    assert.equal(res.ok, false)
    assert.equal(readFileSync(box.platformPatchPath, 'utf8'), before)
  } finally {
    box.cleanup()
  }
})

test('apply：model-check.json 记下指纹，下次同文件不再算 stale', async () => {
  const box = sandbox({ live: LLAMA_TWO })
  try {
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    const cp = JSON.parse(readFileSync(box.checkpointPath, 'utf8'))
    assert.ok(cp['qwen3-coder-30b-a3b'])
    assert.ok(cp['qwen3-coder-30b-a3b'].fingerprint)
    const got = await box.route.list()
    assert.equal(got.rows.find((r) => r.id === 'qwen3-coder-30b-a3b').status, 'same')
  } finally {
    box.cleanup()
  }
})

test('apply：非法协议（不是 openai-completions）时拒绝', async () => {
  // 注意：这里必须换掉 qwen3-local 自己那段（credit-hub 在前，string.replace 只会换第一个）
  const anthropicProfile = PROFILE.slice(0, PROFILE.indexOf('qwen3-local:')) + PROFILE.slice(PROFILE.indexOf('qwen3-local:')).replace('api: openai-completions', 'api: anthropic-messages')
  const box = sandbox({ profile: anthropicProfile })
  try {
    const res = await box.route.apply([{ id: 'x' }])
    assert.equal(res.ok, false)
    assert.match(res.error, /openai-completions/)
  } finally {
    box.cleanup()
  }
})

/* ------------------------------------------- 用宿主真实实现校验写入结果 */

const YAML_ENTRY = process.env.GSI_TEST_YAML_ENTRY
const APPLY_PATCHES = process.env.GSI_TEST_APPLY_PATCHES

async function loadYaml() {
  if (!YAML_ENTRY) return null
  const mod = await import(YAML_ENTRY)
  return mod.default ?? mod
}

async function loadApplyPatches() {
  if (!APPLY_PATCHES) return null
  const mod = await import(APPLY_PATCHES)
  return mod.applyPatches
}

test('真 YAML：写入的 platform 层能被解析成「insert 条目 + 覆盖补丁」', async (t) => {
  const yaml = await loadYaml()
  if (!yaml) return t.skip('未设置 GSI_TEST_YAML_ENTRY')
  const box = sandbox({ live: LLAMA_TWO })
  try {
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b', name: '代码模型' }])
    const text = readFileSync(box.platformPatchPath, 'utf8')
    const ops = yaml.parse(text)
    assert.ok(Array.isArray(ops), '顶层必须是数组')
    assert.equal(ops.length, 2)
    const ins = ops[0].insert
    assert.equal(ins.length, 1)
    assert.equal(ins[0].id, 'route-qwen3-local-qwen3-coder-30b-a3b')
    assert.equal(ins[0].name, PROVIDER_PLUGIN)
    const prov = ins[0].config.providers[PROVIDER_ID]
    assert.equal(prov.api, 'openai-completions')
    assert.equal(prov.models.length, 1)
    assert.equal(prov.models[0].contextWindow, 16384)
    assert.equal(prov.models[0].maxTokens, 8192)
    assert.equal(ops[1].id, 'route-qwen3-local-qwen3-coder-30b-a3b')
    assert.equal(ops[1].name, PROVIDER_PLUGIN)
    assert.equal(ops[1].config.providers[PROVIDER_ID].models[0].name, '代码模型')
  } finally {
    box.cleanup()
  }
})

test('真 YAML：provider 全字段（displayName/apiKeyEnv/中文名）能原样读回', async (t) => {
  const yaml = await loadYaml()
  if (!yaml) return t.skip('未设置 GSI_TEST_YAML_ENTRY')
  const box = sandbox()
  try {
    await box.route.apply([{ id: 'my-local-model', name: '我的本地模型' }])
    const ops = yaml.parse(readFileSync(box.platformPatchPath, 'utf8'))
    const prov = ops[0].insert[0].config.providers[PROVIDER_ID]
    assert.equal(prov.displayName, 'Local Provider')
    assert.equal(prov.apiKeyEnv, 'LOCAL_API_KEY')
    assert.equal(prov.baseURL, 'http://127.0.0.1:8080/v1')
    assert.equal(prov.models[0].name, '我的本地模型')
  } finally {
    box.cleanup()
  }
})

test('真 applyPatches：插入的条目 + 指向它的覆盖补丁，结果是两行独立的 provider', async (t) => {
  const applyPatches = await loadApplyPatches()
  if (!applyPatches) return t.skip('未设置 GSI_TEST_APPLY_PATCHES')
  const yaml = await loadYaml()
  if (!yaml) return t.skip('需要 GSI_TEST_YAML_ENTRY')
  const box = sandbox()
  try {
    await box.route.apply([{ id: 'my-local-model', name: '我的本地模型' }])
    const profile = yaml.parse(PROFILE)
    const platform = yaml.parse(readFileSync(box.platformPatchPath, 'utf8'))
    const warns = []
    const composed = flat(applyPatches(profile, platform, (msg, ...args) => warns.push([msg, ...args])))
    assert.deepEqual(warns, [], '宿主不该报任何 patch 警告')
    assert.equal(composed.length, 3, 'profile 两条 + 我们插的一条')
    const own = composed.find((e) => e.id === 'route-qwen3-local-my-local-model')
    assert.ok(own, '插入的条目要在')
    assert.equal(own.config.providers[PROVIDER_ID].models[0].name, '我的本地模型')
    const orig = composed.find((e) => e.id === 'llm-pi-ai')
    assert.equal(orig.config.providers[PROVIDER_ID].models[0].name, 'My Local Model', 'profile 原表不该被动')
  } finally {
    box.cleanup()
  }
})

test('真 applyPatches：后插的覆盖补丁能定位到先插的条目', async (t) => {
  const applyPatches = await loadApplyPatches()
  if (!applyPatches) return t.skip('未设置 GSI_TEST_APPLY_PATCHES')
  const yaml = await loadYaml()
  if (!yaml) return t.skip('需要 GSI_TEST_YAML_ENTRY')
  const box = sandbox()
  try {
    await box.route.apply([{ id: 'my-local-model', name: '旧名' }])
    await box.route.apply([{ id: 'my-local-model', name: '新名' }])
    const profile = yaml.parse(PROFILE)
    const platform = yaml.parse(readFileSync(box.platformPatchPath, 'utf8'))
    const warns = []
    const composed = flat(applyPatches(profile, platform, (msg, ...args) => warns.push([msg, ...args])))
    assert.deepEqual(warns, [])
    const own = composed.find((e) => e.id.startsWith(MODEL_ENTRY_PREFIX))
    assert.equal(own.config.providers[PROVIDER_ID].models[0].name, '新名')
  } finally {
    box.cleanup()
  }
})

test('真 applyPatches：一批两条不同模型 → 两条独立的 provider 行，互不覆盖', async (t) => {
  const applyPatches = await loadApplyPatches()
  if (!applyPatches) return t.skip('未设置 GSI_TEST_APPLY_PATCHES')
  const yaml = await loadYaml()
  if (!yaml) return t.skip('需要 GSI_TEST_YAML_ENTRY')
  const box = sandbox({ live: LLAMA_TWO })
  try {
    const res = await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }, { id: 'my-local-model', name: '主模型' }])
    assert.equal(res.ok, true, res.error)
    const profile = yaml.parse(PROFILE)
    const platform = yaml.parse(readFileSync(box.platformPatchPath, 'utf8'))
    const composed = flat(applyPatches(profile, platform, () => {}))
    const rows = composed.filter((e) => String(e.name || '').includes('dsh-llm-pi-ai'))
    assert.equal(rows.length, 3, 'profile 1 条 + 插件 2 条')
    const ids = rows.map((r) => r.config.providers[PROVIDER_ID].models[0].id)
    assert.deepEqual(ids.sort(), ['my-local-model', 'my-local-model', 'qwen3-coder-30b-a3b'])
  } finally {
    box.cleanup()
  }
})

test('删一条「profile 也有同一个 id」的模型：只删我们插的那条，模型仍在 profile 里（不报失败）', async (t) => {
  const yaml = await loadYaml()
  if (!yaml) return t.skip('需要 GSI_TEST_YAML_ENTRY')
  const box = sandbox({ live: LLAMA_TWO })
  try {
    // my-local-model 同时存在于 profile 表与 llama；写一条只改名字的覆盖
    const add = await box.route.apply([{ id: 'my-local-model', name: '主模型' }])
    assert.equal(add.ok, true, add.error)
    const rows = (await box.route.list()).rows
    const row = rows.find((r) => r.id === 'my-local-model')
    assert.ok(row.entryId && row.entryId.startsWith(MODEL_ENTRY_PREFIX), '应该由我们插的那条承载')
    const res = await box.route.remove(['my-local-model'])
    assert.equal(res.ok, true, res.error)
    assert.deepEqual(res.stillInProfile, ['my-local-model'])
    const platform = yaml.parse(readFileSync(box.platformPatchPath, 'utf8')) || []
    assert.deepEqual(platform, [], 'platform 层被清空')
    // profile 原表未被动
    assert.match(readFileSync(box.profilePatchPath, 'utf8'), /name: My Local Model/)
  } finally {
    box.cleanup()
  }
})
test('真 applyPatches：删完之后树里彻底没有这个模型，且没有悬空补丁警告', async (t) => {
  const applyPatches = await loadApplyPatches()
  if (!applyPatches) return t.skip('未设置 GSI_TEST_APPLY_PATCHES')
  const yaml = await loadYaml()
  if (!yaml) return t.skip('需要 GSI_TEST_YAML_ENTRY')
  const box = sandbox({ live: LLAMA_TWO })
  try {
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b' }])
    await box.route.apply([{ id: 'qwen3-coder-30b-a3b', name: '代码模型' }])
    const res = await box.route.remove(['qwen3-coder-30b-a3b'])
    assert.equal(res.ok, true, res.error)
    const profile = yaml.parse(PROFILE)
    const platform = yaml.parse(readFileSync(box.platformPatchPath, 'utf8'))
    const warns = []
    const composed = flat(applyPatches(profile, platform, (msg, ...args) => warns.push([msg, ...args])))
    assert.deepEqual(warns, [])
    assert.ok(!JSON.stringify(composed).includes('qwen3-coder-30b-a3b'))
  } finally {
    box.cleanup()
  }
})
