#!/usr/bin/env node
/**
 * 验证 gpu-swap-image 能被 DSH 正常加载（不需要启动 GUI、不碰真实 profile）。
 *
 * 做法：
 *   1. 在临时目录里准备一个「假的 profile」，把本包 link 进去；
 *   2. 用 DSH 官方 CLI 跑 --dump-config，看插件条目与配置是否完整；
 *   3. 用假的 tools / webServer 跑一遍 apply()，验证三个工具与 Web 路由都注册上了，
 *      并且「本地开关关闭时」出图链路会被直接拒绝（不产生任何副作用）。
 *
 * 用法：node test/verify.mjs [--dsh-exe <路径>] [--keep]
 * Windows 默认 exe：$env:DSH_APP_EXE，否则按 D:\Apps 等常见安装位置自动探测
 * 非 Windows：--dsh-exe 指向 dsh 可执行文件；找不到就只跑进程内检查（step 3）。
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')

const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const keep = argv.includes('--keep')
// DSH 装在哪因机器而异：优先 --dsh-exe / DSH_APP_EXE，其次常见安装位置，找不到就跳过外部步骤
const dshExe = opt('dsh-exe', process.platform === 'win32'
  ? (process.env.DSH_APP_EXE
    || ['D:\\Apps\\DeepSeek Harness.exe',
        join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
        join(process.env.PROGRAMFILES || '', 'DeepSeek Harness', 'DeepSeek Harness.exe')]
      .find((p) => p && existsSync(p))
    || '')
  : '')
// Electron 的 asar 虚拟路径：exe + app.asar 内部路径（Test-Path 对 asar 内部条目返回 false，这里只看 exe）
const dshCli = opt('dsh-cli', process.platform === 'win32'
  ? (process.env.DSH_BIN_JS
    || (dshExe
      ? join(dirname(dshExe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
      : ''))
  : '')
// --dump-config 只读 profile 目录下的 package.json，不依赖 pnpm 安装
const dshHome = opt('dsh-home', '')

let failures = 0
const ok = (msg) => console.log(`  ✔ ${msg}`)
const bad = (msg, detail) => {
  failures += 1
  console.log(`  ✘ ${msg}`)
  if (detail) console.log(String(detail).split('\n').map((l) => `      ${l}`).join('\n'))
}

/* ------------------------------------------------ step 1+2：真实加载 */

async function checkDshLoad() {
  console.log('\n[1] 在临时 profile 里用 DSH 自己的加载器解析本插件')
  if (!dshExe || !existsSync(dshExe) || !dshCli) {
    console.log(`  ↷ 跳过：找不到 DSH 可执行文件 / CLI 入口（--dsh-exe / --dsh-cli）`)
    return
  }
  const home = dshHome ? resolve(dshHome) : mkdtempSync(join(tmpdir(), 'gsi-home-'))
  const profileDir = join(home, 'profiles', 'gsi')
  rmSync(profileDir, { recursive: true, force: true })
  mkdirSync(profileDir, { recursive: true })
  const cleanup = () => { if (!keep && !dshHome) rmSync(home, { recursive: true, force: true }) }

  // 临时 profile 必须带上宿主的基础包，否则 --profile 会因为「profile 不存在」而失败：
  // 复制真实 desktop profile 的 package.json / cordis.yml / cordis.patch.yml，再把依赖换成本包。
  const realProfile = opt('from-profile', join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'desktop'))
  let manifest = { name: 'dsh-profile-gsi-check', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }
  if (existsSync(join(realProfile, 'package.json'))) {
    manifest = JSON.parse(readFileSync(join(realProfile, 'package.json'), 'utf8'))
    manifest.name = 'dsh-profile-gsi-check'
    for (const f of ['cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'dsh-mumu-paths.json']) {
      if (existsSync(join(realProfile, f))) cpSync(join(realProfile, f), join(profileDir, f))
    }
  }
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
  manifest.dependencies = { ...(manifest.dependencies || {}), [pkg.name]: `link:../../` }
  manifest.dsh = { profile: { bundles: [...new Set([...(manifest.dsh?.profile?.bundles || []), pkg.name])] } }
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify(manifest, null, 2))

  // 让 file:/link: 依赖能解析到真实包：优先用真实 profile 里的包做 junction
  const nm = join(profileDir, 'node_modules')
  mkdirSync(nm, { recursive: true })
  const targets = { [pkg.name]: pkgRoot }
  for (const [dep, spec] of Object.entries(manifest.dependencies)) {
    if (typeof spec !== 'string' || !spec.startsWith('file:')) continue
    const real = join(realProfile, 'node_modules', dep)
    if (dep !== pkg.name && existsSync(real)) targets[dep] = real
  }
  for (const [dep, target] of Object.entries(targets)) {
    const link = join(nm, dep)
    if (process.platform === 'win32') {
      const r = spawnSync('cmd', ['/c', 'mklink', '/J', link, target], { encoding: 'utf8' })
      if (r.status !== 0 && !/already exists/i.test(`${r.stdout}${r.stderr}`)) bad(`创建 junction 失败：${dep}`, r.stdout + r.stderr)
    } else {
      spawnSync('ln', ['-s', target, link])
    }
  }
  if (existsSync(join(realProfile, 'node_modules', '.modules.yaml'))) {
    cpSync(join(realProfile, 'node_modules', '.modules.yaml'), join(nm, '.modules.yaml'))
  }

  const out = spawnSync(dshExe, [dshCli, '--profile', 'gsi', '--dump-config'], {
    cwd: profileDir,
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home, ELECTRON_RUN_AS_NODE: '1' },
    timeout: 180000,
  })
  const text = `${out.stdout || ''}`
  const err = `${out.stderr || ''}`
  if (out.status !== 0) {
    bad(`--dump-config 失败（exit ${out.status}）`, err)
    cleanup()
    return
  }
  ok('--dump-config 成功')
  // 临时 profile 里只 link 了 file: 依赖，其余 npm 包没装（本机也没有 pnpm），
  // 所以只看「本插件是否被跳过」，别的 bundle 缺失属于预期噪声。
  const skipLine = err.split(/\r?\n/).find((l) => /skipping profile bundle/.test(l) && l.includes(pkg.name))
  if (skipLine) bad('插件被加载器跳过', skipLine)
  else ok('本插件没有被跳过（engines.dsh 与宿主兼容）')
  // 本包的 patch 引用了一个本包不提供、临时 profile 又没装的外部 bundle 的现象，单独提示
  if (/patch: entry "(?!<)/.test(err)) {
    console.log('  ↷ 其它 bundle 缺失（与本次检查无关）：' + err.split(/\r?\n/).filter((l) => /patch: entry/.test(l)).join(' | '))
  }
  if (!text.includes(`- id: ${pkg.name}`)) bad('config 里没有本插件条目')
  else {
    ok('config 里出现本插件条目')
    for (const k of ['localSwitchKeepLLMAlive', 'localWatchdogSeconds', 'keepLLMRunningOnOff']) {
      if (text.includes(k)) ok(`配置项 ${k} 生效`)
      else bad(`配置项 ${k} 缺失`)
    }
  }
  cleanup()
  if (keep || dshHome) console.log(`  ↷ 保留临时目录：${home}`)
}

/* ------------------------------------- step 3：进程内检查（不需要宿主） */

function fakeCtx() {
  const tools = []
  const routes = []
  const effects = []
  const waiting = []
  const services = {
    webServer: { register: (r) => (routes.push(r), () => {}) },
  }
  // 默认未就绪：模拟宿主的「服务晚于插件就绪」，由测试显式 deliver()
  let ready = false
  const ctx = {
    tools: { register: (t) => tools.push(t) },
    effect: (fn) => effects.push(fn),
    // 与 cordis 一致：已就绪则立即调用，否则挂起等 deliver()
    inject: (deps, fn) => {
      const list = Array.isArray(deps) ? deps : [deps]
      const run = () => fn({
        ...Object.fromEntries(list.map((d) => [d, services[d]])),
        effect: (f) => effects.push(f),
        logger: () => ({ info() {}, warn() {}, debug() {} }),
      })
      if (ready && list.every((d) => services[d])) run()
      else waiting.push({ list, run })
    },
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    deliver(service) {
      ready = true
      for (const w of [...waiting]) {
        if (service && !w.list.includes(service)) continue
        if (!w.list.every((d) => services[d])) continue
        waiting.splice(waiting.indexOf(w), 1)
        w.run()
      }
    },
  }
  return { ctx, tools, routes, effects, services }
}

async function checkInProcess() {
  console.log('\n[2] 进程内：工具与 Web 路由注册')
  const mod = await import(pathToFileURL(join(pkgRoot, 'lib', 'index.js')).href)
  const { ctx, tools, routes, effects } = fakeCtx()
  mod.apply(ctx, {
    vramProfile: 'NUL',
    dataDir: tmpdir(),
    baseUrl: 'http://127.0.0.1:1',
    imageTimeoutSeconds: 5,
  })
  ctx.deliver('webServer', 'webServer')
  // 宿主里 effect 是立即执行的；这里只在测试里补跑一次，验证路由确实被注册
  for (const fn of effects.splice(0)) fn()

  const names = tools.map((t) => t.name).sort()
  const want = ['gpu_swap_image', 'gpu_swap_local', 'gpu_swap_status']
  if (JSON.stringify(names) === JSON.stringify(want)) ok(`注册了 ${names.join(', ')}`)
  else bad(`工具不匹配：${names.join(',')}`)

  const shapeOk = tools.every(
    (t) => typeof t.description === 'string' && t.parameters && t.output && typeof t.execute === 'function',
  )
  shapeOk ? ok('每个工具都有 description / parameters / output / execute') : bad('工具形状不完整')

  if (routes.length === 1 && routes[0].path === '/api/gpu-swap-image' && routes[0].kind === 'prefix') {
    ok('Web 路由 /api/gpu-swap-image 已注入（prefix）')
  } else {
    bad('Web 路由异常：' + JSON.stringify(routes))
  }

  console.log('\n[3] 开关关闭时：链路必须不执行')
  const image = tools.find((t) => t.name === 'gpu_swap_image')
  const t0 = Date.now()
  const res = await image.execute({ prompt: 'a cat' })
  const spent = Date.now() - t0
  if (res?.ok === false && res?.disabled === true) ok('返回 disabled=true 并给出提示')
  else bad(`没有拒绝：${JSON.stringify(res).slice(0, 300)}`)
  if (spent < 3000) ok(`立即返回（${spent}ms），没有启动任何进程`)
  else bad(`耗时 ${spent}ms，疑似产生了副作用`)
  if (String(res?.error || '').includes('开启本地')) ok('提示里明确要求先开启本地')
  else bad('提示文案缺少指引')

  console.log('\n[3b] 开启失败时不能停留在“已开启”状态')
  const { ctx: c3, tools: t3 } = fakeCtx()
  mod.apply(c3, { vramProfile: 'NUL', dataDir: tmpdir(), baseUrl: 'http://127.0.0.1:1', llmPort: 1 })
  const local = t3.find((t) => t.name === 'gpu_swap_local')
  const on = await local.execute({ action: 'on' }).catch((err) => ({ ok: false, error: String(err?.message || err) }))
  if (on?.ok === false || on?.error || on?.ok === undefined) {
    const st3 = await local.execute({ action: 'status' })
    st3.on === false ? ok('开启失败后 on 仍为 false') : bad(`开启失败却显示已开启：${JSON.stringify(st3).slice(0, 200)}`)
  } else {
    ok('环境里已有可用 LLM，开启成功（本机实测路径）')
  }
  const st4 = await local.execute({ action: 'status' })
  if (typeof st4.keep_llm_alive === 'boolean') ok('状态里带 keep_llm_alive')
  else bad('状态缺 keep_llm_alive')

  console.log('\n[4] 状态接口形状')
  const st = await tools.find((t) => t.name === 'gpu_swap_status').execute()
  const need = ['local_switch_on', 'comfy_up', 'llm_up', 'workflow_exists', 'vram_switcher_daemon']
  const missing = need.filter((k) => !(k in st))
  missing.length === 0 ? ok(`包含 ${need.join(', ')}`) : bad(`缺字段：${missing.join(', ')}`)
  st.local_switch_on === false ? ok('开关初始为关闭') : bad('开关初始状态不对')
  st.workflow_exists === true ? ok('包内工作流可读') : bad('包内工作流缺失（workflow.t2i.sdxl.json）')
}

/* ------------------------------------------------------------------ main */

try {
  await checkDshLoad()
  await checkInProcess()
} catch (err) {
  bad('脚本异常', err?.stack || String(err))
}
console.log(failures === 0 ? '\n全部通过 ✅' : `\n${failures} 项失败 ❌`)
process.exit(failures === 0 ? 0 : 1)
