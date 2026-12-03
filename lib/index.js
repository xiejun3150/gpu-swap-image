/**
 * gpu-swap-image — GPU 接力门面插件（Host 半边）
 *
 * 一次调用完成：借用显存（停 LLM → 起 ComfyUI）→ 本地出图 → 归还显存（停 ComfyUI → 恢复 LLM）。
 *
 * 设计要点：
 *  1. 显存交接交给 vram-switcher 的 Python 守护进程做「阻塞式交接」，等到 ComfyUI 真正就绪才返回；
 *     若 vram-switcher 不可用，则退化为自管进程。
 *  2. 出图阶段纯 ComfyUI 调用，绝不再碰 LLM。
 *  3. 归还显存放在 finally 里，无论出图成功、失败、超时都会执行。
 *  4. 「开启本地 / 关闭本地」总开关（localSwitch）决定链路是否执行：
 *     - 开启后由本插件负责拉起本地 LLM（含进程退出自动重拉）；
 *     - 关闭后停掉 LLM 与 ComfyUI，并且不再执行任何接力链路；
 *     - 开关是插件的内存状态，DSH 重启回到「关闭」。
 *  5. Client 半边（./client）在两个入口注册同一个按钮：
 *       - 输入框旁：conversation.input.left
 *       - 右侧边栏：sidebar.* 视图（宿主提供该槽位时）
 *     两处都走 /api/gpu-swap-image 这一个 Host 入口，与 gpu_swap_local 工具共用同一套实现。
 */
import { spawn } from 'node:child_process'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  copyFileSync,
  openSync,
  closeSync,
  renameSync,
} from 'node:fs'
import { dirname, resolve, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createModelRoute, discoverCheckpointPath } from './models.js'

export const name = 'gpu-swap-image'
export const inject = ['tools']

const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DEFAULT_WORKFLOW = resolve(PKG_ROOT, 'workflow.t2i.sdxl.json')
const API_BASE = '/api/gpu-swap-image'
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8')).version || 'unknown'
  } catch {
    return 'unknown'
  }
})()

/* --------------------------------------------------------- asar 内的宿主包 */

// 热生效要调宿主自己的 recomposeProfile（@deepseek-ai/dsh-app-boot）。
// 但 app-boot 的 import 链里有 4 个包 npmjs 上根本不存在（cordis-plugin-loader /
// cordis-plugin-group）或没被任何 bundle 传递依赖带进 profile（dsh-home-paths /
// dsh-launch-environment）—— 它们只以 asar 形式随宿主发布。profile 的解析路径看不到
// 应用内的 node_modules，所以直接 import 会 ERR_MODULE_NOT_FOUND。
//
// 办法：给这几个包名装一个解析钩子，指回宿主自己的 asar。只对本插件源码里出现的
// @deepseek-ai/* 生效，别的包一概不碰；拿不到 asar 就老老实实返回 undefined，
// 让 Node 按默认规则解析（失败也只是热重载退化成「重启后生效」）。
const ASAR_INNER = ['dsh', 'node_modules']
const HOST_ONLY_PKGS = {
  '@deepseek-ai/cordis-plugin-loader': 1,
  '@deepseek-ai/cordis-plugin-group': 1,
  '@deepseek-ai/dsh-home-paths': 1,
  '@deepseek-ai/dsh-launch-environment': 1,
}

/** 找宿主安装目录：app.asar 的上一级就是 resources/，再上一级是 exe 所在目录 */
function findAsarRoot() {
  // 包可能装在 profile（C:\Users\...\.dsh\profiles\desktop\node_modules\gpu-swap-image）里，
  // 也可能在仓库里开发 —— 两种位置往上找都到不了宿主。真正可靠的是「宿主进程自己在哪」：
  // Electron 里 process.execPath 就是 <安装目录>\DeepSeek Harness.exe。
  const dirs = []
  for (const f of [process.execPath]) if (f) dirs.push(dirname(dirname(f)))
  const envDirs = [process.env.DSH_APP_EXE, process.env.DSH_INSTALL_DIR].filter(Boolean)
  for (const d of envDirs) dirs.push(d.endsWith('.exe') ? dirname(dirname(d)) : d)
  // 兜底：宿主 asar 里跑的时候，execPath 会被抹成 asar 内部路径，就按工程常见安装位置找
  dirs.push(join(homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness'))
  dirs.push('C:\\Program Files\\DeepSeek Harness')
  for (const d of dirs) {
    const p = join(d, 'resources', 'app.asar')
    // Electron 装了 asar 支持后，app.asar 在 stat 下表现为目录（isFile() 为 false），
    // 所以只能用 existsSync 判断「这个包在不在」。
    try {
      if (existsSync(p)) return p
    } catch {
      /* 下一个 */
    }
  }
  return null
}

let asarHookInstalled = false
let asarHookResult = null
let asarLoadError = ''
/** 最近一次热重载在各条路线上失败的原因，供 /diag 排障用 */
let lastReloadHmrError = ''
let lastReloadBootError = ''
/** apply() 拿到的根上下文；HTTP 路由在别的 fiber 里跑，靠它才能摸到宿主服务 */
let currentRoot = null

/**
 * 把「只在宿主 asar 里」的几个包挂到模块解析链上。幂等。
 * @returns {{ready:boolean, asar?:string, hooked?:boolean, reason?:string}}
 */
export function installAsarResolver() {
  if (asarHookResult) return asarHookResult
  const asar = findAsarRoot()
  if (!asar) {
    asarHookResult = { ready: false, reason: '找不到宿主 app.asar' }
    return asarHookResult
  }
  if (asarHookInstalled) return asarHookResult
  asarHookInstalled = true
  try {
    const mod = process.getBuiltinModule('node:module')
    if (mod.registerHooks) {
      mod.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (HOST_ONLY_PKGS[specifier]) {
            // specifier 形如 @deepseek-ai/xxx，asar 里位于 <app.asar>/dsh/node_modules/@deepseek-ai/xxx
            // 注意：asar 路径要走 URL 拼接，用 path.join 拼出来的反斜杠路径 Node 的 ESM 解析器不认。
            const asarUrl = pathToFileURL(asar).href
            return {
              url: `${asarUrl}/${ASAR_INNER.join('/')}/${specifier.replace(/\\/g, '/')}/lib/index.js`,
              format: 'module',
              shortCircuit: true,
            }
          }
          return nextResolve(specifier, context)
        },
      })
      asarHookResult = { ready: true, asar, hooked: true }
    } else {
      // 老 Node 没有同步钩子：退化成「靠主进程已加载的同一个模块实例」
      asarHookResult = { ready: true, asar, hooked: false, reason: '当前 Node 不支持 registerHooks' }
    }
  } catch (e) {
    asarHookResult = { ready: false, asar, reason: String(e?.message || e) }
  }
  return asarHookResult
}

/* ------------------------------------------------------------------ utils */

const isWin = process.platform === 'win32'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function stripSlash(url) {
  return String(url || 'http://127.0.0.1:8188').replace(/\/+$/, '')
}

async function httpJson(url, { method = 'GET', body, timeout = 15000 } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    if (!res.ok) {
      const msg = typeof data === 'string' ? data : JSON.stringify(data)
      throw new Error(`HTTP ${res.status} ${url} :: ${String(msg).slice(0, 400)}`)
    }
    return data
  } finally {
    clearTimeout(timer)
  }
}

async function portOpen(port, host = '127.0.0.1') {
  try {
    const net = await import('node:net')
    return await new Promise((done) => {
      const s = new net.Socket()
      const finish = (ok) => {
        s.destroy()
        done(ok)
      }
      s.setTimeout(800, () => finish(false))
      s.once('error', () => finish(false))
      s.connect(port, host, () => finish(true))
    })
  } catch {
    return false
  }
}

/* ------------------------------------------------------------- settings */

/**
 * 配置页保存的键。Host 的 config editor 把它们写进 cordis.patch.yml；
 * 调用 apply 时再把它们覆盖到 settings 上。没配 configForms 的部署由
 * /api/gpu-swap-image/settings 直接写到 data/runtime.json，同样在启动时覆盖。
 */
const CONFIG_KEYS = [
  'llmPort',
  'llamaServerPath',
  'llamaCwd',
  'modelPath',
  'modelAlias',
  'llmArgs',
  'llmReadyTimeoutSeconds',
  'comfyPort',
  'comfyPython',
  'comfyDir',
  'comfyArgs',
  'comfyReadyTimeout',
  'baseUrl',
  'workflowPath',
  'promptNode',
  'imageTimeoutSeconds',
  'outputDir',
  'comfyOutputRoot',
  'manageVRAM',
  'leaseSeconds',
  'idleReleaseSeconds',
  'vramProfile',
  'pythonPath',
  'dataDir',
  'localSwitchOnLoad',
  'localSwitchKeepLLMAlive',
  'localWatchdogSeconds',
  'keepLLMRunningOnOff',
  'panelRelay',
  'daemonPath',
]

const RUNTIME_FILE = resolve(PKG_ROOT, 'data', 'runtime.json')

/** 配置页「恢复默认」用的值；也是 GET /settings 里给界面比对的基础。 */
const DEFAULT_SETTINGS = {
  llmPort: 8080,
  llamaServerPath: '',
  llamaCwd: '',
  modelPath: '',
  modelAlias: '',
  llmArgs: [],
  llmReadyTimeoutSeconds: 240,
  comfyPort: 8188,
  comfyPython: '',
  comfyDir: '',
  comfyArgs: [],
  comfyReadyTimeout: 600,
  baseUrl: '',
  workflowPath: '',
  promptNode: '6',
  imageTimeoutSeconds: 600,
  outputDir: '',
  comfyOutputRoot: '',
  manageVRAM: true,
  leaseSeconds: 900,
  // 0 = 老行为：每张图都停 ComfyUI 把 LLM 拉回来；>0 = 出图后让 ComfyUI 继续占显存，空闲这么久（秒）再交还
  idleReleaseSeconds: 0,
  vramProfile: '',
  pythonPath: '',
  dataDir: '',
  localSwitchOnLoad: false,
  localSwitchKeepLLMAlive: true,
  localWatchdogSeconds: 30,
  keepLLMRunningOnOff: false,
  panelRelay: 'http://127.0.0.1:8099',
}

function readRuntimeOverrides() {
  try {
    if (!existsSync(RUNTIME_FILE)) return {}
    const data = JSON.parse(readFileSync(RUNTIME_FILE, 'utf8'))
    const out = {}
    for (const k of CONFIG_KEYS) if (k in data) out[k] = data[k]
    return out
  } catch {
    return {}
  }
}

function writeRuntimeOverrides(patch) {
  const current = readRuntimeOverrides()
  for (const [k, v] of Object.entries(patch)) {
    if (!CONFIG_KEYS.includes(k)) continue
    if (v === null || v === undefined) delete current[k]
    else current[k] = v
  }
  mkdirSync(dirname(RUNTIME_FILE), { recursive: true })
  const tmp = `${RUNTIME_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`)
  renameSync(tmp, RUNTIME_FILE)
  return current
}

function asList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean)
  const text = String(v == null ? '' : v)
  // 一行一个参数；没换行就按 shell 规则拆（处理引号），保证单行写法也能用
  const lines = text.includes('\n') ? text.split(/\r?\n/) : [text]
  const out = []
  for (const line of lines) {
    const s = line.trim()
    if (!s) continue
    if (s.includes('"') || s.includes("'")) {
      const re = /"([^"]*)"|'([^']*)'|(\S+)/g
      let m
      while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3])
    } else {
      out.push(...s.split(/\s+/))
    }
  }
  return out.filter(Boolean)
}
/**
 * 从交接配置（profile.local.json）里把「实际在用的参数」拆成设置页的字段。
 *
 * 为什么需要这个：交接配置是 vram-switcher 的原生格式，命令行是一整串 args，
 * 设置页的输入框却是分字段的。以前两者不通——设置页空着、程序照跑，用户
 * 会以为参数硬编码在代码里。这个函数把 args 反解成字段，供 /settings 显示
 * 「当前实际生效」以及一键导入成真正的配置。
 *
 * 拆法：args[0] 是可执行文件；-m/-a/--port/--host 的值分别进 modelPath/modelAlias/
 * llmPort，其余全部当「额外启动参数」。--host 固定 127.0.0.1 不进配置。
 */
function splitLaunchArgs(rawArgs) {
  const args = Array.isArray(rawArgs) ? rawArgs.map(String) : []
  const out = { exe: '', cwd: '', model: '', alias: '', port: null, extra: [] }
  if (!args.length) return out
  let i = 0
  if (/\.(exe|bat|cmd|sh)$/i.test(args[0])) {
    out.exe = args[0]
    i = 1
  }
  for (; i < args.length; i += 1) {
    const a = args[i]
    const take = () => (i + 1 < args.length ? args[(i += 1)] : '')
    if (a === '-m' || a === '--model') out.model = take()
    else if (a === '-a' || a === '--alias') out.alias = take()
    else if (a === '--port') {
      const v = Number(take())
      if (Number.isFinite(v) && v > 0) out.port = v
    } else if (a === '--host') take()
    else if (/^--port=(\d+)$/.test(a)) out.port = Number(a.slice(7))
    else if (/^--model=(.+)$/.test(a)) out.model = a.slice(8)
    else out.extra.push(a)
  }
  return out
}

/** 读交接配置，返回 { ok, path, patch } —— patch 是可直接并进插件配置的字段集合。 */
export function profileFacts(profilePath) {
  const raw = String(profilePath || '').trim()
  if (!raw) return { ok: false, error: '没有配置 vramProfile' }
  const abs = isAbsolute(raw) ? raw : resolve(PKG_ROOT, raw)
  if (!existsSync(abs)) return { ok: false, error: `交接配置不存在：${abs}` }
  let profile
  try {
    profile = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (err) {
    return { ok: false, error: `交接配置不是合法 JSON：${err?.message || err}` }
  }
  const patch = {}
  const llm = profile?.services?.llm
  if (llm) {
    const variant = llm.start?.profiles?.[llm.start?.engine || 'moe'] || llm.start || {}
    const f = splitLaunchArgs(variant.args)
    if (f.exe) patch.llamaServerPath = f.exe
    if (variant.cwd) patch.llamaCwd = variant.cwd
    if (f.model) patch.modelPath = f.model
    if (f.alias) patch.modelAlias = f.alias
    if (f.port) patch.llmPort = f.port
    if (f.extra.length) patch.llmArgs = f.extra
  }
  const image = profile?.services?.image
  if (image) {
    const variant = image.start?.profiles?.[image.start?.engine || 'comfyui'] || image.start || {}
    const f = splitLaunchArgs(variant.args)
    if (f.exe) patch.comfyPython = f.exe
    if (variant.cwd) patch.comfyDir = variant.cwd
    if (f.port) patch.comfyPort = f.port
    if (f.extra.length) patch.comfyArgs = f.extra
  }
  return { ok: true, path: abs, patch }
}

function applyProfileOverlay(profile, s) {
  if (!profile || typeof profile !== 'object') return
  const llm = profile.services?.llm
  const image = profile.services?.image
  if (llm) {
    if (llm.port && !s.llmPort) s.llmPort = Number(llm.port)
    const variant = llm.start?.profiles?.[llm.start?.engine || 'moe'] || llm.start || {}
    const args = Array.isArray(variant.args) ? variant.args.map(String) : []
    if (args.length) {
      const looksExe = (a) => /\.exe$/i.test(a)
      if (!s.llamaServerPath && looksExe(args[0])) s.llamaServerPath = args[0]
      if (!s.llamaCwd && variant.cwd) s.llamaCwd = variant.cwd
      const mi = args.indexOf('-m')
      if (!s.modelPath && mi >= 0 && args[mi + 1]) s.modelPath = args[mi + 1]
      const ai = args.indexOf('-a')
      if (!s.modelAlias && ai >= 0 && args[ai + 1]) s.modelAlias = args[ai + 1]
    }
  }
  if (image) {
    if (image.port && !s.comfyPort) s.comfyPort = Number(image.port)
    const args = Array.isArray(image.start?.args) ? image.start.args.map(String) : []
    if (args.length) {
      if (!s.comfyPython && /\.exe$/i.test(args[0])) s.comfyPython = args[0]
      if (!s.comfyDir && image.start?.cwd) s.comfyDir = image.start.cwd
    }
  }
}

/** 显式运行期设置里会出现的路径键；相对值一律按包根解析。 */
/**
 * 由 config 里每个键的首选值拼出 runtime 覆盖。
 * 有持久化过的覆盖就用它，没有再退回 patch 里的值 —— 这样 patch 只写
 * "schema 默认值不适用" 的那几项（端口、包内相对路径），其余走默认。
 */
function seedOverridesFromConfig(s) {
  const out = {}
  for (const k of CONFIG_KEYS) {
    const v = Array.isArray(s[k]) ? s[k] : s[k]
    const d = DEFAULT_SETTINGS[k]
    const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
    if (empty) continue
    if (Array.isArray(v) ? !(Array.isArray(d) && JSON.stringify(v) === JSON.stringify(d)) : v !== d) out[k] = v
  }
  return out
}
const PATH_KEYS = ['llamaServerPath', 'llamaCwd', 'modelPath', 'comfyPython', 'comfyDir', 'workflowPath', 'outputDir', 'comfyOutputRoot', 'vramProfile', 'pythonPath', 'dataDir', 'daemonPath']

/** 把配置里的相对路径按包根解析，让人可以只写 data/xxx 而不必写死安装位置。 */
function resolvePaths(s) {
  for (const k of PATH_KEYS) {
    const v = typeof s[k] === 'string' ? s[k].trim() : ''
    if (!v || isAbsolute(v)) continue
    s[k] = resolve(PKG_ROOT, v)
  }
  return s
}

/**
 * 由 config 里每个键的首选值拼出 runtime 覆盖。
 * 有持久化过的覆盖就用它，没有再退回 patch 里的值 —— 这样 patch 只写
 * "schema 默认值不适用" 的那几项（端口、包内相对路径），其余走默认。
 */
function seedOverridesFromSettings(s) {
  const out = {}
  for (const k of CONFIG_KEYS) {
    const v = s[k]
    const d = DEFAULT_SETTINGS[k]
    const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
    if (empty) continue
    if (Array.isArray(v) ? !(Array.isArray(d) && JSON.stringify(v) === JSON.stringify(d)) : v !== d) out[k] = v
  }
  return out
}
/** 把 config 里没写的 ComfyUI 地址按端口拼出来。 */
function normalizeSettings(s) {
  if (!s.baseUrl) s.baseUrl = `http://127.0.0.1:${Number(s.comfyPort || 8188)}`
  s.llmArgs = asList(s.llmArgs)
  s.comfyArgs = asList(s.comfyArgs)
  resolvePaths(s)
  return s
}
function nowIso() {
  return new Date().toISOString()
}

function fmtSeconds(ms) {
  return Number((ms / 1000).toFixed(1))
}

/* --------------------------------------------------------------- workflow */

function loadWorkflow(path) {
  const json = JSON.parse(readFileSync(path, 'utf8'))
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error(`工作流必须是 API 格式的对象：${path}`)
  }
  if (json.nodes && Array.isArray(json.nodes)) {
    throw new Error('检测到 UI 格式工作流（含 nodes 数组），请用 ComfyUI 的「导出(API)」格式')
  }
  return json
}

function findNodeByClass(graph, classType) {
  for (const [id, node] of Object.entries(graph)) {
    if (node && node.class_type === classType) return id
  }
  return null
}

function setPrompt(graph, positive, negative, promptNode) {
  const node = promptNode && graph[promptNode] ? promptNode : findNodeByClass(graph, 'CLIPTextEncode')
  if (!node) throw new Error('工作流里没有 CLIPTextEncode 节点，请用 promptNode 指定节点 id')
  if (typeof positive === 'string' && positive.trim()) {
    graph[node].inputs.text = positive
  }
  const posText = graph[node].inputs.text || ''
  const negNode =
    Array.from(Object.keys(graph)).find(
      (id) => graph[id]?.class_type === 'CLIPTextEncode' && id !== node && graph[id].inputs.text !== posText,
    ) || null
  if (negNode && typeof negative === 'string' && negative.trim()) {
    graph[negNode].inputs.text = negative
  }
  return { promptNode: node, negativeNode: negNode }
}

function setPixels(graph, width, height) {
  const id = findNodeByClass(graph, 'EmptyLatentImage')
  if (!id) return false
  graph[id].inputs.width = Math.round(Number(width))
  graph[id].inputs.height = Math.round(Number(height))
  return true
}

function setSampler(graph, steps, seed) {
  const id = findNodeByClass(graph, 'KSampler') || findNodeByClass(graph, 'KSamplerAdvanced')
  if (!id) return false
  if (Number.isFinite(Number(steps)) && Number(steps) > 0) graph[id].inputs.steps = Math.round(Number(steps))
  if (Number.isFinite(Number(seed)) && Number(seed) >= 0) graph[id].inputs.seed = Math.round(Number(seed))
  return true
}

/* ------------------------------------------------- vram-switcher bridge */

/**
 * 找一个能跑守护脚本的 Python：环境变量 → 显式配置 → DSH 运行时的内置 python → PATH。
 * 不写死任何人的家目录 —— 换台机器也能用。
 */
function discoverPython() {
  const candidates = []
  const home = process.env.DSH_HOME || process.env.USERPROFILE || process.env.HOME || ''
  const runtimes = process.env.DSH_RUNTIMES_DIR || (home ? resolve(home, 'dsh-runtimes') : '')
  if (runtimes && existsSync(runtimes)) {
    for (const name of readdirSync(runtimes)) {
      for (const rel of ['dependencies/python/python.exe', 'dependencies/python/bin/python3', 'python/python.exe', 'python/bin/python3']) {
        candidates.push(resolve(runtimes, name, rel))
      }
    }
  }
  candidates.push('python3', 'python')
  for (const c of candidates) {
    if (!c) continue
    if (c.includes('/') || c.includes('\\') ? !existsSync(c) : false) continue
    return c
  }
  return 'python'
}
class VramBridge {
  constructor(settings, logger) {
    this.settings = settings
    this.logger = logger
    this.child = null
    this.buf = ''
    this.pending = []
    this.seq = 0
  }

  get pythonPath() {
    return (
      this.settings.pythonPath ||
      process.env.DSH_VRAM_PYTHON ||
      discoverPython()
    )
  }

  get daemonPath() {
    if (this.settings.daemonPath) return this.settings.daemonPath
    if (this.settings.vramDaemonPath) return this.settings.vramDaemonPath
    // 首选插件自带的 vendor 副本：显存交接能力随插件走，不依赖别的包的安装位置
    const bundled = resolve(PKG_ROOT, 'vendor/vram-switcher/dsh-plugin/daemon.py')
    if (existsSync(bundled)) return bundled
    return 'dsh-vram-switcher/dsh-plugin/daemon.py'
  }

  /** 随包携带的 Python 依赖目录（psutil / vram_switcher），启动守护进程时注入 PYTHONPATH。 */
  vendorPaths() {
    const out = []
    for (const rel of ['vendor/vram-switcher', 'vendor/python']) {
      const dir = resolve(PKG_ROOT, rel)
      if (existsSync(dir)) out.push(dir)
    }
    return out
  }

  /**
   * 守护进程只认 5 个 op：status / acquire / release / ensure_tts / shutdown。
   * 「停 LLM」「起 ComfyUI」不是独立命令，而是 acquire(mode) 的副作用：
   *   acquire('image') → 停 LLM 并拉起 ComfyUI；acquire('tts') → 停 ComfyUI 并拉起 TTS；
   *   release()       → 按 profile 恢复到默认状态（把 LLM 请回来）。
   * 所以「开启本地」不能直接调守护进程，必须走 profile 里的 start 能力（见 llmAutoStart）。
   */

  /** daemonPath 可以写相对名（从 profile 的 node_modules 里找），也可以写绝对路径。 */
  resolveDaemon() {
    const raw = this.daemonPath
    if (isAbsolute(raw)) return raw
    const candidates = []
    if (process.env.DSH_PROFILE_DIR) candidates.push(resolve(process.env.DSH_PROFILE_DIR, 'node_modules', raw))
    // 本包通常装在 <profile>/node_modules/gpu-swap-image，向上三级即 profile 根
    candidates.push(resolve(PKG_ROOT, '..', raw))
    candidates.push(resolve(PKG_ROOT, '..', '..', 'node_modules', raw))
    for (const c of candidates) if (existsSync(c)) return c
    return candidates[0]
  }

  get enabled() {
    return this.settings.manageVRAM !== false
  }

  async call(op, args = {}, timeoutMs = 900000) {
    const profile = this.settings.vramProfile
    if (!profile) throw new Error('缺少 vramProfile 配置')
    const daemon = this.resolveDaemon()
    if (!existsSync(daemon)) {
      throw new Error(`找不到 vram-switcher 守护脚本：${daemon}`)
    }
    this.start(daemon)
    const id = ++this.seq
    const payload = { id, op, ...args, profile_path: profile }
    if (this.settings.dataDir) payload.data_dir = this.settings.dataDir
    return await new Promise((resolveP, rejectP) => {
      const timer = setTimeout(() => {
        this.pending = this.pending.filter((p) => p.id !== id)
        rejectP(new Error(`vram-switcher ${op} 超时（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
      this.pending.push({
        id,
        settle: (err, data) => {
          clearTimeout(timer)
          err ? rejectP(err) : resolveP(data)
        },
      })
    this.child.stdin.write(JSON.stringify(payload) + '\n')
    })
  }

  start(daemon = this.resolveDaemon()) {
    if (this.child && !this.child.killed) return
    const args = [daemon, '--profile', this.settings.vramProfile]
    if (this.settings.leaseSeconds) args.push('--lease-seconds', String(this.settings.leaseSeconds))
    if (this.settings.dataDir) args.push('--data-dir', this.settings.dataDir)
    this.logger?.info?.(`[gpu-swap-image] 启动 vram-switcher 守护进程：${this.pythonPath} ${args.join(' ')}`)
    // 自带依赖（psutil / vram_switcher）通过 PYTHONPATH 注入，宿主 Python 站点包不必再装
    const vendor = this.vendorPaths()
    const env = { ...process.env }
    if (vendor.length) {
      env.PYTHONPATH = [vendor.join(isWin ? ';' : ':'), env.PYTHONPATH].filter(Boolean).join(isWin ? ';' : ':')
      env.PYTHONIOENCODING = env.PYTHONIOENCODING || 'utf-8'
    }
    this.child = spawn(this.pythonPath, args, {
      cwd: dirname(daemon),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this.onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.on('exit', (code) => {
      const err = new Error(`vram-switcher 守护进程退出（code=${code}）`)
      for (const p of this.pending) p.settle(err)
      this.pending = []
      this.child = null
    })
    this.child.on('error', (err) => {
      for (const p of this.pending) p.settle(err)
      this.pending = []
      this.child = null
    })
  }

  onData(chunk) {
    this.buf += chunk
    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.logger?.debug?.(`[gpu-swap-image] 守护进程输出：${line.slice(0, 500)}`)
        continue
      }
      const slot = this.pending.find((p) => p.id === msg.id)
      if (!slot) continue
      this.pending = this.pending.filter((p) => p !== slot)
      // 乐观并发：等宿主把这条消息处理完再回调，适应非宿主环境
      queueMicrotask(() => {
        try {
          if (msg.ok) slot.settle(null, msg.data)
          else slot.settle(new Error(String(msg.error || 'vram-switcher 返回失败')))
        } catch (err) {
          this.logger?.warn?.(`[gpu-swap-image] 守护进程回调失败：${err?.message || err}`)
        }
      })
    }
  }

  dispose() {
    if (this.child && !this.child.killed) {
      try {
        this.child.stdin.write(JSON.stringify({ op: 'shutdown' }) + '\n')
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          this.child?.kill()
        } catch {
          /* ignore */
        }
      }, 1500)
    }
    this.child = null
  }
}

/* ---------------------------------------------------------------- plugin */

export function apply(ctx, rawSettings = {}) {
  // HTTP 路由在别的 fiber 里跑，拿不到这里的 ctx；记一份根上下文，热重载才摸得到宿主服务
  currentRoot = (typeof ctx.root === 'object' && ctx.root) || ctx
  // 显式配置 → runtime.json 覆盖 → 交接配置（profile.local.json）兜底，三层依次合并。
  // runtime.json 只认 CONFIG_KEYS，第一次启动时顺手把 profile 里的事实落盘成可编辑的值。
  const settings = { ...rawSettings }
  const onDisk = readRuntimeOverrides()
  // 交接配置兜底：config / runtime.json 都没写的东西，从 profile.local.json 里读出来
  const seeded = {}
  {
    const p = settings.vramProfile || onDisk.vramProfile || DEFAULT_SETTINGS.vramProfile
    // ⚠ 这里必须先按包根把相对路径解析掉再 existsSync。
    //   宿主进程的 CWD 是 DSH 安装目录（如 <安装目录>\app），而 patch 里写的是包内相对路径
    //   `data/profile.local.json`，直接 existsSync 会 false → 播种整段被跳过 →
    //   设置页所有输入框空着，但运行期 startLLMProcess() 又自己去读那个文件，照样能跑。
    //   这正是「配置页没填任何东西却能正常执行」的成因，不是硬编码。
    const abs = p ? (isAbsolute(p) ? p : resolve(PKG_ROOT, p)) : ''
    if (abs && existsSync(abs)) {
      try {
        applyProfileOverlay(JSON.parse(readFileSync(abs, 'utf8')), seeded)
      } catch {
        /* 读不了就跳过，运行期还会按 profile 兜底 */
      }
    }
  }
  // 优先级：profile 播种 < 来自 config 的非默认值 < runtime.json
  //（patch 里写的端口、包内相对路径要真正生效，不能停在 bundle 默认值上）
  Object.assign(settings, seeded, seedOverridesFromSettings(settings), onDisk)
  normalizeSettings(settings)

  const logger = ctx.logger?.('gpu-swap-image') ?? ctx.logger ?? null
  const log = (level, msg) => {
    const fn = logger?.[level]
    if (typeof fn === 'function') fn(`[gpu-swap-image] ${msg}`)
    else logger?.info?.(`[gpu-swap-image] ${msg}`)
  }

  const bridge = new VramBridge(settings, logger)
  ctx.effect(() => () => bridge.dispose(), 'gpu-swap-image.vram')

  // 配置页（没有 configForms 时）保存后的热更新：合并进 settings，并尽量落盘
  let persistConfig = null
  // 把本地模型原地写进 profile 层已有 llm-pi-ai 条目（由 configEditor 提供）
  let editProviderConfig = null
  const patchSettings = async (next = {}) => {
    const clean = {}
    for (const [k, v] of Object.entries(next || {})) {
      if (!CONFIG_KEYS.includes(k)) continue
      clean[k] = v
    }
    Object.assign(settings, clean)
    normalizeSettings(settings)
    let persisted = 'memory'
    if (typeof persistConfig === 'function') {
      try {
        await persistConfig(clean)
        persisted = 'config'
      } catch (err) {
        log('warn', `写回宿主配置失败，改写 runtime.json：${err?.message || err}`)
      }
    }
    if (persisted !== 'config') {
      try {
        writeRuntimeOverrides(clean)
        persisted = 'runtime.json'
      } catch (err) {
        log('warn', `写 runtime.json 失败：${err?.message || err}`)
        persisted = 'memory'
      }
    }
    return { ok: true, persisted, settings: settingsSnapshot() }
  }

  function settingsSnapshot() {
    const out = {}
    for (const k of CONFIG_KEYS) out[k] = settings[k]
    return out
  }

  /* ---------------- 本地模型路由（platform 层 $DSH_HOME/cordis.patch.yml） */

  /*
   * 只写「platform 层」，即 $DSH_HOME/cordis.patch.yml —— 与 DSH 本体「加入模型」落在同一层。
   * 每个模型一条自己的 insert 条目（id 前缀 route-qwen3-local-），改它就在后面追加一条以该条目
   * id 为目标的覆盖补丁。profile 层的 provider 表一个字节都不动，删模型也只删我们自己插的那条。
   */
  const platformPatchPath = () => join(dshHome(), 'cordis.patch.yml')
  const profilePatchPath = () => join(dshHome(), 'profiles', currentProfile(), 'cordis.patch.yml')

  function dshHome() {
    if (process.env.DSH_HOME) return resolve(process.env.DSH_HOME)
    return join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
  }

  function currentProfile() {
    return process.env.DSH_PROFILE || 'desktop'
  }

  /*
   * 热生效：把 platform 层的补丁写进文件后，用 DSH 自己的重组合入口让整棵树重新算一遍。
   *
   * 走哪条路由（按可靠性排序）：
   *   1) ctx.hmr.reconcileProfile()  —— 与「插件管理」「配置编辑器」完全同一条路：它从 manifest 和
   *      两份 patch 文件重新读一遍，内部调 app-boot 的 recompose()，连运行期解析一起刷新，
   *      还会替换磁盘上已变化的插件代码。**必须包在 hmr.runExclusive() 里**，否则源码里直接抛
   *      "HMR profile reconciliation must run inside runExclusive"。
   *   2) ctx.configEditor —— 配置编辑器同款的 reconcileProfilePatches(root, patches, 'dsh')。
   *   3) 都不在（例如 headless / ACP 组合包关掉了 HMR）就如实返回 ok:false，
   *      由上层提示「重启后生效」——绝不能让保存因为热重载失败而变成失败。
   *
   * 早先直接调 boot.recomposeProfile() 一直失败，原因在 app-boot 内部：它拿根 Include entry 用的是模块级
   * WeakMap `bootstrapIncludes.get(ctx)`，key 是 boot() 里那个原始 Context；而插件拿到的 ctx 是 Cordis
   * 包过 Proxy 的副本，符号打印出来一模一样、对象身份却不是同一个（Symbol.for('cordis.original') 只挂在
   * createTraceable 包装的服务值上，Context 本身没有），所以永远取不到 —— 这条路本来就是死路。
   */
  async function reloadRoutes() {
    // 1) 首选：宿主自己的 HMR 服务
    try {
      const hmr = currentRoot ? safeGet(currentRoot, 'hmr') : null
      if (hmr && typeof hmr.reconcileProfile === 'function' && typeof hmr.runExclusive === 'function') {
        const out = await hmr.runExclusive(() => hmr.reconcileProfile([]))
        const warnList = Array.isArray(out?.warnings) ? out.warnings : []
        const pending = Array.isArray(out?.pending) ? out.pending.length : 0
        return {
          reloaded: true,
          via: 'hmr',
          warnings: warnList.length,
          // 把告警原文带出来：只报个数字没法判断是「无伤大雅」还是「条目根本没起来」
          warningDetails: warnList.slice(0, 5).map((w) => String(w).slice(0, 400)),
          pendingModules: pending,
          ...(out?.restartReason ? { restartReason: out.restartReason } : {}),
        }
      }
    } catch (err) {
      // 嵌套事务、HMR 已销毁等情况会抛出来；继续走后备路线
      lastReloadHmrError = String(err?.message || err)
    }

    // 2) 后备：app-boot 的 reconcileProfilePatches（配置编辑器同款，不带运行期解析）
    try {
      const res = installAsarResolver()
      const boot = await import('@deepseek-ai/dsh-app-boot').catch((e) => {
        asarLoadError = `${res.ready ? '' : `[asar: ${res.reason}] `}${String(e?.message || e)}`
        return null
      })
      if (boot && typeof boot.readProfilePatches === 'function' && typeof boot.reconcileProfilePatches === 'function') {
        const root = currentRoot || findRootContext()
        if (root) {
          const profileCtx = safeGet(root, 'profileContext')
          if (profileCtx) {
            const patches = boot.readProfilePatches('dsh', profileCtx)
            const warnings = await boot.reconcileProfilePatches(root, patches, 'dsh')
            return { reloaded: true, via: 'app-boot', warnings: Array.isArray(warnings) ? warnings.length : 0 }
          }
        }
      }
    } catch (err) {
      lastReloadBootError = String(err?.message || err)
    }

    return {
      reloaded: false,
      reason:
        '宿主没有可用的 HMR 服务（可能被组合包禁用），本次保存需要重启后生效' +
        (lastReloadHmrError ? `；hmr: ${lastReloadHmrError}` : '') +
        (lastReloadBootError ? `；app-boot: ${lastReloadBootError}` : ''),
    }
  }

  /**
   * 找「宿主 boot() 创建的根上下文」。
   * recompose 用的是模块级 WeakMap `bootstrapIncludes.get(ctx)`，key 是 boot() 里那个**原始**
   * Context 实例；而插件拿到的 ctx 是 Cordis 包了一层 Proxy 的。WeakMap 按对象身份比对，
   * Proxy ≠ target，所以直接传 ctx.root 一定查不到 —— 必须先用 Symbol.for('cordis.original')
   * 把 Proxy 背后的原始对象取出来，再逐级向上爬到最外层（root 的 root 指向自己）。
   */
  const CORDIS_ORIGINAL = Symbol.for('cordis.original')

  /** 剥掉 Cordis 的 Proxy，拿到原始 Context 对象（取不到就返回原值）。 */
  function unwrapCtx(c) {
    if (!c || typeof c !== 'object') return c
    try {
      const raw = c[CORDIS_ORIGINAL]
      if (raw && typeof raw === 'object' && raw !== c) return raw
    } catch {
      /* 不是 proxy */
    }
    return c
  }

  function findRootContext() {
    let cur = unwrapCtx(ctx)
    const seen = new Set()
    let top = cur
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur)
      top = cur
      let next = null
      try {
        next = unwrapCtx(cur.root || null)
      } catch {
        next = null
      }
      if (!next || next === cur) break
      cur = next
    }
    // 确认最外层确实带 loader（boot 里 provide 了 loader 服务）
    for (const c of [top, unwrapCtx(ctx)]) {
      if (!c) continue
      try {
        if ((typeof c.get === 'function' && c.get('loader')) || c.loader) return c
      } catch {
        /* 继续 */
      }
    }
    return top || null
  }

  /**
   * 找根 Include entry。
   * 依据宿主 mountRootInclude 的真实实现：根 Include 是被 create() 出来的 entry，
   * options.id === 'include'、options.name === 'cordis:include'，config 里带 path 与 patches。
   * （早先用「没有父 entry」的启发式判断过不准 —— entries() 返回的就是 entry 本身。）
   */
  function findRootInclude(root) {
    let rows = []
    try {
      rows = [...root.loader.entries()]
    } catch {
      return null
    }
    const entries = rows.map((r) => (r?.options ? r : r?.entry)).filter(Boolean)
    return (
      entries.find((e) => e.options?.id === 'include' && e.options?.name === 'cordis:include') ||
      entries.find((e) => e.options?.name === 'cordis:include') ||
      entries.find((e) => e.options?.id === 'include') ||
      null
    )
  }

  /** 取宿主服务：拿不到（没 provide、插件不在依赖链上）就返回 null，不抛。 */
  function safeGet(c, name) {
    if (!c) return null
    try {
      return c.get(name) ?? null
    } catch {
      return null
    }
  }

  /** 诊断用：把 loader 里真实存在的 entry 结构摊平成可 JSON 化的数组 */
  function describeLoader() {
    const root = findRootContext()
    if (!root) return { root: null, rows: [], note: '找不到根上下文' }
    let rows = []
    try {
      rows = [...root.loader.entries()]
    } catch (err) {
      return { root: true, rows: [], note: `entries() 失败：${err?.message || err}` }
    }
    const include = rows.find((r) => (r?.options ?? r)?.id === 'include') || null
    return {
      root: true,
      isUnwrapped: unwrapCtx(ctx) !== ctx,
      count: rows.length,
      hasInclude: !!include,
      includePatches: Array.isArray(include?.options?.config?.patches)
        ? include.options.config.patches.length
        : null,
      entries: rows.slice(0, 3).map((r) => ({
        id: r.options?.id ?? null,
        name: r.options?.name ?? null,
      })),
      ids: rows.map((r) => r.options?.id).filter(Boolean),
    }
  }

  // 不依赖 JSON 比较的粗判：凡是我们自己插的 id 前缀，都视为 platform 层内容
  function isPlatformPatch(p) {
    const ids = [p?.id, ...(Array.isArray(p?.insert) ? p.insert.map((x) => x?.id) : [])].filter(Boolean)
    return ids.some((id) => String(id).startsWith('route-qwen3-local-') || id === 'rea-mcp')
  }

  let modelRoute = null
  function models() {
    if (modelRoute) return modelRoute
    modelRoute = createModelRoute({
      platformPatchPath: platformPatchPath(),
      profilePatchPath: profilePatchPath(),
      checkpointPath: discoverCheckpointPath(),
      llmPort: llmPort(),
      llmHost: '127.0.0.1',
      log,
      reloadRoute: reloadRoutes,
      // 桥接函数：models() 可能早于 configEditor 就绪，所以每次调用时现读变量。
      // 未就绪时抛带 EDITOR_MISSING 标记的错误，models.js 据此回退到 platform 层写法。
      editProviderConfig: async (args) => {
        if (typeof editProviderConfig !== 'function') {
          const e = new Error('宿主没有 configEditor')
          e.code = 'EDITOR_MISSING'
          throw e
        }
        return editProviderConfig(args)
      },
    })
    return modelRoute
  }

  const comfyPort = () => comfyPortNum()
  const llmPort = () => Number(settings.llmPort || 8080)
  const comfyPortNum = () => Number(settings.comfyPort || 8188)
  const comfyBase = () => stripSlash(settings.baseUrl || `http://127.0.0.1:${comfyPortNum()}`)
  const workflowPath = () => {
    const p = settings.workflowPath || DEFAULT_WORKFLOW
    return isAbsolute(p) ? p : resolve(PKG_ROOT, p)
  }
  const promptNodeDef = () => settings.promptNode || '6'
  const outDir = () => settings.outputDir || resolve(PKG_ROOT, 'output')
  const keepLLMAlive = () => settings.localSwitchKeepLLMAlive !== false
  const watchdogMs = () => Math.max(5000, Number(settings.localWatchdogSeconds || 30) * 1000)

  /* ---------------------------------------------------- 本地开关状态机 */

  const local = {
    on: false,
    since: null,
    reason: '',
    lastError: null,
    watchdog: null,
    busy: false,
    lastAction: null,
  }

  /** LLM 是否真的在服务（8080 上可能是别的进程，必须探到 llama-server 的接口才认）。 */
  async function llmHealth() {
    try {
      const data = await httpJson(`http://127.0.0.1:${llmPort()}/props`, { timeout: 4000 })
      if (!data || typeof data !== 'object') return { up: false }
      return {
        up: true,
        alias: data.model_alias || data.model_path?.split(/[\\/]/).pop() || null,
        n_ctx: data.default_generation_settings?.n_ctx ?? null,
        slots: Array.isArray(data.slots) ? data.slots.length : null,
        chat_model: data.chat_template ? (data.model_alias || null) : null,
      }
    } catch {
      return { up: false }
    }
  }

  async function comfyHealth() {
    try {
      const stats = await httpJson(`${comfyBase()}/system_stats`, { timeout: 5000 })
      const dev = stats?.devices?.[0] || {}
      return {
        up: true,
        vram_total: dev.vram_total ?? null,
        vram_free: dev.vram_free ?? null,
        name: dev.name ?? null,
      }
    } catch {
      return { up: false }
    }
  }

  function stopWatchdog() {
    if (local.watchdog) {
      clearInterval(local.watchdog)
      local.watchdog = null
    }
  }

  /** 开启后保活：LLM 被别的进程挤掉（或崩溃）时自动重拉，直到用户关闭本地。 */
  function startWatchdog() {
    if (!keepLLMAlive()) return
    stopWatchdog()
    globalThis.setTimeout(() => {
      local.watchdog = globalThis.setInterval(async () => {
        if (!local.on || local.busy) return
        // 出图交接期间 LLM 本来就该停着，等它回来再说
        if (await portOpen(comfyPort())) return
        const h = await llmHealth()
        if (h.up) return
        log('warn', '本地模式：LLM 不在服务状态，自动重拉')
        try {
          await ensureLLM('watchdog')
        } catch (err) {
          local.lastError = String(err?.message || err)
          log('warn', `本地模式重拉失败：${local.lastError}`)
        }
      }, watchdogMs())
    }, watchdogMs())
  }

  async function ensureLLM(reason) {
    const h = await llmHealth()
    if (h.up) return { ok: true, already: true, health: h }
    const r = await startLLMProcess(reason)
    // 等到 /props 真正可用再算完成（llama-server 是先 listen 再加载模型）
    const deadline = Date.now() + Math.max(30, Number(settings.llmReadyTimeoutSeconds || 240)) * 1000
    while (Date.now() < deadline) {
      const again = await llmHealth()
      if (again.up) return { ok: true, already: false, health: again, launched: r }
      await sleep(1500)
    }
    throw new Error(`LLM 在 ${Math.round((deadline - Date.now()) / 1000)}s 内没有就绪（端口 ${llmPort()}）`)
  }

  /**
   * 拉起 llama-server。
   * 参数来源两层：配置文件（设置页可改的 llamaServerPath / modelPath / llmArgs …）优先，
   * 没填的再回落到交接配置（profile.local.json）里同名服务。
   * 为什么不走守护进程：它的 start 只存在于 acquire 里（acquire 走的是「image」通道会去停 LLM），
   * 这里读同一份 profile，保证参数与接力时一致。
   */
  async function startLLMProcess(reason) {
    const rawProfilePath = settings.vramProfile
    // 交接配置是可选的：配置层把 llamaServerPath / modelPath / llmArgs 都填了的话，
    // 没有这个文件也能起（pnpm 每次升级都会清掉 data/，不该因此起不来）。
    const profilePath = rawProfilePath ? (isAbsolute(rawProfilePath) ? rawProfilePath : resolve(PKG_ROOT, rawProfilePath)) : ''
    const hasProfile = Boolean(profilePath) && existsSync(profilePath)
    const selfSufficient = Boolean(settings.llamaServerPath && settings.modelPath)
    if (!hasProfile && !selfSufficient) {
      throw new Error(
        `找不到 vram profile：${profilePath || '(未配置 vramProfile)'}；` +
          '配置页的「llama-server 路径」和「模型文件」也没填，没有可用的启动参数来源',
      )
    }
    const profile = hasProfile ? JSON.parse(readFileSync(profilePath, 'utf8')) : {}
    /*
     * 两种 profile 形态都要认：
     *  A. vram-switcher 原生：{ services: { llm: { start: { engine, profiles: { <engine>: { args[], cwd } } } } } }
     *     —— args[0] 就是可执行文件，其余是参数；
     *  B. 简化：{ llm: { exe, model, args, cwd } } 或直接平铺。
     */
    const svc = profile?.services?.llm && typeof profile.services.llm === 'object' ? profile.services.llm : null
    let llm = profile.llm || profile
    if (svc?.start) {
      const engine = svc.start.engine || llm.engine || 'moe'
      const variant = svc.start.profiles?.[engine] || svc.start
      llm = { args: variant.args || [], cwd: variant.cwd || '${DATA_DIR}', env: variant.env }
    }
    const rawArgs = Array.isArray(llm.args)
      ? llm.args.map(String)
      : typeof llm.args === 'string'
        ? tokenizeArgs(llm.args)
        : Array.isArray(llm.extra_args)
          ? llm.extra_args.map(String)
          : []
    let profileExe = llm.exe || llm.exe_path || llm.binary
    let profileArgs = []
    if (!profileExe && rawArgs.length && /\.exe$/i.test(rawArgs[0])) {
      profileExe = rawArgs[0]
      profileArgs = rawArgs.slice(1)
    } else {
      profileArgs = rawArgs
    }
    const profileCwd = llm.cwd && !llm.cwd.includes('${DATA_DIR}') ? llm.cwd : null

    // ---- 配置文件优先 ----
    let exe = settings.llamaServerPath || profileExe
    if (!exe)
      throw new Error(`找不到 llama-server 可执行文件（设置页「llama-server 路径」没填，profile 的 args[0] 也不是 .exe）：${profilePath}`)
    if (!isAbsolute(exe)) exe = resolve(settings.llamaCwd || profileCwd || (profilePath ? dirname(profilePath) : PKG_ROOT), exe)
    if (!existsSync(exe)) throw new Error(`llama-server 不存在：${exe}`)

    const model = settings.modelPath || (typeof llm.model === 'string' ? llm.model : null)
    const alias = settings.modelAlias || null
    const extra = asList(settings.llmArgs)
    const portNum = llmPort()

    let args
    if (extra.length) {
      // 填了「额外参数」= 用户要全权掌控：原样使用，只把 {model}/{port}/{alias} 占位符换成当前值。
      // 但 -m / -a / --port / --host 这四个是「没有就起不来」的，用户漏填就补上——
      // 否则设置页填了一堆调优参数反而启动失败，很难自己看出是缺了哪个。
      const fill = (a) =>
        String(a)
          .replaceAll('{model}', String(settings.modelPath || ''))
          .replaceAll('{port}', String(portNum))
          .replaceAll('{alias}', String(settings.modelAlias || ''))
      args = extra.map(fill)
      if (model && !args.includes('-m') && !args.includes('--model')) args.unshift('-m', model)
      if (alias && !args.includes('-a') && !args.includes('--alias')) args.push('-a', alias)
      if (!args.includes('--port')) args.push('--port', String(portNum))
      if (!args.includes('--host')) args.push('--host', '127.0.0.1')
    } else {
      // 没填额外参数：沿用 profile 里调好的那套（含 -ngl / -ot / -c / 缓存），只把模型、端口按设置值覆盖
      args = [...profileArgs]
      if (model) {
        const mi = args.indexOf('-m')
        if (mi >= 0) args[mi + 1] = model
        else args.unshift('-m', model)
      }
      if (alias && !args.includes('-a')) args.push('-a', alias)
      if (!args.includes('--port')) args.push('--port', String(portNum))
      if (!args.includes('--host')) args.push('--host', '127.0.0.1')
      if (!args.length) args = ['-m', String(model || ''), '--host', '127.0.0.1', '--port', String(portNum)]
    }
    // 没有交接配置时不能拿 dirname('') 当基准（那是 '.'，会把日志丢到宿主 CWD）
    const fallbackDir = profilePath ? dirname(profilePath) : PKG_ROOT
    args = args.map((a) => String(a).replaceAll('${DATA_DIR}', settings.dataDir || fallbackDir))
    const dataDir = settings.dataDir || profile.data_dir || fallbackDir
    try {
      mkdirSync(dataDir, { recursive: true })
    } catch {
      /* ignore */
    }
    const logPath = resolve(dataDir, 'llm.log')
    let logFd = null
    try {
      logFd = openSync(logPath, 'a')
    } catch {
      logFd = null
    }
    const cwdRaw = settings.llamaCwd || profileCwd || dirname(exe)
    const child = spawn(exe, args, {
      cwd: cwdRaw,
      detached: true,
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
      windowsHide: true,
      env: { ...process.env, ...(llm.env || {}) },
    })
    if (logFd !== null) {
      try {
        closeSync(logFd)
      } catch {
        /* ignore */
      }
    }
    child.unref()
    log('info', `拉起 LLM（pid=${child.pid}，reason=${reason}）日志：${logPath}`)
    return { pid: child.pid, exe, args, log: logPath }
  }

  /** 把 profile 里存的命令行字符串拆成参数数组（处理引号）。 */
  function tokenizeArgs(text) {
    const out = []
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g
    let m
    while ((m = re.exec(String(text)))) out.push(m[1] ?? m[2] ?? m[3])
    return out
  }

  /** 从配置的启动参数里读上下文长度（-c / --ctx-size，也认 --context-size）。读不到就返回 null。 */
  function contextFromArgs(s) {
    const list = Array.isArray(s.llmArgs) ? s.llmArgs : []
    for (let i = 0; i < list.length; i += 1) {
      const a = String(list[i] ?? '')
      const eq = /^--(?:ctx-size|context-size)=(\d+)$/.exec(a)
      if (eq) return Number(eq[1])
      if (/^(?:-c|--ctx-size|--context-size)$/.test(a)) {
        const v = Number(list[i + 1])
        if (Number.isFinite(v) && v > 0) return v
      }
    }
    return null
  }

  /**
   * 探测端口上「已经开着的」llama-server。
   *
   * 这是用户视角的「开启本地」语义：点一下，本地模型就该可用。
   * 上个宿主被强制关掉时，detached 拉起的 llama-server 会活着留下来 —— 它不是垃圾，
   * 而是一个参数、模型都对得上的现成服务，直接接管比杀掉重开快得多（重开要等模型加载）。
   *
   * 只有一种情况值得警惕：它占着端口但模型/config 和当前配置对不上（用户改过参数），
   * 这时接管会让人以为新参数生效了。所以把「实际在跑的 alias / n_ctx」一并带回，
   * 由调用方判断要不要提示。
   */
  async function probeExistingLLM() {
    const h = await llmHealth()
    if (!h.up) return null
    let title = null
    try {
      const props = await httpJson(`http://127.0.0.1:${llmPort()}/props`, { timeout: 4000 })
      title = props?.model_meta?.n_params ? null : null
      h.model_path = props?.model_path || null
      h.train_ctx = props?.default_generation_settings?.n_ctx_train ?? null
    } catch {
      /* 拿不到细节不影响接管 */
    }
    return { ...h, adopt: true, title }
  }

  async function startLocal(reason) {
    if (local.busy) throw new Error('本地开关正在切换，请稍候')
    local.busy = true
    try {
      log('info', `开启本地：${reason || 'user'}`)
      // 先看端口上是不是已经有一个能用的 llama-server（上次宿主被硬关留下的），有就直接接入
      const existing = await probeExistingLLM()
      let r
      let adopted = false
      if (existing) {
        adopted = true
        const want = String(settings.modelAlias || '').trim()
        const got = String(existing.alias || '').trim()
        const aliasMismatch = want && got && want !== got
        // 上下文长度也要对：用户改过 -c / llmArgs 之后，端口上那个旧进程仍是老参数，
        // 光看 alias 会以为新配置生效了。这里把「配置里想用的」和「实际在跑的」摆到一起。
        const wantCtx = contextFromArgs(settings) ?? null
        const gotCtx = Number(existing.n_ctx) || null
        const ctxMismatch = wantCtx && gotCtx && wantCtx !== gotCtx
        const mismatch = aliasMismatch || ctxMismatch
          ? { want, got, wantCtx, gotCtx }
          : null
        log(
          'info',
          `端口 ${llmPort()} 上已有 LLM 在服务（alias=${got || '?'}，n_ctx=${gotCtx ?? '?'}），直接接入` +
            (mismatch ? `；注意与配置（alias=${want || '?'}，n_ctx=${wantCtx ?? '?'}）不一致` : ''),
        )
        r = {
          ok: true,
          already: true,
          adopted: true,
          health: existing,
          mismatch,
        }
      } else {
        r = await ensureLLM(reason || 'switch:on')
      }
      local.on = true
      local.since = nowIso()
      local.reason = reason || 'user'
      local.lastError = null
      startWatchdog()
      local.busy = false
      const state = await pushState()
      return { ok: true, on: true, adopted, llm: r, state }
    } catch (err) {
      // 起不来就老老实实留在「关闭」：否则按钮变绿但 LLM 不可用，工具还会放行
      local.on = false
      local.since = null
      local.busy = false
      local.lastError = String(err?.message || err)
      log('warn', `开启本地失败：${local.lastError}`)
      await pushState(true).catch(() => {})
      throw err
    } finally {
      local.busy = false
    }
  }

  /**
   * 兜底清掉占用 LLM 端口的 llama-server。
   * 守护进程有时会「边停边起」：刚杀的进程被它重新拉起，而且新进程已经和原来的父进程脱钩，
   * 按端口查发现不了，所以要再按命令行里的 --port <llmPort> 扫一遍。
   * Windows 11 起 wmic 已被移除（ENOENT），这里统一用 PowerShell 的 CIM 查询。
   */
  async function killLLMHard() {
    const port = llmPort()
    const out = await killByPort(port)
    const { execFileSync } = await import('node:child_process')
    let swept = ''
    try {
      // 用双引号串 + 数值拼接：单引号串里的 \s 会被 PowerShell 原样保留，写成
      // String(<port>) 则因 + 在 -match 右侧的绑定优先级问题报 ParserError。
      const script =
        'Get-CimInstance Win32_Process -Filter "Name=\'llama-server.exe\'" | ' +
        'Where-Object { $_.CommandLine -match ("--port\\s+" + ' +
        String(port) +
        ') } | ' +
        'Select-Object -ExpandProperty ProcessId'
      const rows = execFileSync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { encoding: 'utf8', windowsHide: true, timeout: 20000 },
      )
      const pids = [...new Set(String(rows).split(/\s+/).filter((x) => /^\d+$/.test(x)))]
      for (const pid of pids) {
        try {
          execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { windowsHide: true })
        } catch {
          /* ignore */
        }
      }
      swept = pids.length ? `swept ${pids.join(',')}` : 'swept none'
    } catch (err) {
      swept = `sweep-failed: ${String(err?.message || err).slice(0, 80)}`
    }
    return `${out}; ${swept}`
  }

  /** 立刻交还「延迟持有」的显存（不改变开关状态）。 */
  async function releaseNow(reason) {
    const handle = local.leaseHandle
    disarmIdleRelease()
    local.leaseHandle = null
    if (!handle?.leaseHeld) {
      const state = await pushState().catch(() => null)
      return { ok: true, released: false, message: '当前没有占着显存（LLM 应该已经在跑）', state }
    }
    const rel = await release({ reason }, handle).catch((err) => ({ error: String(err?.message || err) }))
    local.lastAction = { action: 'release', at: nowIso(), reason }
    await pushState(true).catch(() => {})
    return { ok: !rel?.error, released: true, release: rel }
  }

  async function stopLocal(reason) {
    if (local.busy) throw new Error('本地开关正在切换，请稍候')
    local.busy = true
    // 关开关一律立刻交还：不能用延迟归还把它拖住
    disarmIdleRelease()
    stopWatchdog()
    // 先摘开关，避免关闭过程中看门狗又把 LLM 拉起来
    local.on = false
    try {
      log('info', `关闭本地：${reason || 'user'}`)
      const out = {}

      // 顺序很重要：先停 ComfyUI（它是「借用方」），再停 LLM。
      // 直接杀进程而不是让守护进程「恢复」—— 恢复的目标状态就是 LLM 在跑。
      try {
        out.comfy = (await comfyHealth()).up
          ? { stopped: await invalidateComfy(), killed: await killByPort(comfyPort()) }
          : 'not running'
      } catch (err) {
        out.comfy_error = String(err?.message || err)
      }

      if (!settings.keepLLMRunningOnOff) {
        try {
          // 守护进程会把「没有 lease 的 LLM」当成需要恢复的目标状态，先让它退场，
          // 否则刚杀掉的 llama-server 会被它重新拉起来。
          if (bridge.enabled && existsSync(bridge.resolveDaemon())) {
            try {
              out.daemon = await bridge.call('shutdown', {}, 8000)
            } catch (err) {
              out.daemon_error = String(err?.message || err)
            }
          }
          out.llm = (await llmHealth()).up ? { killed: await killLLMHard() } : { killed: await killLLMHard(), was: 'not running' }
        } catch (err) {
          out.llm_error = String(err?.message || err)
        }
      } else {
        out.llm = 'kept-running (keepLLMRunningOnOff=true)'
      }

      const leftLLM = await llmHealth()
      const leftComfy = await comfyHealth()
      if (!settings.keepLLMRunningOnOff && leftLLM.up) {
        out.llm_warning = `关闭后 ${llmPort()} 仍在响应，可能有别的进程占着这个端口`
      }
      if (leftComfy.up) {
        out.comfy_warning = `关闭后 ${comfyPort()} 仍在响应，可能有别的进程占着这个端口`
      }
      if (leftLLM.up || leftComfy.up) {
        local.lastError = [out.llm_warning, out.comfy_warning].filter(Boolean).join('；')
      }
      local.since = null
      local.reason = reason || 'user'
      local.busy = false
      const state = await pushState()
      return {
        ok: !leftComfy.up && (settings.keepLLMRunningOnOff || !leftLLM.up),
        on: false,
        stopped: out,
        state,
      }
    } finally {
      local.busy = false
    }
  }

  /* ------------------------------------------------------------ 状态 */

  async function buildState(light = false) {
    const [llm, comfy] = light ? [null, await comfyHealth()] : await Promise.all([llmHealth(), comfyHealth()])
    return {
      on: local.on,
      since: local.since,
      reason: local.reason,
      busy: local.busy,
      last_action: local.lastAction,
      last_error: local.lastError,
      llm,
      comfyui: comfy,
      ports: { llm: llmPort(), comfyui: comfyPort() },
      keep_llm_alive: keepLLMAlive(),
      idle_release_seconds: Number(settings.idleReleaseSeconds) || 0,
      holding_gpu: holdingGpu(),
      idle_release_at: local.idleUntil ? new Date(local.idleUntil).toISOString() : null,
    }
  }

  /** 把开关状态推给 Web 页：客户端在 /events SSE 上订阅，无需轮询也能实时变色。 */
  const sseClients = new Set()
  async function pushState() {
    const payload = await buildState()
    const line = `event: state\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
      try {
        res.write(line)
      } catch {
        sseClients.delete(res)
      }
    }
    return payload
  }

  /* ----------------------------------------------- ComfyUI 交接与出图 */

  async function waitComfy(timeoutSec, opts = {}) {
    const t0 = Date.now()
    const deadline = t0 + (timeoutSec || 600) * 1000
    if (opts.settleFirst) {
      // 交接刚完成时端口上可能还留着上一次 ComfyUI 的连接，直接探会「瞬间就绪」。
      // 这里最多盯 15 秒等它先安静下来（200ms 一次）；等不到也照常往下走 ——
      // 只影响报出来的耗时数字，不影响正确性。
      const settleDeadline = Math.min(deadline, t0 + 15000)
      while (Date.now() < settleDeadline) {
        if (!(await portOpen(comfyPort()))) break
        await sleep(200)
      }
      await sleep(300)
    }
    while (Date.now() < deadline) {
      if (await portOpen(comfyPort())) {
        try {
          await httpJson(`${comfyBase()}/system_stats`, { timeout: 5000 })
          return Date.now() - t0
        } catch {
          /* 端口开了但服务还没活 */
        }
      }
      await sleep(1000)
    }
    throw new Error(`ComfyUI 在 ${timeoutSec}s 内没有就绪（端口 ${comfyPort()}）`)
  }

  async function status() {
    const llm = await llmHealth()
    const comfy = await comfyHealth()
    return {
      local_switch_on: local.on,
      local_since: local.since,
      comfy_port: comfyPort(),
      comfy_up: comfy.up,
      llm_port: llmPort(),
      llm_up: llm.up,
      llm_alias: llm.alias ?? null,
      llm_n_ctx: llm.n_ctx ?? null,
      workflow_exists: existsSync(workflowPath()),
      vram_switcher_daemon: existsSync(bridge.resolveDaemon()),
      vram_daemon_path: bridge.resolveDaemon(),
      keep_llm_alive: keepLLMAlive(),
      idle_release_seconds: Number(settings.idleReleaseSeconds) || 0,
      holding_gpu: holdingGpu(),
      idle_release_at: local.idleUntil ? new Date(local.idleUntil).toISOString() : null,
    }
  }

  async function acquire({ reason }, handle = {}) {
    const port = comfyPort()
    const t0 = Date.now()
    const phases = {}
    let acquired = true
    // 上一张图还在「延迟持有」期内：提前出图就撤销空转计时，租约继续沿用
    disarmIdleRelease()

    if (bridge.enabled) {
      try {
        const r = await bridge.call('acquire', { mode: 'image', reason, lease_seconds: settings.leaseSeconds }, 900000)
        phases.vram_switcher = { ok: true, already: !!r?.already_acquired, detail: r }
        // acquire 的 lease 已经拿到：无论 ComfyUI 是否就绪，出图阶段结束都必须归还，
        // 否则 LLM 会一直停在停用状态。注意不能放在 finally 里改 handle —— 那会在 acquire
        // 返回前就执行，外层拿到的是旧对象，标记会丢。
        handle.leaseHeld = true
        // 交接完成后必须等 ComfyUI 自己（重新）在端口上应答才能提交 prompt。
        // waitComfy 开头会先探一次：如果端口上还残留着上一次的 ComfyUI（旧的监听/连接），
        // 这一探会立刻返回 —— 于是报出来的"就绪耗时"只有 1.7 秒，和实际提交前
        // 真正等待的时间对不上。这里先等端口安静下来（settleFirst），再等它应答。
        const readyMs = await waitComfy(settings.comfyReadyTimeout || 600, { settleFirst: true })
        phases.comfy_ready_seconds = fmtSeconds(readyMs)
        phases.comfy_ready_ms = readyMs
        return { acquired, bridge_ok: true, phases }
      } catch (err) {
        logger?.warn?.(`[gpu-swap-image] vram-switcher 交接失败，尝试退化启动：${err?.message}`)
        phases.vram_switcher = { ok: false, error: String(err?.message || err) }
      }
    }

    const cmd = settings.comfyStartCommand
    if (!cmd) {
      acquired = false
      throw new Error(`vram-switcher 不可用，且没有配置 comfyStartCommand：${phases.vram_switcher?.error}`)
    }
    if (!(await portOpen(port))) {
      const child = spawn(cmd.command, cmd.args, {
        cwd: cmd.cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
      phases.local_start = true
    }
    const readyMs2 = await waitComfy(settings.comfyReadyTimeout || 600, { settleFirst: true })
    phases.comfy_ready_seconds = fmtSeconds(readyMs2)
    phases.comfy_ready_ms = readyMs2
    return { acquired, bridge_ok: false, phases }
  }

  /**
   * 延迟归还：出图成功后不马上停 ComfyUI、也不马上把 LLM 拉回来，
   * 让 ComfyUI 继续占着显存等下一张（多张图时省掉每次 ~9 秒的冷启动）。
   * 到点（或用户关开关、又或者下一张整个链路跑完）再真正 release。
   */
  function disarmIdleRelease() {
    if (local.idleTimer) {
      clearTimeout(local.idleTimer)
      local.idleTimer = null
    }
    local.idleUntil = null
  }

  function armIdleRelease(seconds, handle) {
    disarmIdleRelease()
    if (!(seconds > 0) || !handle?.leaseHeld) return null
    local.idleUntil = Date.now() + seconds * 1000
    local.idleTimer = setTimeout(async () => {
      local.idleTimer = null
      local.idleUntil = null
      try {
        const rel = await release({ reason: 'gpu-swap-image:idle' }, handle)
        logger?.info?.(`[gpu-swap-image] 空闲超时，已归还显存：${JSON.stringify(rel)}`)
      } catch (err) {
        logger?.warn?.(`[gpu-swap-image] 空闲归还失败：${err?.message || err}`)
      }
      await pushState(true).catch(() => {})
    }, Math.max(1, seconds) * 1000)
    if (typeof local.idleTimer.unref === 'function') local.idleTimer.unref()
    return local.idleUntil
  }

  /** 当前是否还「替用户占着显存」（ComfyUI 在线、LLM 被让出去）。 */
  function holdingGpu() {
    return !!(local.idleTimer || local.idleUntil || local.leaseHandle?.leaseHeld)
  }
  async function release({ reason }, handle) {
    const t0 = Date.now()
    const out = {}
    if (!handle?.acquired && !handle?.leaseHeld) {
      out.skipped = '没有真正拿到显存，跳过归还'
      return out
    }
    if (handle.bridge_ok || handle.leaseHeld) {
      try {
        out.vram_switcher = await bridge.call('release', { reason }, 900000)
      } catch (err) {
        out.vram_switcher_error = String(err?.message || err)
      }
    } else if (settings.comfyStopPidsByPort !== false) {
      try {
        out.local_stop = await killByPort(comfyPort())
      } catch (err) {
        out.local_stop_error = String(err?.message || err)
      }
    }
    out.seconds = fmtSeconds(Date.now() - t0)
    return out
  }

  /** 让 ComfyUI 自己释放模型（可用时比硬杀温和，杀掉进程也无妨）。 */
  async function invalidateComfy() {
    try {
      await httpJson(`${comfyBase()}/free`, {
        method: 'POST',
        body: { unload_models: true, free_memory: true },
        timeout: 10000,
      })
      return 'freed'
    } catch {
      return 'skipped'
    }
  }

  async function killByPort(port) {
    if (!(await portOpen(port))) return 'already down'
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-NetTCPConnection -State Listen -LocalPort ${port}).OwningProcess`],
      { encoding: 'utf8', windowsHide: true },
    )
    const pids = [...new Set(String(out).split(/\s+/).filter(Boolean))]
    for (const pid of pids) {
      try {
        execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { windowsHide: true })
      } catch {
        /* ignore */
      }
    }
    return `killed ${pids.join(',')}`
  }

  async function runOne(args) {
    /* ---- 总开关门禁：关着就什么都不做，链路不执行 ---- */
    if (!local.on) {
      return {
        ok: false,
        disabled: true,
        prompt: args.prompt,
        error:
          '本地开关未开启：点输入框旁的「开启本地」后再出图。' +
          '（关闭状态下不执行任何显存接力链路，也不会启动 LLM / ComfyUI。）',
      }
    }

    local.lastAction = { action: 'image', at: nowIso(), prompt: String(args.prompt || '').slice(0, 80) }
    const startedAt = Date.now()
    const result = {
      ok: false,
      prompt: args.prompt,
      negative: args.negative ?? '',
      width: Number(args.width ?? 832),
      height: Number(args.height ?? 1216),
      steps: Number(args.steps ?? 28),
      started_at: nowIso(),
      timeline: {},
    }

    let graph = null
    let handle = { acquired: false }
    try {
      /* ---- 阶段 0：准备并校验工作流（在借用显存之前，失败不产生副作用） ---- */
      graph = loadWorkflow(workflowPath())
      const promptInfo = setPrompt(graph, args.prompt, args.negative, args.promptNode || promptNodeDef())
      setPixels(graph, result.width, result.height)
      const seed =
        Number.isFinite(Number(args.seed)) && Number(args.seed) >= 0
          ? Number(args.seed)
          : Math.floor(Math.random() * 2 ** 48)
      setSampler(graph, result.steps, seed)
      result.seed = seed
      result.prompt_node = promptInfo.promptNode
      result.negative_node = promptInfo.negativeNode

      // 交接期间暂停看门狗，避免和「停 LLM」打架
      local.busy = true
      await pushState()

      /* ---- 阶段 1：借用显存（会停掉 LLM） ---- */
      const acquired = await acquire({ reason: `tool:gpu-swap-image:${(args.reason || 'image_task').slice(0, 60)}` }, handle)
      handle = {
        acquired: acquired.acquired,
        bridge_ok: acquired.bridge_ok === true,
        phases: acquired.phases,
        leaseHeld: handle.leaseHeld === true,
      }
      result.timeline.acquire_seconds = fmtSeconds(Date.now() - startedAt)
      result.timeline.acquire_detail = acquired.phases

      /* ---- 阶段 2：出图 ---- */
      const submitAt = Date.now()
      const submitted = await httpJson(`${comfyBase()}/prompt`, {
        method: 'POST',
        body: { prompt: graph, client_id: `dsh-gpu-swap-${Date.now()}` },
        timeout: 30000,
      })
      const promptId = submitted?.prompt_id
      if (!promptId) throw new Error(`提交工作流没有拿到 prompt_id：${JSON.stringify(submitted).slice(0, 300)}`)
      result.prompt_id = promptId
      result.queue_number = submitted.number ?? null
      result.timeline.submit_seconds = fmtSeconds(Date.now() - submitAt)

      const timeoutMs = Number(settings.imageTimeoutSeconds || 600) * 1000
      const gen0 = Date.now()
      let history = null
      let lastLog = 0
      while (Date.now() - gen0 < timeoutMs) {
        history = await httpJson(`${comfyBase()}/history/${promptId}`, { timeout: 20000 })
        const entry = history?.[promptId]
        if (entry) {
          const st = entry.status?.status_str || entry.status?.status
          if (st === 'error') {
            const errMsg = JSON.stringify(entry.status?.messages ?? []).slice(0, 800)
            throw new Error(`ComfyUI 执行失败：${errMsg}`)
          }
          if (entry.outputs && Object.keys(entry.outputs).length) break
        }
        if (Date.now() - lastLog > 30000) {
          lastLog = Date.now()
          log('info', `出图中… ${Math.round((Date.now() - gen0) / 1000)}s`)
        }
        await sleep(1500)
      }
      if (!history?.[promptId]?.outputs) throw new Error(`出图超时（${timeoutMs / 1000}s）`)
      result.timeline.generate_seconds = fmtSeconds(Date.now() - gen0)

      const images = []
      for (const [nodeId, out] of Object.entries(history[promptId].outputs)) {
        for (const img of out?.images || []) {
          if (img.type && img.type !== 'output') continue
          const file = resolve(settings.comfyOutputRoot || '', img.subfolder || '', img.filename)
          const qs = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' })
          images.push({
            node: nodeId,
            filename: img.filename,
            subfolder: img.subfolder || '',
            path: file,
            // 面板用：直接走 ComfyUI 的 /view，避免把 base64 塞进接口返回
            preview: `${comfyBase()}/view?${qs.toString()}`,
          })
        }
      }
      result.images = images
      try {
        mkdirSync(outDir(), { recursive: true })
        for (const img of images) {
          if (!existsSync(img.path)) continue
          const dest = resolve(outDir(), img.filename)
          copyFileSync(img.path, dest)
          img.saved_to = dest
        }
      } catch (err) {
        result.copy_error = String(err?.message || err)
      }
      result.ok = images.length > 0
      result.completed_at = nowIso()
    } catch (err) {
      result.ok = false
      result.error = String(err?.message || err)
    } finally {
      /* ---- 阶段 3：归还显存（或按 idleReleaseSeconds 延迟归还） ---- */
      const rel0 = Date.now()
      const idleSec = Number(settings.idleReleaseSeconds) || 0
      if (result.ok && idleSec > 0 && handle?.leaseHeld) {
        // 多张图连着出：先不交还，让 ComfyUI 继续占着显存等下一张。
        const until = armIdleRelease(idleSec, handle)
        result.release = {
          deferred: true,
          idle_seconds: idleSec,
          release_at: until ? new Date(until).toISOString() : null,
          note: `ComfyUI 继续占着显存 ${idleSec}s，期间本地 LLM 不可用；到点自动交还并恢复 LLM。`,
        }
        local.leaseHandle = handle
      } else {
        disarmIdleRelease()
        try {
          result.release = await release({ reason: 'gpu-swap-image:done' }, handle)
        } catch (err) {
          result.release = { error: String(err?.message || err) }
        }
        if (!result.release) result.release = { ok: false }
        local.leaseHandle = null
      }
      result.timeline.release_seconds = fmtSeconds(Date.now() - rel0)
      result.timeline.total_seconds = fmtSeconds(Date.now() - startedAt)
      local.busy = false
      local.lastAction = { action: 'image', at: nowIso(), ok: result.ok, prompt: String(args.prompt || '').slice(0, 80) }
      await pushState(true).catch(() => {})
    }
    return result
  }

  /* -------------------------------------------------------------- 工具 */

  const imageTool = {
    name: 'gpu_swap_image',
    description:
      '一张图一次调用：自动把显存从本地 LLM 借给 ComfyUI（停 LLM→起 ComfyUI），出图后立刻归还（停 ComfyUI→恢复 LLM）。' +
      '适合本地只有一块 8GB 显卡、LLM 与画图模型抢显存的场景。失败或超时也会归还显存。整个过程约 60–120 秒。' +
      '注意：必须先在界面点「开启本地」，关闭状态下本工具直接拒绝执行。' +
      '若设置了「空闲自动归还」（idleReleaseSeconds），出图后 ComfyUI 会继续占显存、LLM 暂时不可用；' +
      '要立刻把 LLM 请回来，调 gpu_swap_local（action: release）。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '正向提示词，用英文逗号分隔的标签句效果最好' },
        negative: { type: 'string', description: '负向提示词，可选' },
        width: { type: 'integer', description: '宽度，默认 832（SDXL 建议 832/1024）' },
        height: { type: 'integer', description: '高度，默认 1216（竖构图）' },
        steps: { type: 'integer', description: '采样步数，默认 28' },
        seed: { type: 'integer', description: '随机种子，指定可复现' },
        reason: { type: 'string', description: '一句话说明这次抢占显存是为了什么，会写进日志' },
      },
      required: ['prompt'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      if (!args?.prompt || !String(args.prompt).trim()) throw new Error('prompt 不能为空')
      return await runOne(args)
    },
  }

  const statusTool = {
    name: 'gpu_swap_status',
    description:
      '查看 GPU 接力门面的健康状态：本地开关是否开启、LLM/ComfyUI 是否在服务、工作流文件是否就绪、vram-switcher 是否可用。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute() {
      return await status()
    },
  }

  const localTool = {
    name: 'gpu_swap_local',
    description:
      '本地算力总开关（与界面上的「开启本地 / 关闭本地」按钮是同一个开关）。' +
      'on：拉起本地 LLM 并保持；off：停掉 LLM 与 ComfyUI，并且之后不再执行任何显存接力链路；status：只看状态；' +
      'release：出图后若还在「延迟持有」期内，立刻交还显存并恢复 LLM（出多张图时：全部出完再调它）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['on', 'off', 'status', 'release'],
          description:
            'on=开启本地，off=关闭本地，status=查看状态，' +
            'release=立刻把「延迟持有」的显存交还（把 LLM 请回来，不用等空闲计时）',
        },
        reason: { type: 'string', description: '可选：这次切换的原因，会显示在按钮提示里' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const action = String(args?.action || 'status')
      if (action === 'on') return await startLocal(args?.reason || 'tool:on')
      if (action === 'off') return await stopLocal(args?.reason || 'tool:off')
      if (action === 'release') return await releaseNow(args?.reason || 'tool:release')
      return await buildState()
    },
  }

  ctx.tools.register(imageTool)
  ctx.tools.register(statusTool)
  ctx.tools.register(localTool)

  /* -------------------------------------------- 配置写回（宿主 configEditor） */

  /*
   * 首选：用宿主的 configEditor 把改动写进 profile 的 cordis.patch.yml（与设置页手动改等价，
   * 重启后仍在）。拿不到 configEditor 时退化到 data/runtime.json，两条路都在 apply 时被合并。
   * configEditor 的 edit(entry, fn) 接收当前 config 对象并返回新对象；entry 来自 ctx.fiber.entry。
   */
  ctx.inject(['configEditor'], (cfg) => {
    const editor = cfg.configEditor
    if (!editor || typeof editor.edit !== 'function') return
    persistConfig = async (patch) => {
      const entry = ctx.fiber?.entry
      if (!entry) throw new Error('拿不到当前插件的 config entry')
      await editor.edit(entry, (current) => ({ ...(current || {}), ...patch }))
    }

    /*
     * 把本地模型写进「已有」的 llm-pi-ai 条目（而不是新插一条）。
     *
     * 两个前车之鉴（都实测踩过）：
     *   · insert 一条新的 llm-pi-ai → 它会把插件自带的 provider（amazon-bedrock 等）再声明一遍，
     *     宿主报 `configurable provider "amazon-bedrock" is already declared`，整条不激活；
     *   · 写一条覆盖补丁 `- id: llm-pi-ai` + config → applyPatches 对顶层键是浅赋值
     *     `target[key] = value`，config 整个被换掉，同层 opencode-go 等 provider 全丢。
     * configEditor.edit() 交给我们的是「当前完整合成配置」，只改 providers.<id>.models
     * 这一个键，其余 provider 原样保留 —— 这是唯一不丢东西的写法。
     */
    editProviderConfig = async ({ providerId, models }) => {
      const list = typeof editor.entries === 'function' ? editor.entries() : []
      const target = list.find((e) => e?.options?.id === 'llm-pi-ai' && e.fiber !== undefined)
      if (!target) throw new Error('profile 里找不到可编辑的 llm-pi-ai 条目')
      await editor.edit(target, (current) => {
        const base = current && typeof current === 'object' ? structuredClone(current) : {}
        const providers = base.providers && typeof base.providers === 'object' ? base.providers : {}
        const prev = providers[providerId] && typeof providers[providerId] === 'object' ? providers[providerId] : {}
        providers[providerId] = { ...prev, models: Array.isArray(models) ? models : [] }
        base.providers = providers
        return base
      })
    }
  })
  /* --------------------------------------------------------- Web API */

  ctx.inject(['webServer'], (webCtx) => {
    const readBody = async (req, maxBytes = 1 << 20) => {
      const chunks = []
      let total = 0
      for await (const chunk of req) {
        total += chunk.length
        if (total > maxBytes) throw new Error('body too large')
        chunks.push(chunk)
      }
      if (!chunks.length) return {}
      const text = Buffer.concat(chunks).toString('utf8')
      return text ? JSON.parse(text) : {}
    }

    const sendJson = (res, status, body) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    }

    const handler = async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = url.pathname.slice(API_BASE.length) || '/'
      try {
        // 自报家门：宿主实际传进来的配置（排查 config 是否被 patch 生效时用）
        if (route === '/__whoami' && req.method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            name,
            version: PKG_VERSION,
            pkgRoot: PKG_ROOT,
            settings,
            keys: Object.keys(settings),
          })
        }
        if (route === '/settings' && (req.method === 'GET' || req.method === 'HEAD')) {
          return sendJson(res, 200, {
            ok: true,
            persisted: typeof persistConfig === 'function' ? 'config' : 'runtime.json',
            overrides: readRuntimeOverrides(),
            defaults: DEFAULT_SETTINGS,
            settings: settingsSnapshot(),
            // 交接配置（profile.local.json）里解析出来的事实值，供设置页显示「当前实际生效」与一键导入
            fromProfile: profileFacts(settings.vramProfile),
          })
        }
        // 把交接配置里的参数一次性搬进插件配置（config 层），此后设置页就能看见、能改
        if (route === '/settings/import-profile' && req.method === 'POST') {
          const facts = profileFacts(settings.vramProfile)
          if (!facts.ok) return sendJson(res, 400, { ok: false, error: facts.error })
          const out = await patchSettings(facts.patch || {})
          return sendJson(res, 200, { ...out, imported: Object.keys(facts.patch || {}) })
        }
        if (route === '/settings' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}))
          const patch = body?.settings && typeof body.settings === 'object' ? body.settings : body
          const out = await patchSettings(patch || {})
          return sendJson(res, 200, out)
        }
        if (route === '/diag' && (req.method === 'GET' || req.method === 'HEAD')) {
          let entry = null
          try {
            const e = ctx.fiber?.entry
            entry = e ? { id: e.id ?? null, name: e.name ?? null } : null
          } catch (err) {
            entry = { error: String(err?.message || err) }
          }
          return sendJson(res, 200, {
            ok: true,
            version: PKG_VERSION,
            pkgRoot: PKG_ROOT,
            pid: process.pid,
            persist: typeof persistConfig === 'function' ? 'configEditor' : 'runtime.json',
            entry,
            switchOnLoad: settings.localSwitchOnLoad === true,
            // 热生效依赖宿主 asar 里的 @deepseek-ai/*；这两项用来判断「保存后能不能热加载」
            asar: (() => {
              try {
                return installAsarResolver()
              } catch (err) {
                return { ready: false, reason: String(err?.message || err) }
              }
            })(),
            platformPatch: platformPatchPath(),
            profilePatch: profilePatchPath(),
            loader: describeLoader(),
            // 热重载走哪条路：hmr 是首选（与插件管理/配置编辑器同一条），app-boot 是后备
            reload: (() => {
              const hmr = currentRoot ? safeGet(currentRoot, 'hmr') : null
              return {
                hmr: hmr
                  ? {
                      available: true,
                      reconcileProfile: typeof hmr.reconcileProfile === 'function',
                      runExclusive: typeof hmr.runExclusive === 'function',
                    }
                  : { available: false },
                configEditor: !!safeGet(currentRoot, 'configEditor'),
                lastHmrError: lastReloadHmrError || null,
                lastBootError: lastReloadBootError || null,
              }
            })(),
          })
        }
        if (route === '/state' && (req.method === 'GET' || req.method === 'HEAD')) {
          return sendJson(res, 200, { ok: true, state: await buildState() })
        }
        if (route === '/events' && req.method === 'GET') {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          })
          res.write(`event: state\ndata: ${JSON.stringify(await buildState())}\n\n`)
          sseClients.add(res)
          const ping = globalThis.setInterval(() => {
            try {
              res.write(': ping\n\n')
            } catch {
              /* ignore */
            }
          }, 25000)
          req.on('close', () => {
            clearInterval(ping)
            sseClients.delete(res)
          })
          return
        }
        if (['/on', '/off', '/toggle'].includes(route) && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}))
          const reason = body?.reason || `web:${route.slice(1)}`
          let out
          if (route === '/toggle') out = local.on ? await stopLocal(reason) : await startLocal(reason)
          else if (route === '/on') out = await startLocal(reason)
          else out = await stopLocal(reason)
          return sendJson(res, 200, out)
        }
        // 立刻把「延迟持有」的显存交还（不用等空闲计时到点）
        if (route === '/release' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}))
          const handle = local.leaseHandle
          disarmIdleRelease()
          local.leaseHandle = null
          if (!handle?.leaseHeld) return sendJson(res, 200, { ok: true, released: false, message: '当前没有占着显存' })
          const rel = await release({ reason: body?.reason || 'web:release' }, handle).catch((err) => ({ error: String(err?.message || err) }))
          await pushState(true).catch(() => {})
          return sendJson(res, 200, { ok: true, released: true, release: rel })
        }
        if (route === '/image' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}))
          const result = await runOne(body || {})
          return sendJson(res, 200, result)
        }
        // 独立面板：不经过 Agent / 工具，直接在浏览器里出图。侧边栏卡片和 bin/start-panel.bat 都指向这里。
        if (route === '/page' && (req.method === 'GET' || req.method === 'HEAD')) {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(panelHtml())
          return
        }
        // 「打开面板」：返回可直接点开后使用本插件的页面地址（默认指向 bin/relay.mjs 的 8099）
        if (route === '/open' && (req.method === 'GET' || req.method === 'POST')) {
          const relay = settings.panelRelay || 'http://127.0.0.1:8099'
          const pageUrl = `${String(relay).replace(/\/+$/, '')}/api/gpu-swap-image/page`
          return sendJson(res, 200, { ok: true, url: pageUrl, relay })
        }
        if (route === '/status' && (req.method === 'GET' || req.method === 'HEAD')) {
          return sendJson(res, 200, { ok: true, status: await status() })
        }
        // 本地模型：列出 llama-server 现在提供什么，和路由表逐条比对
        if (route === '/models' && (req.method === 'GET' || req.method === 'HEAD')) {
          return sendJson(res, 200, { ok: true, ...(await models().list()) })
        }
        // 保存：只增/改，不整表替换
        if (route === '/models' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}))
          const selection = Array.isArray(body?.selection) ? body.selection : []
          const out = await models().apply(selection)
          return sendJson(res, out.ok ? 200 : 400, out)
        }
        // 手动触发一次 profile 重载（改完补丁文件后想让宿主立刻重新读一遍时用）
        if (route === '/reload' && req.method === 'POST') {
          const out = await reloadRoutes()
          return sendJson(res, 200, { ok: out.reloaded !== false, ...out })
        }
        // 删除：只删 platform 层里我们自己插的那几条
        if (route === '/models/remove' && req.method === 'POST') {
          const body = await readBody(req).catch(() => ({}))
          const ids = Array.isArray(body?.ids) ? body.ids : []
          const out = await models().remove(ids)
          return sendJson(res, out.ok ? 200 : 400, out)
        }
        return sendJson(res, 404, { ok: false, error: `unknown route ${route}` })
      } catch (err) {
        log('warn', `Web API ${route} 失败：${err?.message || err}`)
        return sendJson(res, 500, { ok: false, error: String(err?.message || err) })
      }
    }

    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'prefix', path: API_BASE, handler }),
      'gpu-swap-image: web api',
    )
  })

  /* ------------------------------------------------------------ 生命周期 */

  ctx.effect(
    () => () => {
      stopWatchdog()
      for (const res of sseClients) {
        try {
          res.end()
        } catch {
          /* ignore */
        }
      }
      sseClients.clear()
    },
    'gpu-swap-image.local-switch',
  )

  if (settings.localSwitchOnLoad) {
    startLocal('plugin:load').catch((err) => {
      local.lastError = String(err?.message || err)
      log('warn', `自启动本地失败：${local.lastError}`)
    })
  }
}

/** 给测试用：列出包内文件（确认 files 声明与实际一致） */
export function __files() {
  return existsSync(PKG_ROOT) ? readdirSync(PKG_ROOT) : []
}

/**
 * 独立面板页面（自包含，不引用任何外部资源）。
 * 用途：插件装在 DSH 里、但会话里一时拿不到工具时，也能直接开浏览器出图。
 * 页面只调用同源的 /state /on /off /image，与侧边栏按钮完全同一套 Host 实现。
 */
function panelHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>gpu-swap-image 本地出图面板</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; background: #0f1115; color: #e6e8ee; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 20px; border-bottom: 1px solid #23262f; }
  h1 { font-size: 15px; margin: 0; font-weight: 600; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #6b7280; display: inline-block; margin-right: 6px; }
  .dot.on { background: #16a34a; box-shadow: 0 0 0 3px #16a34a33; }
  main { display: grid; grid-template-columns: 360px 1fr; gap: 18px; padding: 18px 20px; }
  label { display: block; font-size: 12px; color: #9aa3b2; margin: 10px 0 4px; }
  input, textarea { width: 100%; box-sizing: border-box; background: #171a21; color: #e6e8ee; border: 1px solid #2b2f3a; border-radius: 8px; padding: 8px 10px; font: inherit; }
  textarea { resize: vertical; }
  .row { display: flex; gap: 10px; }
  button { cursor: pointer; border-radius: 8px; padding: 9px 14px; font: inherit; border: 1px solid #2b2f3a; background: #1d222b; color: #e6e8ee; }
  button.primary { background: #4d6bfe; border-color: #4d6bfe; color: #fff; }
  button.on { background: #16a34a; border-color: #16a34a; color: #fff; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  .kv { font-size: 12px; color: #9aa3b2; }
  #log { white-space: pre-wrap; font-size: 12px; color: #9aa3b2; background: #12151b; border: 1px solid #23262f; border-radius: 8px; padding: 10px; max-height: 240px; overflow: auto; }
  #out { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
  #out img { width: 100%; border-radius: 8px; border: 1px solid #23262f; }
  .hint { font-size: 12px; color: #9aa3b2; margin: 8px 0 0; }
</style>
</head>
<body>
<header>
  <h1>gpu-swap-image · 本地出图</h1>
  <span class="kv"><span id="lamp" class="dot"></span><span id="lampText">读取中…</span></span>
  <span style="flex:1"></span>
  <button id="toggle">开启本地</button>
</header>
<main>
  <section>
    <label>正向提示词</label>
    <textarea id="prompt" rows="4">masterpiece, best quality, 1girl, silver hair, blue eyes, cafe, soft light</textarea>
    <label>负向提示词</label>
    <textarea id="negative" rows="2">lowres, bad anatomy, watermark, text</textarea>
    <div class="row">
      <div style="flex:1"><label>宽</label><input id="width" type="number" value="832"></div>
      <div style="flex:1"><label>高</label><input id="height" type="number" value="1216"></div>
      <div style="flex:1"><label>步数</label><input id="steps" type="number" value="20"></div>
    </div>
    <label>种子（空=随机）</label>
    <input id="seed" type="number" placeholder="随机">
    <div class="row" style="margin-top:14px">
      <button id="render" class="primary" style="flex:1">出图</button>
    </div>
    <p class="hint">出图会先暂停本地 LLM → 让 ComfyUI 用显卡 → 出完自动把 LLM 请回来（约 45 秒一张）。</p>
    <label>运行信息</label>
    <div id="log">就绪。</div>
  </section>
  <section>
    <label>结果</label>
    <div id="out"></div>
  </section>
</main>
<script>
const BASE = '/api/gpu-swap-image'
const $ = (id) => document.getElementById(id)
const log = (msg) => { const el = $('log'); el.textContent = new Date().toLocaleTimeString() + '  ' + msg + '\n' + el.textContent }
let state = { on: false, busy: false }

function paint(s) {
  state = s
  $('lamp').className = 'dot' + (s.on ? ' on' : '')
  const llm = s.llm || {}
  const parts = [s.on ? '本地已开启' : '本地已关闭']
  if (llm.up) parts.push('LLM 就绪' + (llm.n_ctx ? ' ctx ' + llm.n_ctx : ''))
  else if (s.on) parts.push('LLM 未就绪')
  if (s.comfyui && s.comfyui.up) parts.push('ComfyUI 在跑')
  if (s.busy) parts.push('忙')
  if (s.last_error) parts.push('错误: ' + s.last_error)
  $('lampText').textContent = parts.join(' · ')
  const btn = $('toggle')
  btn.textContent = s.busy ? '处理中…' : s.on ? '关闭本地' : '开启本地'
  btn.className = s.on ? 'on' : ''
  btn.disabled = !!s.busy
}

async function loadState() {
  try {
    const r = await fetch(BASE + '/state')
    const j = await r.json()
    if (j && j.state) paint(j.state)
  } catch (e) { $('lampText').textContent = '无法读取状态：' + e.message }
}

$('toggle').onclick = async () => {
  const btn = $('toggle')
  btn.disabled = true
  log(state.on ? '正在关闭本地…' : '正在开启本地（首次约 60–120 秒）…')
  try {
    const r = await fetch(BASE + (state.on ? '/off' : '/on'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    const j = await r.json()
    if (j && j.state) paint(j.state)
    log(j && j.ok ? '完成' : '失败：' + (j && j.error))
  } catch (e) { log('失败：' + e.message) }
  btn.disabled = false
  loadState()
}

$('render').onclick = async () => {
  const btn = $('render')
  btn.disabled = true
  const body = {
    prompt: $('prompt').value,
    negative: $('negative').value,
    width: Number($('width').value) || 832,
    height: Number($('height').value) || 1216,
    steps: Number($('steps').value) || 20,
  }
  const seed = $('seed').value.trim()
  if (seed !== '') body.seed = Number(seed)
  log('提交出图…（借用显存约 15 秒，生成约 15 秒，归还约 15 秒）')
  try {
    const r = await fetch(BASE + '/image', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json()
    if (j && j.ok) {
      log('出图成功，共 ' + (j.images || []).length + ' 张，用时 ' + ((j.timeline && j.timeline.total_seconds) || '?') + 's')
      $('out').innerHTML = (j.images || []).map((img, i) =>
        '<figure style="margin:0"><img src="' + (img.preview || '') + '" alt="result ' + i + '"><figcaption class="kv">' + img.filename + '</figcaption></figure>'
      ).join('') || '<div class="kv">返回里没有图片</div>'
    } else {
      log('失败：' + (j && (j.error || JSON.stringify(j))))
    }
  } catch (e) { log('失败：' + e.message) }
  btn.disabled = false
  loadState()
}

loadState()
setInterval(loadState, 5000)
</script>
</body>
</html>`
}

