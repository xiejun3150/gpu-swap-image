# 仓库文件对照（从"能跑"到"好读"）

本插件最初是在一台 Windows 11 + RTX 4070 Laptop（8 GB 显存）+ Ryzen 9 7845HX 的机器上，
为"本地 LLM 和 ComfyUI 抢一块显卡"这个具体问题写出来的。这份文档说明仓库里每个文件的作用，
以及为什么它是这个形状。命令都在仓库根目录执行。

## 目录结构

```
gpu-swap-image/
├── lib/
│   ├── index.js        ← 插件本体：工具、HTTP 路由、显存接力、开关与看门狗、独立面板 HTML
│   ├── client.js       ← 浏览器侧：输入框左侧的「开启本地 / 关闭本地」按钮 + 侧边栏小卡片
│   └── index.d.ts      ← 配置与返回值的类型声明
├── bin/
│   ├── relay.mjs       ← 独立面板中转：`node bin/relay.mjs`（默认 8099），`--stop` / `--status`
│   ├── start-panel.bat ← 双击启动面板（自动打开浏览器）
│   └── stop-panel.bat  ← 双击停止面板 + 清掉本地服务
├── vendor/
│   ├── vram-switcher/  ← 显存交接守护脚本（MIT），调用入口 dsh-plugin/daemon.py
│   └── python/psutil/  ← 守护脚本的 Python 依赖（BSD-3-Clause），经 PYTHONPATH 注入
├── data/
│   └── profile.local.json ← LLM 启动配置：模型路径、llama-server 参数、日志、就绪探测
├── workflow.t2i.sdxl.json ← 默认的 ComfyUI 工作流（API 格式，由 UI 的 Save (API Format) 导出）
├── cordis.patch.yml    ← DSH profile 的 patch 层（默认配置）
├── test/verify.mjs     ← 无网络、无 GPU 的自检：`node test/verify.mjs`
├── README.md
├── THIRD-PARTY-NOTICES.md
└── LICENSE
```

## 为什么这些路径都在包内

早期版本把三样东西放在了包外：

1. **守护脚本**在 `<profile>/node_modules/dsh-vram-switcher/`，靠 `dsh-vram-switcher` 这个独立包提供；
2. **LLM 启动配置**在 `~/.dsh/data/profile.local.json`；
3. **日志与出图产物**散在 `~/.dsh/data/` 和 ComfyUI 的 `output/`。

结果是：任何一个包被删/升级，插件就哑了；用户还得记住三个不同位置的路径。0.4.0 把它们全部收回来：

- 守护脚本与其唯一的 Python 依赖 `psutil` 复制进 `vendor/`，启动子进程时用
  `PYTHONPATH = vendor/vram-switcher;vendor/python` 注入（Windows 用 `;`，其它用 `:`）；
- `vramProfile` 默认指向包内 `data/profile.local.json`，`dataDir` 默认指向包内 `data/`；
- 出图额外副本写到包内 `data/output/`（ComfyUI 自己那份仍然在它的 output 目录里，不受影响）。

唯一还在包外的是**模型权重**和 **ComfyUI 本体**——它们动辄几十 GB，不该进包；
模型路径写在 `data/profile.local.json` 里，换模型只改这一个文件。

## 配置示例（本机实测在用的那份）

`data/profile.local.json` 关键字段：

```jsonc
{
  "services": {
    "llm": {
      "port": 8080,
      "start": {
        "profiles": {
          "llamacpp": {
            "args": [
              "<llama.cpp 安装目录>/llama-server.exe",   // args[0] 是可执行文件
              "-m", "<模型目录>/<模型>.gguf",   // 换成你自己的 .gguf
              "-ngl", "48",                  // MoE 专家被 -ot 剥离后，49 层全上卡也只占约 2.7 GB
              "-ot", "exps=CPU",             // 专家权重留内存
              "--moe-cache-mib", "4608",     // 专家 GPU 缓存，实测甜点在 4.5 GB 附近
              "--moe-cache-cpu-share", "1.0",
              "-c", "3072",                  // 配 4.5 GB 专家缓存时上下文只能到 3K
              "-fa", "on", "--jinja"
            ]
          }
        }
      },
      "ready": { "type": "http", "path": "/props", "timeout_seconds": 240 }
    }
  }
}
```

> 这些数字是在 8 GB 卡上实测出来的：`-ngl 20`（旧）约 14.5 t/s，改成上面这组约 34.8 t/s。
> 上下文与专家缓存是此消彼长的关系——想要 16K 上下文就得把 `--moe-cache-mib` 降到 3072 左右，
> 速度掉回 31.5 t/s 左右。

## 自检

```bash
node test/verify.mjs     # 不需要网络和显卡
node bin/relay.mjs --status
```

## 许可

本仓库自有代码 MIT。内置的第三方组件许可见 `THIRD-PARTY-NOTICES.md`。
