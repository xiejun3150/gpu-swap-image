# 第三方组件许可

本包 `vendor/` 目录里内置了两个第三方组件，以便插件自包含运行（不依赖外部安装位置）。
两者的原始许可证随代码一并保留，摘要如下。

---

## 1. vram-switcher

- 位置：`vendor/vram-switcher/`
- 版本：2.0.5
- 用途：本地显卡任务协调守护进程（本插件通过 `dsh-plugin/daemon.py` 调用它做显存交接）
- 许可证：**MIT**（全文见 `vendor/vram-switcher/LICENSE`）
- 上游：https://github.com/xiaoxiao150/vram-switcher （`pyproject.toml` 中声明为 "Configurable local-GPU task coordinator"）

```
MIT License

Copyright (c) 2026 vram-switcher contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. psutil

- 位置：`vendor/python/psutil/`
- 版本：7.2.2
- 用途：vram-switcher 守护进程检测进程/显存占用的唯一运行时依赖；启动时通过 `PYTHONPATH` 注入
- 许可证：**BSD 3-Clause**（全文见 `vendor/python/psutil-7.2.2.dist-info/LICENSE`，版权归
  Jay Loden, Dave Daeschler, Giampaolo Rodola 所有）
- 上游：<https://github.com/giampaolo/psutil>

BSD-3-Clause 要求保留版权声明、条款列表与免责声明——`psutil-7.2.2.dist-info/` 里的
`LICENSE`、`METADATA`、`RECORD` 均按原样保留，未做修改。

---

## 3. 本插件自身

`lib/`、`bin/`、`test/` 等自有代码采用 MIT 许可，见仓库根目录的 `LICENSE`。
