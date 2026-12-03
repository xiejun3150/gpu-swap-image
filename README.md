# gpu-swap-image

> 一块 8 GB 显卡，让本地大模型和 ComfyUI **轮流**用，外加一个「开启本地 / 关闭本地」总开关，以及一个**不装 DSH 也能用的本地出图面板**。

一台只有一张 8 GB 显卡的机器，同时跑本地大模型（llama.cpp）和 ComfyUI 出图，通常只有两个结局：LLM 挤爆显存导致出图失败，或者出图把 LLM 顶掉导致对话断掉。

这个插件把两者做成**接力**：要出图时把 LLM 停掉、让 ComfyUI 独占显存、画完立刻把 LLM 请回来；同时用一个按钮把「要不要用本地算力」这件事变成显式开关——关着的时候，接力链路一步都不执行。

**配置只在设置窗口里**：打开设置 → 左侧「本地算力」页签，五组共 29 项（本地 LLM 启动参数、ComfyUI 启动参数、出图、显存接力、开关行为）都能在页面上改，保存即生效，下次「开启本地」/出图就按新值执行，不用再改 `cordis.patch.yml`、也不用重启 DSH。点「放弃改动」可以退回当前值。
（v0.5.x 早期曾在「插件」→「配置」里也挂一份同样的表单，**v0.5.5 起已移除**，避免两个入口改同一份配置。）

**具体该填什么**：见 [§2.3 每项怎么填（按本机实际情况）](#23-每项怎么填按本机实际情况)。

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
| `gpu_swap_status` | 看开关状态、LLM/ComfyUI 是否在服务、工作流与依赖是否就绪、是否还在「延迟持有」显存。 |
| `gpu_swap_local` | 与按钮同一个开关的 agent 入口：`action: on \| off \| status \| release`（`release` = 立刻把延迟持有的显存交还、把 LLM 请回来）。 |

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

### 3. 设置页：设置窗口左侧「本地算力」

LLM 启动参数、ComfyUI 启动参数、出图、显存接力、开关行为共 29 项，直接在设置里改，保存立即生效；每项有说明，改过的标「已覆盖」可单独恢复默认。

### 4. 独立出图面板（不需要 DSH 在跑）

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
| `data/profile.local.json` | LLM / ComfyUI 启动配置（参数、日志路径、就绪探测）——`llmArgs` 留空时用的就是它 |
| `data/output/` | 出图落盘位置 |
| `workflow.t2i.sdxl.json` | 默认 API 格式工作流 |

**只改 `data/profile.local.json` 就能换模型/参数**，不用碰 DSH 安装目录，也不用在包外放任何脚本。

> 装了 v0.5.0 以后，**更推荐在设置 →「本地算力」页里改**（见 §2.3）：页面上填的值写进
> 包根 `data/runtime.json`，**优先级高于** `profile.local.json`——两者都写时以页面为准，
> `profile.local.json` 只负责 `llmArgs` 这种整串参数。

#### 2.1 它依赖什么（给 DSH 看的依赖关系）

本插件**不依赖**其他 DSH 插件的代码，但**要完成「接力」这件事，本机必须存在两样东西**：

| 依赖 | 是什么 | 没有它会怎样 | 本仓库怎么处理 |
| --- | --- | --- | --- |
| **dsh-vram-switcher**（`xiaoxiao150/vram-switcher`，2.0.5） | 另一个 DSH 插件 + 一套 Python 守护进程，负责「停 LLM ↔ 起 ComfyUI」时的显存交接 | 只能出图、不能接力：开着 LLM 时出图会因显存不足失败 | **已整份 vendor 进 `vendor/vram-switcher/`**（MIT 许可），运行时直接调它的 `dsh-plugin/daemon.py`，**不需要你在 DSH 里另装它**，也不和它抢进程 |
| **ComfyUI**（任意带 `/prompt`、`/history`、`/system_stats` 的版本） | 出图引擎 | 工具调用会报「ComfyUI 起不来」 | **不能也**不该打包（几十 GB 权重）；`data/profile.local.json` 里写它的 `main.py` 与 Python 路径 |
| `python` + `psutil` | 守护脚本的运行环境 | 报「找不到 python」或 `ModuleNotFoundError: psutil` | `psutil` 已 vendor（`vendor/python/psutil`），启动时注入 `PYTHONPATH`；python 按 `pythonPath` → `DSH_VRAM_PYTHON` → DSH 自带运行时 → PATH 依次探测 |
| 本地大模型权重（`.gguf`）+ llama.cpp | 按钮点「开启本地」时被拉起的模型 | 按钮报「LLM 在 N 秒内没有就绪」 | 路径写在 `data/profile.local.json` 的 `services.llm`，可换成任意 GGUF |

> **给 DSH 的安装指令模板**（用户把这个仓库丢给 DSH 让它装时，DSH 应该这么做）：
>
> 1. `dsh plugin add github:xiejun3150/gpu-swap-image`（或用包管理器把该依赖写进 profile 的 `package.json`）。
> 2. 在 profile 的 `cordis.patch.yml` 里加一条 `- insert:` 引入 `gpu-swap-image` 行（见 `cordis.patch.yml` 模板）。
> 3. **不要**再装 `dsh-vram-switcher`：本包已内置它的守护脚本；如果 profile 里已有旧版 `dsh-vram-switcher`
>    条目，删掉（`name` 写成 `./dsh-plugin/index.js` 这种旧条目找不到包，会让整段 patch 被跳过）。
> 4. 改 `data/profile.local.json`：把 `services.llm.start.profiles.*.args` 里的 `llama-server.exe`、`.gguf`、
>    `services.image.start.*.cwd` 指向用户真实的 llama.cpp / 模型 / ComfyUI 目录 —— 本仓库里都是占位路径。
> 5. 重启一次 DSH（`package.json` 的 `dsh.client` 声明只在启动时读）；之后按钮与设置页即出现。
> 6. 自检：`node test/verify.mjs`（全部进程内检查），或 `GET /api/gpu-swap-image/diag`。

#### 2.2 已知边界（别踩）

- **别在同一个 profile 里同时启用 dsh-vram-switcher 和本插件**：两者都想控制 llama-server 进程，会互相拉起。
- **别手写 `cordis.patch.yml` 的顶层 `- id: <某个 bundle 自带条目>`**：对 bundle 来说它面对的是空树，
  匹配不到就整段丢弃，后面所有条目都会消失。要用 `- insert:`。
- 本包 vendor 了第三方代码：`vram-switcher`（MIT，见 `vendor/vram-switcher/LICENSE`）、
  `psutil`（BSD-3-Clause，见 `vendor/python/psutil-7.2.2.dist-info/LICENSE`）。详见 `THIRD-PARTY-NOTICES.md`。

#### 2.3 每项怎么填（按本机实际情况）

打开 **设置 → 本地算力**，五组字段从上到下。**只有 6 个字段必须要填，其余留空就是对的**。

> 下面所有路径都用占位符：`<你的用户名>` = Windows 账户名，`<盘>:` = 装东西的盘。
> 本仓库**不含任何真实用户名/目录名**，照着填时要换成你自己机器上的。

| # | 组 | 字段 | 必填 | 本机该填什么 / 怎么查 |
| --- | --- | --- | --- | --- |
| 1 | 本地 LLM | **llama-server 路径** | ✅ | llama.cpp 的 `llama-server.exe`。示例：`D:/<盘>/llama.cpp/runtime/llama-server.exe` |
| 2 | 本地 LLM | **模型路径（.gguf）** | ✅ | 你实际要跑的权重文件，示例：`D:/<盘>/models/<模型名>.gguf` |
| 3 | 本地 LLM | **工作目录** | ✅ | `llama-server.exe` 所在目录（有些 GGUF 会按相对路径找 tokenizer/模板） |
| 4 | 本地 LLM | **端口** | | 默认 `8080`。要和 `data/profile.local.json` 里 `services.llm.port` 一致，否则探测的是 A、拉起的是 B |
| 5 | 本地 LLM | **模型别名** | | 可选。llama-server 的 `-a` 参数，填了 `/props` 里会显示这个名字 |
| 6 | 本地 LLM | **额外启动参数** | | **一般留空**。留空时完整沿用 `data/profile.local.json` 里那串（`-ngl / -ot exps=CPU / --moe-cache-mib / -c` 等）。要自己掌控就逐行写，支持占位符 `{model}` `{port}` `{alias}` —— 写了就**完全替换**整串，必须自己带上 `-m {model}` |
| 7 | 本地 LLM | **就绪超时（秒）** | | 默认 `240`。30B MoE + 机械盘可从 CPU 读权重的机器可调到 `600` |
| 8 | ComfyUI | **Python 路径** | ✅ | ComfyUI 自己的 python。便携版：`D:/<盘>/comfyui/python_embeded/python.exe`；conda 版填环境里的 `python.exe` |
| 9 | ComfyUI | **安装目录** | ✅ | 里面要有 `main.py`，例如 `D:/<盘>/comfyui/ComfyUI` |
| 10 | ComfyUI | **启动参数** | | 留空 = `-u -s <安装目录>/main.py --windows-standalone-build --high-ram --port <端口>`。要换 `--lowvram` 等就逐行写全 |
| 11 | ComfyUI | **端口** | | 默认 `8188`，和 ComfyUI 的 `--port` 保持一致 |
| 12 | ComfyUI | **就绪超时（秒）** | | 默认 `600` |
| 13 | 出图 | **工作流文件** | | 留空 = 包内 `workflow.t2i.sdxl.json`。换成自己的要 **Save (API Format)** 导出 |
| 14 | 出图 | **提示词节点 id** | | 填 `CLIPTextEncode` 的节点 id；换工作流要跟着改（打开 JSON 看 `"class_type": "CLIPTextEncode"` 的键名） |
| 15 | 出图 | **出图超时（秒）** | | 默认 `600` |
| 16 | 出图 | **额外落盘目录** | | 默认包内 `data/output`（ComfyUI 自己那份仍保留在 `output/`） |
| 17 | 出图 | **ComfyUI 输出根** | | ComfyUI 的 `output` 目录，如 `D:/<盘>/comfyui/ComfyUI/output`，填了结果里会多给一份原始路径 |
| 18 | 显存接力 | **启用显存接力** | | 保持「是」。关掉就退化成「两个进程同时占卡」，8 GB 上基本必炸 |
| 19 | 显存接力 | **租约（秒）** | | 默认 `900` |
| 20 | 显存接力 | **交接配置** | | 留空 = 包内 `data/profile.local.json`（**llmArgs 留空时必须能读到它**） |
| 21 | 显存接力 | **Python** | ✅ | 跑守护脚本的 python，**需要 `psutil`**。留空会依次试 `DSH_VRAM_PYTHON` → `~/.dsh/dsh-runtimes/*/dependencies/python/python.exe` → PATH。DSH 自带那个**没有** psutil，所以要么填带 psutil 的 python，要么在包根用 `PYTHONPATH=<包根>/vendor/python` 启动 DSH |
| 22 | 显存接力 | **数据目录** | | 留空 = 包内 `data`（日志、锁、runtime 覆盖都在这） |
| 23 | 显存接力 | **守护脚本** | | 留空 = 包内 `vendor/vram-switcher/dsh-plugin/daemon.py`，**别改**（改错了会报「找不到 vram-switcher 守护脚本」） |
| 24–29 | 开关 | 自动开启 / 保活 / 保活间隔 / 关闭时保留 LLM / 面板中转 | | 全部保持默认即可（关 / 开 / 30 / 关 / `http://127.0.0.1:8099`） |

**最小可跑配置**：填第 1、2、3、8、9 五条，第 21 条填一个带 `psutil` 的 python —— 其余全部留空，
然后点「保存」→ 再点「开启本地」。

**填完自检（3 步，2 分钟）**：

1. 点「开启本地」→ 按钮变绿；浏览器打开 `http://127.0.0.1:8080/props` 能返回 JSON。
2. 再点「关闭本地」→ `8080` 连不上、任务管理器里没有 `llama-server.exe`。
3. 开着 LLM 时让 DSH 出图（或点面板里的出图）→ ComfyUI 拉起、出图、LLM 自动回来。

**注意**：设置页里填的值不会被 `git` 追踪（`data/runtime.json` 已在 `.gitignore`），
所以每台机器各自填各自的，**不要**把你的路径写进 README、`cordis.patch.yml` 或 `data/profile.local.json` 再提交。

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

## 三、HTTP 接口（按钮、面板和设置页用的就是这些，也可以自己 curl）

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
| `GET` | `/api/gpu-swap-image/settings` | 当前生效配置 + 可覆盖项 + 默认值 |
| `POST` | `/api/gpu-swap-image/settings` | 改配置（宿主优先写回 config，失败落 `data/runtime.json`） |
| `GET` | `/api/gpu-swap-image/diag` | 版本、pid、配置写回方式、当前 entry —— 排查「按钮/设置页没出来」 |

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
