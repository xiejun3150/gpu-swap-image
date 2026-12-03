# gpu-swap-image

> 一块 8 GB 显卡，让本地大模型和 ComfyUI **轮流**用，外加一个「开启本地 / 关闭本地」总开关，以及一个**不装 DSH 也能用的本地出图面板**。

一台只有一张 8 GB 显卡的机器，同时跑本地大模型（llama.cpp）和 ComfyUI 出图，通常只有两个结局：LLM 挤爆显存导致出图失败，或者出图把 LLM 顶掉导致对话断掉。

这个插件把两者做成**接力**：要出图时把 LLM 停掉、让 ComfyUI 独占显存、画完立刻把 LLM 请回来；同时用一个按钮把「要不要用本地算力」这件事变成显式开关——关着的时候，接力链路一步都不执行。

**v0.5.0 起配置全部搬进 DSH 插件页**：在「插件」里点开 gpu-swap-image 的「配置」，五组共 29 项（本地 LLM 启动参数、ComfyUI 启动参数、出图、显存接力、开关行为）都能在页面上改，保存后写进插件自己的 config，下次「开启本地」/出图就生效，不用再改 `cordis.patch.yml`、也不用重启 DSH。点「恢复默认」可以退回 patch 里的值。

**「开启本地 / 关闭本地」按钮属于本插件**，注册在输入框左侧槽位。它随插件的 client bundle 一起加载（`package.json` 里的 `dsh.client` 声明），而该声明只在 DSH 启动时读取——所以**首次装好需要重启一次 DSH**；之后只要插件是启用状态，按钮就该出现在输入框左边。

**v0.4.0 起插件完全自包含**：运行时需要的显存交接守护脚本、Python 依赖、工作流、启动配置、日志、出图产物全部在包内，不往包外写任何东西。

---

## 一、装上会得到什么

### 1. 输入框旁的「开启本地 / 关闭本地」按钮

| 状态 | 外观 | 点击后 |
| --- | --- | --- |
| 关闭 | 灰色描边胶囊，文本「开启本地」 | 拉起本地 LLM，等它真正能推理才算完成；按钮变绿、文本变「关闭本地」 |
| 开启 | 绿色实底 + 呼吸点，文本「关闭本地」 | 停掉 LLM 与 ComfyUI，绿色消失、文本变回「开启本地」 |
| 切换中 | 虚线边框，禁用，显示「开启中… / 关闭中…」 | 不响应 |

- 状态实时同步：Host 每发生一次变化就通过 SSE 推一帧，多个页面/多个浏览器标签看到的永远一致。
- **关闭 = 链路不执行**：`gpu_swap_image` 工具在开关关闭时直接拒绝，不会悄悄启动 LLM 或 ComfyUI。
- **开启 = 保活**：LLM 崩溃或被人挤掉时，看门狗（默认 30s）会自动重拉，直到你点「关闭本地」。
- 出图交接期间看门狗会主动让路，不会和「停 LLM」打架。

### 2. 三个工具

| 工具 | 作用 |
| --- | --- |
| `gpu_swap_image` | 一张图一次调用：借用显存 → 出图 → 归还显存。失败或超时也一定归还。 |
| `gpu_swap_status` | 看开关状态、LLM/ComfyUI 是否在服务、工作流与依赖是否就绪。 |
| `gpu_swap_local` | 与按钮同一个开关的 agent 入口：`action: on \| off \| status`。 |

```jsonc
// gpu_swap_image 一次调用的返回（节选）
{
  "ok": true,
  "prompt_id": "6f0c…",
  "seed": 812345678,
  "images": [{
    "filename": "selfie_00019_.png",
    "path": "…/gpu-swap-image/data/output/selfie_00019_.png",
    "preview": "http://127.0.0.1:8188/view?filename=selfie_00019_.png&type=output"
  }],
  "timeline": {
    "acquire_seconds": 14.3,   // 停 LLM + 起 ComfyUI + 等到就绪
    "generate_seconds": 15.1,  // 采样
    "release_seconds": 16.5,   // 停 ComfyUI + 恢复 LLM
    "total_seconds": 45.9
  },
  "release": { "vram_switcher": { "llm_after": { "running": true } } }
}
```

### 3. 独立出图面板（不需要 DSH 在跑）

双击 `bin\start-panel.bat`：起一个中转进程（默认 `127.0.0.1:8099`）并打开浏览器面板
`http://127.0.0.1:8099/api/gpu-swap-image/page`。

面板能做：开/关本地、填提示词、选尺寸/步数/种子、出图并把结果显示在网格里、看日志。
错误提示是中文可读的（「本地开关未开启」「LLM 在 240s 内没有就绪」「ComfyUI 起不来」等）。

停止面板：`bin\stop-panel.bat`（先停中转，再清 8080 / 8188 上的 llama-server 与 ComfyUI）。

---

## 二、安装

```bash
# 在 DSH 的 profile 目录里（例如 %USERPROFILE%\.dsh\profiles\desktop）
dsh plugin add github:xiejun3150/gpu-swap-image
```

安装后包内自带：

| 路径 | 内容 |
| --- | --- |
| `lib/` | 插件本体（`index.js` / `client.js` / `index.d.ts`） |
| `bin/` | `relay.mjs` 独立面板中转、`start-panel.bat` / `stop-panel.bat` |
| `vendor/vram-switcher/` | 显存交接守护脚本（`dsh-plugin/daemon.py` + `vram_switcher/`） |
| `vendor/python/psutil/` | 守护脚本要的 `psutil`（启动时通过 `PYTHONPATH` 注入） |
| `data/profile.local.json` | LLM 启动配置（参数、日志路径、就绪探测） |
| `data/output/` | 出图落盘位置 |
| `workflow.t2i.sdxl.json` | 默认 API 格式工作流 |

**只改 `data/profile.local.json` 就能换模型/参数**，不用碰 DSH 安装目录，也不用 `D:\` 下的任何外部脚本。

`cordis.patch.yml` 里可以覆盖的键（没写的用插件内置默认值，默认值已经指向包内路径）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:8188` | ComfyUI 地址 |
| `comfyPort` / `llmPort` | `8188` / `8080` | 端口探测用 |
| `workflowPath` | 包内 `workflow.t2i.sdxl.json` | **API 格式**工作流，可写相对包根路径 |
| `promptNode` | `'6'` | 正向提示词写进哪个 `CLIPTextEncode` |
| `outputDir` | 包内 `data/output` | 结果的额外副本（ComfyUI 自己那份保留） |
| `comfyOutputRoot` | 空 | 填了才会回报 ComfyUI 侧的绝对路径 |
| `manageVRAM` | `true` | 显存交接交给 vram-switcher |
| `vramProfile` | 包内 `data/profile.local.json` | LLM 启动配置 |
| `dataDir` | 包内 `data` | 日志、锁文件落点 |
| `pythonPath` | 空 | 留空则依次尝试 `DSH_VRAM_PYTHON`、DSH 自带 Python |
| `daemonPath` | `vendor/vram-switcher/dsh-plugin/daemon.py` | 相对路径按包根解析 |
| `leaseSeconds` | `900` | 抢占租约，超时由守护进程自动回收 |
| `imageTimeoutSeconds` | `600` | 出图超时 |
| `comfyReadyTimeout` | `600` | 等 ComfyUI 就绪的超时 |
| `llmReadyTimeoutSeconds` | `240` | 等 LLM `/props` 可用的超时 |
| `localSwitchKeepLLMAlive` | `true` | 开启本地后保活 LLM |
| `localWatchdogSeconds` | `30` | 保活轮询间隔 |
| `localSwitchOnLoad` | `false` | 插件加载时就自动开启（一般不用） |
| `keepLLMRunningOnOff` | `false` | 关闭本地时保留 LLM |
| `panelRelay` | `http://127.0.0.1:8099` | 「打开面板」按钮指向的中转地址 |

---

## 三、HTTP 接口（按钮和面板用的就是这些，也可以自己 curl）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/gpu-swap-image/state` | 当前状态（开关、LLM、ComfyUI、端口） |
| `GET` | `/api/gpu-swap-image/events` | SSE，`event: state` 推送状态变化 |
| `POST` | `/api/gpu-swap-image/on` | 开启本地（拉起并保活 LLM） |
| `POST` | `/api/gpu-swap-image/off` | 关闭本地（停 LLM + ComfyUI） |
| `POST` | `/api/gpu-swap-image/toggle` | 按当前状态切换 |
| `POST` | `/api/gpu-swap-image/image` | 走一次接力链路出图（开关关闭时返回 `disabled: true`） |
| `GET` | `/api/gpu-swap-image/page` | 独立面板页面（中转进程上的完整 UI；宿主上给的是精简版） |
| `GET` | `/api/gpu-swap-image/status` | 面板用的状态摘要 |
| `GET` | `/api/gpu-swap-image/open` | `{ ok, url, relay }`：面板应该打开哪个地址 |
| `GET` | `/api/gpu-swap-image/__whoami` | 插件自报：包版本、包根路径、宿主实际传入的全部配置键 |

`__whoami` 是排查「我改了 patch 但好像没生效」最快的办法：`dsh --dump-config` 只显示 bundle
默认层、看不到 profile patch 里塞进去的自定义键，而 `__whoami` 的 `keys` 是运行时真实收到的。

---

## 四、它怎么工作

```
点击「开启本地」
   └─ 探测 /props → 不在服务则 vram-switcher start → 轮询到 /props 可用 → 按钮变绿 → 启动看门狗

gpu_swap_image（开关关闭时直接拒绝，一步都不走）
   ├─ 0. 载入并改写工作流（提示词/尺寸/种子），这一步失败不产生任何副作用
   ├─ 1. acquire：实时停 LLM → 起 ComfyUI → 等到 /system_stats 可用   ← 借用
   ├─ 2. /prompt 提交 → 轮询 /history 直到拿到输出图                   ← 出图
   └─ 3. finally: release：停 ComfyUI → 恢复 LLM                      ← 归还（必执行）

点击「关闭本地」
   └─ 先摘开关（防止看门狗复活 LLM）→ 停看门狗 → 停守护进程 → 停 LLM → 停 ComfyUI → 复核端口已空
```

设计上刻意做的几件事：

- **归还放在 `finally`**：出图报错、ComfyUI 崩溃、超时、用户中途打断，LLM 都会被请回来。
- **先校验再借显存**：工作流格式不对（比如 UI 格式）会在动显存之前就失败。
- **关闭时先摘开关**：避免「关闭过程中看门狗又把 LLM 拉起来」的竞态。
- **`/props` 而不是端口探测**：llama-server 是**先 listen 再加载模型**，端口通了不代表能用，必须命中接口。
- **关闭时连守护进程一起送走**：vram-switcher 守护进程把「LLM 在跑」当成要维持的目标状态，直接杀
  llama-server 会被它立刻拉起来；所以关闭的顺序是「先 `shutdown` 守护进程 → 按端口杀 → 按命令行
  `--port` 兜底扫一遍」。兜底用 PowerShell 的 CIM 查询（Windows 11 已移除 `wmic`）。
- **开启本地自己拉进程，不依赖守护进程的启动语义**：生产 profile（`services.llm.start.profiles.<引擎>.args`，
  可执行文件写在 `args[0]`）与简化形态（`llm.exe`/`llm.args`）两种都认，日志落 `dataDir/llm.log`。

---

## 五、排错

| 现象 | 原因 / 处理 |
| --- | --- |
| 按钮一直是灰的、点不动 | 插件没加载。用 `dsh --profile <名字> --dump-config` 看有没有 `gpu-swap-image` 条目 |
| 点「开启本地」报「找不到 vram-switcher 守护脚本」 | `daemonPath` 不对；默认值指向包内 `vendor/…`，改过就检查一下 |
| 点「开启本地」报「LLM 在 240s 内没有就绪」 | 看 `data/llm.log`；常见是模型路径写错或显存被占 |
| 出图返回 `disabled: true` | 这是设计行为：先点「开启本地」 |
| 出图报「检测到 UI 格式工作流」 | 用 ComfyUI 的 **Save (API Format)** 重新导出 |
| 关闭后 8080 仍在响应 | 有别的进程占着 8080；返回里的 `llm` 字段会报告 `killed` / `swept` 结果 |
| 双击 `start-panel.bat` 没反应 | 先确认 `node` 在 PATH 里；再看 `data/relay.out.log` |
| 面板打不开但中转在跑 | 端口被占：`node bin/relay.mjs --port 8100` 换端口 |
| 出图卡住不返回、日志里 daemon 已 `lease acquired` | 0.3.1 起改为 `queueMicrotask` 延后一拍，不再在 stream 回调栈里同步 resolve |
| 出图失败后 LLM 一直不在 | 0.3.1 起用 `handle.leaseHeld` 兜底归还原 lease，不再泄漏 |
| `gpu-swap-image is incompatible with dsh x.y.z` | 包的 `engines.dsh` 要求比本机 DSH 版本高，加载器会整包跳过；把 `engines.dsh` 降到本机版本 |
| `entry "image-gen" not found` 之类的 patch 报错 | 与本插件无关，但**它会让 patch 后面的条目全部被丢弃**，先修 profile 的 `cordis.patch.yml` |

---

## 六、许可

MIT
