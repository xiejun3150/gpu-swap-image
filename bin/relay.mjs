#!/usr/bin/env node
/**
 * gpu-swap-image 面板中转（relay）
 *
 * 为什么要它：DSH 的 Web 宿主给每个进程发一次性 token，token 只存在于宿主进程内存里，
 * 外部浏览器拿不到，所以 DSH 里的 /api/gpu-swap-image/* 无法直接访问。
 * 这个脚本把插件 lib/index.js 里的 apply() 跑在一个只装了 tools + webServer 的最小假宿主上，
 * 于是同样的接口（开关、出图、面板页）可以在固定的 8099 端口上用，完全不需要 DSH 在跑。
 *
 * 用法：
 *   node bin/relay.mjs                 # 起面板：http://127.0.0.1:8099/api/gpu-swap-image/page
 *   node bin/relay.mjs --port 8100
 *   node bin/relay.mjs --stop          # 停掉正在跑的中转
 *   node bin/relay.mjs --status
 *
 * 端口上的 /api/gpu-swap-image/* 与 DSH 里完全一致；其余路径一律 404。
 */
import { createServer } from 'node:http'
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = resolve(PKG_ROOT, 'data')
const PID_FILE = resolve(DATA_DIR, 'relay.pid')
const LOG_FILE = resolve(DATA_DIR, 'relay.log')

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const has = (name) => argv.includes(name)

/* ------------------------------------------------------------ 子命令 */

if (has('--stop')) {
  const pid = existsSync(PID_FILE) ? Number(readFileSync(PID_FILE, 'utf8').trim()) : 0
  if (!pid) {
    console.log('没有记录在案的中转进程')
    process.exit(0)
  }
  try {
    process.kill(pid, 'SIGTERM')
    unlinkSync(PID_FILE)
    console.log(`已停止中转进程 ${pid}`)
  } catch (err) {
    console.log(`停止失败（进程可能已退出）：${err.message}`)
  }
  process.exit(0)
}

if (has('--status')) {
  const pid = existsSync(PID_FILE) ? Number(readFileSync(PID_FILE, 'utf8').trim()) : 0
  if (!pid) {
    console.log('中转未运行')
    process.exit(0)
  }
  try {
    process.kill(pid, 0)
    console.log(`中转运行中（pid ${pid}）`)
  } catch {
    console.log('中转未运行（pid 文件残留）')
  }
  process.exit(0)
}

/* ------------------------------------------------------------ 配置 */

const port = Number(flag('--port', 8099))
mkdirSync(DATA_DIR, { recursive: true })

/*
 * 配置来源：data/relay-settings.json（只写想改的键）覆盖内置默认。
 * 默认值全部指向包内文件——插件装在哪，配置就在哪，不依赖工作区。
 */
const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8188',
  comfyPort: 8188,
  llmPort: 8080,
  workflowPath: resolve(PKG_ROOT, 'workflow.t2i.sdxl.json'),
  promptNode: '6',
  outputDir: resolve(DATA_DIR, 'output'),
  comfyOutputRoot: 'D:/local/comfyui/ComfyUI/output',
  vramProfile: resolve(DATA_DIR, 'profile.local.json'),
  dataDir: DATA_DIR,
  pythonPath: 'C:/Users/me/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe',
  daemonPath: resolve(PKG_ROOT, 'vendor/vram-switcher/dsh-plugin/daemon.py'),
  manageVRAM: true,
  leaseSeconds: 900,
  imageTimeoutSeconds: 600,
  comfyReadyTimeout: 600,
  localSwitchOnLoad: false,
  localSwitchKeepLLMAlive: true,
  localWatchdogSeconds: 30,
  keepLLMRunningOnOff: false,
  llmReadyTimeoutSeconds: 240,
}

let settings = { ...DEFAULTS }
const override = resolve(DATA_DIR, 'relay-settings.json')
if (existsSync(override)) {
  try {
    settings = { ...settings, ...JSON.parse(readFileSync(override, 'utf8')) }
  } catch (err) {
    console.warn(`[relay] relay-settings.json 解析失败，忽略：${err.message}`)
  }
}

/* ------------------------------------------------------------ 假宿主 */

const log = (level, msg) => console.log(`[relay] ${level} ${msg}`)
const logger = {
  debug: (m) => log('debug', m),
  info: (m) => log('info', m),
  warn: (m) => log('warn', m),
  error: (m) => log('error', m),
}

/*
 * 宿主里 ctx.logger 是个「按名字造 logger」的函数（插件写的是 ctx.logger?.('gpu-swap-image')），
 * 这里照原样模拟成函数，同时挂上 debug/info/warn/error 以便直接调用。
 */
const loggerFor = () => logger
loggerFor.debug = logger.debug
loggerFor.info = logger.info
loggerFor.warn = logger.warn
loggerFor.error = logger.error

const routes = []
const tools = []
const services = new Map([
  ['webServer', { register: (route) => (routes.push(route), () => {}) }],
  // 工具在面板里用不到，但 apply() 会调用 ctx.tools.register，必须存在
  ['tools', { register: (tool) => (tools.push(tool), () => {}) }],
])

const ctx = {
  tools: services.get('tools'),
  logger: loggerFor,
  effect: (fn) => {
    const dispose = typeof fn === 'function' ? fn() : undefined
    return typeof dispose === 'function' ? dispose : () => {}
  },
  inject: (names, fn) => {
    const deps = Array.isArray(names) ? names : [names]
    if (!deps.every((n) => services.has(n))) return
    // 宿主里注入的服务挂在 ctx 自己身上（插件写的是 webCtx.webServer.register）
    const child = Object.create(ctx)
    for (const n of deps) child[n] = services.get(n)
    fn(child, { logger: loggerFor })
  },
}

// Windows 下动态 import 必须给 file:// URL，绝对路径会被当成 'c:' 协议而报错
const { apply } = await import(pathToFileURL(resolve(PKG_ROOT, 'lib/index.js')).href)
apply(ctx, settings)

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const route = routes.find((r) => (r.kind === 'prefix' ? url.pathname.startsWith(r.path) : url.pathname === r.path))
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: `not found: ${url.pathname}` }))
    return
  }
  try {
    await route.handler(req, res)
  } catch (err) {
    logger.error(`处理 ${url.pathname} 出错：${err?.message || err}`)
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }))
  }
})

server.listen(port, '127.0.0.1', () => {
  writeFileSync(PID_FILE, String(process.pid), 'utf8')
  const base = `http://127.0.0.1:${port}/api/gpu-swap-image`
  log('info', `面板已启动：${base}/page`)
  log('info', `开关：${base}/on  状态：${base}/state  出图：${base}/image`)
  log('info', `日志：${LOG_FILE}   停止：node bin/relay.mjs --stop`)
})

const shutdown = () => {
  try {
    unlinkSync(PID_FILE)
  } catch {
    /* ignore */
  }
  server.close(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
