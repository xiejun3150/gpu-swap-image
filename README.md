# gpu-swap-image

> 给 DeepSeek Harness 用的「一块 8GB 显卡让 LLM 和 ComfyUI 轮流用」插件，外加一个**「开启本地 / 关闭本地」总开关按钮**。

一台只有一张 8 GB 显卡的机器，同时跑本地大模型（llama.cpp）和 ComfyUI 出图，通常只有两个结局：LLM 挤爆显存导致出图失败，或者出图把 LLM 顶掉导致对话断掉。

这个插件把两者做成**接力**：要出图时把 LLM 停掉、让 ComfyUI 独占显存、画完立刻把 LLM 请回来；同时用一个按钮把「要不要用本地算力」这件事变成显式开关——关着的时候，接力链路一步都不执行。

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

右侧边栏如果宿主暴露了 `sidebar.*` 视图槽位，会额外挂一张同样状态的小卡片（显示 LLM 模型名 / ctx、ComfyUI 显存空闲、开关状态）。槽位不存在时静默跳过，不影响输入框旁的按钮。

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
  "images": [{ "filename": "dsh-gpu-swap-00001_.png", "path": "…/ComfyUI/output/dsh-gpu-swap-00001_.png" }],
  "timeline": {
    "acquire_seconds": 21.4,   // 停 LLM + 起 ComfyUI + 等到就绪
    "generate_seconds": 38.9,  // 采样
    "release_seconds": 9.1,    // 停 ComfyUI + 恢复 LLM
    "total_seconds": 69.8
  },
  "release": { "vram_switcher": { "llm_after": { "running": true } } }
}
```

---

## 二、安装

> 前提：已经装了 `dsh-vram-switcher` 并配好 `profile.local.json`（LLM 的启动参数、日志目录、端口都在里面）。本插件**只调用它**，不重复实现进程管理。

```bash
# 在 DSH 的 profile 目录里（例如 %USERPROFILE%\.dsh\profiles\desktop）
dsh plugin add github:xiejun3150/gpu-swap-image
```

然后在 `cordis.patch.yml` 里配置（没写的键用插件内置默认值）：

```yaml
- insert:
    - id: gpu-swap-image
      name: 'gpu-swap-image'
      config:
        baseUrl: http://127.0.0.1:8188
        comfyPort: 8188
        llmPort: 8080
        vramProfile: C:/Users/me/.dsh/data/profile.local.json
        dataDir: C:/Users/me/.dsh/data
        pythonPath: C:/Users/me/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe
        daemonPath: dsh-vram-switcher/dsh-plugin/daemon.py
```

**完整配置项**

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:8188` | ComfyUI 地址 |
| `comfyPort` / `llmPort` | `8188` / `8080` | 端口探测用 |
| `workflowPath` | 包内 `workflow.t2i.sdxl.json` | **API 格式**工作流，可写相对包根路径 |
| `promptNode` | `'6'` | 正向提示词写进哪个 `CLIPTextEncode` |
| `outputDir` | `./output` | 结果的额外副本（ComfyUI 自己那份保留） |
| `comfyOutputRoot` | 空 | 填了才会回报可读的绝对路径 |
| `manageVRAM` | `true` | 显存交接交给 vram-switcher |
| `vramProfile` / `dataDir` | 空 | vram-switcher 的入口 |
| `pythonPath` | 空 | 留空则依次尝试 `DSH_VRAM_PYTHON`、DSH 自带 Python |
| `daemonPath` | `dsh-vram-switcher/dsh-plugin/daemon.py` | 相对名会从 profile 的 `node_modules` 解析 |
| `leaseSeconds` | `900` | 抢占租约，超时由守护进程自动回收 |
| `imageTimeoutSeconds` | `600` | 出图超时 |
| `comfyReadyTimeout` | `600` | 等 ComfyUI 就绪的超时 |
| `localSwitchKeepLLMAlive` | `true` | 开启本地后保活 LLM |
| `localWatchdogSeconds` | `30` | 保活轮询间隔 |
| `localSwitchOnLoad` | `false` | 插件加载时就自动开启（一般不用） |
| `keepLLMRunningOnOff` | `false` | 关闭本地时保留 LLM |
| `comfyStartCommand` | 无 | vram-switcher 不可用时的降级启动命令 |

---

## 三、HTTP 接口（按钮用的就是这些，也可以自己 curl）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/gpu-swap-image/state` | 当前状态（开关、LLM、ComfyUI、端口） |
| `GET` | `/api/gpu-swap-image/events` | SSE，`event: state` 推送状态变化 |
| `POST` | `/api/gpu-swap-image/on` | 开启本地（拉起并保活 LLM） |
| `POST` | `/api/gpu-swap-image/off` | 关闭本地（停 LLM + ComfyUI） |
| `POST` | `/api/gpu-swap-image/toggle` | 按当前状态切换 |
| `POST` | `/api/gpu-swap-image/image` | 走一次接力链路出图（开关关闭时返回 `disabled: true`） |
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
   └─ 先摘开关（防止看门狗复活 LLM）→ 停看门狗 → 停 LLM → 停 ComfyUI → 复核端口已空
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
| 点「开启本地」报「找不到 vram-switcher 守护脚本」 | `daemonPath` 不对；确认 `dsh-vram-switcher` 在 profile 的 `node_modules` 里 |
| 点「开启本地」报「LLM 在 240s 内没有就绪」 | 看 `dataDir/llm.log`；常见是模型路径写错或显存被占 |
| 出图返回 `disabled: true` | 这是设计行为：先点「开启本地」 |
| 出图报「检测到 UI 格式工作流」 | 用 ComfyUI 的 **Save (API Format)** 重新导出 |
| 关闭后 8080 仍在响应 | 有别的进程占着 8080；返回里的 `llm` 字段会报告 `killed` / `swept` 结果 |
| 出图卡住不返回、日志里 daemon 已 `lease acquired` | 旧版本在 stream 回调栈里同步 resolve 导致宿主卡死；0.3.1 起改为 `queueMicrotask` 延后一拍 |
| 出图失败后 LLM 一直不在 | 旧版本 `waitComfy` 抛错时 lease 泄漏且 `release` 被跳过；0.3.1 起用 `handle.leaseHeld` 兜底归还原 lease |
| `gpu-swap-image is incompatible with dsh x.y.z` | 包的 `engines.dsh` 要求比本机 DSH 版本高，加载器会整包跳过；把 `engines.dsh` 降到本机版本 |
| `entry "image-gen" not found` 之类的 patch 报错 | 与本插件无关，但**它会让 patch 后面的条目全部被丢弃**，先修 profile 的 `cordis.patch.yml` |

---

## 六、许可

MIT
