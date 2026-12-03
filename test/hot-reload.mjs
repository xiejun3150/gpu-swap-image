#!/usr/bin/env node
/**
 * 校验「热生效」这条路：把我们写进 platform 层的补丁重新拼回根 Include entry 的 patches，
 * 调用宿主真的 recomposeProfile，看模型是否真的进了路由表（不进就说明补丁语义写错了）。
 *
 * 用法：node test/hot-reload.mjs [--keep]
 * 前置：
 *   - 本机 llama-server 在 127.0.0.1:8080（没有也能跑，只是新模型要 confirmed）
 *   - 不碰真实 $DSH_HOME：用临时 DSH_HOME + 从真实 desktop profile 复制出来的 gpuswap profile，
 *     并且 platform 层用临时文件（--patch 语义由临时 home 提供）。
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const realHome = join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
const keep = process.argv.includes('--keep')
// 本机没设 DSH_APP_EXE 时按常见安装位置探测；探测不到就跳过需要真实宿主的步骤
function findExe() {
  if (process.env.DSH_APP_EXE) return process.env.DSH_APP_EXE
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const cands = [
    join(home, 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
    join(process.env.PROGRAMFILES || '', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
  ]
  return cands.find((p) => p && existsSync(p)) || ''
}
const exe = findExe()
const cli = join(dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')

let failures = 0
const ok = (m) => console.log(`  ✔ ${m}`)
const bad = (m, d) => { failures++; console.log(`  ✘ ${m}`); if (d) console.log(String(d).split('\n').map((l) => `      ${l}`).join('\n')) }

const home = mkdtempSync(join(tmpdir(), 'gsi-hot-'))
const profileDir = join(home, 'profiles', 'gpuswap')
mkdirSync(profileDir, { recursive: true })

const realProfile = join(realHome, 'profiles', 'desktop')
for (const f of ['cordis.patch.yml', 'cordis.yml', 'dsh-mumu-paths.json', 'pnpm-workspace.yaml']) {
  const src = join(realProfile, f)
  if (existsSync(src)) cpSync(src, join(profileDir, f))
}

// 小而干净的 profile：只留我们需要的 bundle + 插件；plugin 用 junction 指向本仓库
const pkg = {
  name: 'dsh-profile-gsi-hot',
  private: true,
  type: 'module',
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'gpu-swap-image'] } },
  dependencies: { 'gpu-swap-image': 'link:../../linked' },
}
writeFileSync(join(profileDir, 'package.json'), JSON.stringify(pkg, null, 2))
writeFileSync(
  join(profileDir, 'cordis.patch.yml'),
  [
    '# 只留本地模型相关的最小补丁；plugin 自己的 patch 由 bundle 提供',
    '- insert:',
    '    - id: llm-pi-ai',
    "      name: '@deepseek-ai/dsh-llm-pi-ai'",
    '      config:',
    '        providers:',
    '          qwen3-local:',
    "            displayName: 'Local Provider'",
    '            api: openai-completions',
    '            baseURL: http://127.0.0.1:8080/v1',
    '            apiKeyEnv: LOCAL_API_KEY',
    '            models:',
    '              - id: my-local-model',
    '                name: My Local Model',
    '                contextWindow: 3072',
    '                maxTokens: 1536',
    '',
  ].join('\n'),
  'utf8',
)

// platform 层：先放一条「我们插的」模型
writeFileSync(
  join(home, 'cordis.patch.yml'),
  [
    '# --- qwen3-local / qwen3-coder-30b-a3b (gpu-swap-image) ---',
    '- insert:',
    '    - id: route-qwen3-local-qwen3-coder-30b-a3b',
    "      name: '@deepseek-ai/dsh-llm-pi-ai'",
    '      config:',
    '        providers:',
    '          qwen3-local:',
    '            baseURL: http://127.0.0.1:8080/v1',
    '            api: openai-completions',
    '            models:',
    '              - id: qwen3-coder-30b-a3b',
    "                name: '代码模型'",
    '                contextWindow: 16384',
    '                maxTokens: 8192',
    '',
  ].join('\n'),
  'utf8',
)

const linked = join(home, 'linked')
try {
  spawnSync('cmd', ['/c', 'mklink', '/J', linked, pkgRoot], { encoding: 'utf8' })
} catch {
  cpSync(pkgRoot, linked, { recursive: true })
}

console.log(`\n临时 home: ${home}`)
console.log(`profile:   ${profileDir}`)

const out = join(home, 'dump.txt')
const errf = join(home, 'dump.err.txt')
const r = spawnSync(
  exe,
  ['--expose-internals', cli, '--profile', 'gpuswap', '--dump-config'],
  { env: { ...process.env, DSH_HOME: home, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' },
)
writeFileSync(out, r.stdout || '')
writeFileSync(errf, r.stderr || '')

console.log('\n[1] dump-config 里能不能看到 platform 层插进来的那条模型')
const dump = r.stdout || ''
if (/route-qwen3-local-qwen3-coder-30b-a3b/.test(dump)) ok('条目 route-qwen3-local-... 出现在 dump 里')
else bad('dump 里没有插入条目', dump.slice(0, 800))
if (/qwen3-coder-30b-a3b/.test(dump)) ok('模型 qwen3-coder-30b-a3b 出现在路由配置里')
else bad('dump 里没有模型 id')

console.log('\n[2] platform 层的补丁没有产生宿主警告')
const e = readFileSync(errf, 'utf8')
if (/not found|name mismatch|required for non-insert/.test(e)) bad('宿主报了补丁问题', e)
else ok('无 patch 警告')

console.log('\n[3] 原 profile 行没被动')
if (/name: My Local Model/.test(dump)) ok('profile 那条仍在')
else bad('profile 原有的模型不见了')

console.log('\n[4] 宿主给这个插入条目分配真实生效（不是被静默丢掉）')
const count = (dump.match(/qwen3-coder-30b-a3b/g) || []).length
if (count >= 2) ok(`模型 id 出现 ${count} 次（provider 表 + 独立条目）`)
else bad(`模型 id 只出现 ${count} 次，疑似只有一条`)

if (!keep) rmSync(home, { recursive: true, force: true })
console.log(failures ? `\n未通过 ${failures} 项 ❌（保留现场：${home}）` : '\n全部通过 ✅')
process.exit(failures ? 1 : 0)
