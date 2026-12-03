/**
 * gpu-swap-image — 客户端半边（Web UI）
 *
 * 两件事：
 *  1) 输入框左侧的「开启本地 / 关闭本地」按钮（conversation.input.left），
 *     外加右侧边栏的同名卡片（宿主暴露 sidebar.* 时）。
 *  （「插件」→「配置」里的入口已移除：配置只保留在设置窗口的「本地算力」页签，避免两处入口。）
 *     没有 configForms 服务时退化为自己直连 /api/gpu-swap-image/settings。
 *
 * 状态来源：
 *   GET  /api/gpu-swap-image/state           首屏
 *   SSE  /api/gpu-swap-image/events          宿主每次状态变化推一帧
 *   15s 轮询兜底（SSE 断开、宿主重启后自愈）
 */
window.__ModuleLoader__.load({
  id: 'gpu-swap-image',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const BASE = '/api/gpu-swap-image'
    const POLL_MS = 15000

    /* ================================================================ 样式 */

    const CSS = `
.gsi-local{
  display:inline-flex;align-items:center;gap:6px;
  font:inherit;font-size:11.5px;line-height:1.5;
  border:1px solid var(--dsw-alias-border-l2,#e5e7eb);
  background:var(--dsw-alias-bg-layer-1,#fff);
  color:var(--dsw-alias-label-secondary,#6b7280);
  border-radius:999px;padding:2px 10px;margin-right:6px;
  cursor:pointer;white-space:nowrap;user-select:none;
  transition:background .18s ease,border-color .18s ease,color .18s ease,box-shadow .18s ease;
}
.gsi-local:hover{border-color:#4d6bfe;color:#4d6bfe}
.gsi-local:focus-visible{outline:2px solid #4d6bfe;outline-offset:1px}
.gsi-local[disabled]{cursor:progress;opacity:.75}
.gsi-local-on{
  color:#fff;background:#16a34a;border-color:#16a34a;
  box-shadow:0 0 0 3px rgba(22,163,74,.16);
}
.gsi-local-on:hover{border-color:#15803d;color:#fff;background:#15803d}
.gsi-local-busy{border-style:dashed}
.gsi-dot{
  width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.55;flex:none;
}
.gsi-local-on .gsi-dot{
  opacity:1;background:#fff;
  box-shadow:0 0 0 0 rgba(255,255,255,.85);
  animation:gsi-pulse 1.8s ease-out infinite;
}
@keyframes gsi-pulse{
  0%{box-shadow:0 0 0 0 rgba(255,255,255,.8)}
  70%{box-shadow:0 0 0 6px rgba(255,255,255,0)}
  100%{box-shadow:0 0 0 0 rgba(255,255,255,0)}
}
@media (prefers-reduced-motion: reduce){
  .gsi-local,.gsi-local-on .gsi-dot{animation:none;transition:none}
}
.gsi-card{
  border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:10px;
  padding:10px 12px;margin:8px;font-size:12px;line-height:1.6;
  color:var(--dsw-alias-label-secondary,#4b5563);
  background:var(--dsw-alias-bg-layer-1,#fff);
}
.gsi-card h4{margin:0 0 6px;font-size:12.5px;color:var(--dsw-alias-label-primary,#111827)}
.gsi-card dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px}
.gsi-card dt{opacity:.72}
.gsi-card dd{margin:0;font-variant-numeric:tabular-nums}
.gsi-ok{color:#16a34a}
.gsi-off{color:#9ca3af}
.gsi-err{color:#dc2626;margin-top:6px;word-break:break-all}

.gsi-form{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#4b5563)}
.gsi-form h3{
  font-size:12.5px;font-weight:600;margin:16px 0 8px;
  color:var(--dsw-alias-label-primary,#111827);
  padding-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-l2,#eef0f4);
}
.gsi-form h3:first-child{margin-top:0}
.gsi-row{
  display:grid;grid-template-columns:minmax(140px,240px) minmax(0,1fr);
  gap:10px 14px;align-items:start;padding:5px 0;
}
.gsi-row>label{color:var(--dsw-alias-label-primary,#111827);padding-top:5px}
.gsi-hint{font-size:11.5px;color:#9ca3af;margin-top:3px}
.gsi-note{
  margin:0 0 14px;padding:10px 12px;border-radius:8px;
  background:var(--dsw-alias-bg-layer-2,#f8fafc);border:1px solid var(--dsw-alias-border-l2,#e5e7eb);
  font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#374151);
}
.gsi-note-warn{background:#fffbeb;border-color:#fcd34d;color:#92400e}
.gsi-note .gsi-hint{margin-top:2px}
.gsi-facts{width:100%;margin:8px 0;border-collapse:collapse;font-size:12px}
.gsi-facts th{
  text-align:left;font-weight:500;color:var(--dsw-alias-label-secondary,#6b7280);
  padding:3px 10px 3px 0;white-space:nowrap;vertical-align:top;width:1%;
}
.gsi-facts td{
  padding:3px 0;color:var(--dsw-alias-label-primary,#111827);
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  word-break:break-all;
}
.gsi-facts-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px}
.gsi-facts-bar .gsi-hint{margin-top:0;flex:1 1 240px}
.gsi-page{padding:4px 0 24px}
.gsi-page-title{margin:0 0 6px;font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary,#111827)}
.gsi-page-note{margin:0 0 14px;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b7280)}
.gsi-in,.gsi-ta{
  width:100%;box-sizing:border-box;font:inherit;font-size:12.5px;
  border:1px solid var(--dsw-alias-border-l2,#d8dbe2);border-radius:7px;
  padding:5px 8px;background:var(--dsw-alias-bg-layer-1,#fff);
  color:var(--dsw-alias-label-primary,#111827);
}
.gsi-in:focus,.gsi-ta:focus{outline:2px solid #4d6bfe;outline-offset:-1px;border-color:#4d6bfe}
.gsi-ta{min-height:34px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}
.gsi-check{display:inline-flex;align-items:center;gap:6px;padding-top:4px;cursor:pointer}
.gsi-badge{
  display:inline-block;margin-left:6px;padding:0 6px;border-radius:999px;
  font-size:10.5px;line-height:16px;color:#b45309;background:#fef3c7;vertical-align:1px;
}
.gsi-reset{
  margin-left:6px;font-size:11px;color:#4d6bfe;background:none;border:0;
  padding:0;cursor:pointer;text-decoration:underline;
}
.gsi-foot{
  display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  margin-top:16px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2,#eef0f4);
}
.gsi-btn{
  font:inherit;font-size:12.5px;border-radius:7px;padding:5px 14px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2,#d8dbe2);background:var(--dsw-alias-bg-layer-1,#fff);
  color:var(--dsw-alias-label-primary,#111827);
}
.gsi-btn[disabled]{opacity:.6;cursor:default}
.gsi-btn-primary{background:#4d6bfe;border-color:#4d6bfe;color:#fff}
.gsi-btn-primary:hover:not([disabled]){background:#3f5ae8}
.gsi-msg{font-size:12px}
.gsi-msg-ok{color:#16a34a}
.gsi-msg-err{color:#dc2626}
.gsi-savebar{
  position:sticky;bottom:0;margin-top:12px;padding:10px 0;
  background:linear-gradient(180deg,rgba(255,255,255,0),var(--dsw-alias-bg-layer-1,#fff) 40%);
}
/* ---- 本地模型卡片 ---- */
.gsi-models{margin-top:28px;padding-top:20px;border-top:1px solid var(--dsw-alias-border,#e5e7eb)}
.gsi-models-title{font-size:15px;margin:0 0 6px}
.gsi-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.gsi-actions{margin-top:12px}
.gsi-warn{color:#b45309}
.gsi-table{width:100%;border-collapse:collapse;margin-top:12px;font-size:12px}
.gsi-table th,.gsi-table td{
  padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border,#e5e7eb);text-align:left;vertical-align:middle;
}
.gsi-table th{font-weight:600;color:var(--dsw-alias-text-secondary,#6b7280);white-space:nowrap}
.gsi-row-off{opacity:.55}
.gsi-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap}
.gsi-input{
  width:100%;min-width:120px;padding:4px 6px;font:inherit;
  border:1px solid var(--dsw-alias-border,#d1d5db);border-radius:6px;background:transparent;color:inherit;
}
.gsi-input-num{min-width:72px;width:80px}
.gsi-badge{
  display:inline-block;padding:1px 7px;border-radius:999px;white-space:nowrap;
  background:var(--dsw-alias-bg-layer-2,#f3f4f6);color:var(--dsw-alias-text-secondary,#4b5563);
}
.gsi-badge-same{background:#dcfce7;color:#166534}
.gsi-badge-renamed{background:#fef3c7;color:#92400e}
.gsi-badge-stale{background:#fee2e2;color:#991b1b}
.gsi-badge-offline{background:#e5e7eb;color:#4b5563}
.gsi-confirm{display:inline-flex;align-items:center;gap:4px;margin-left:6px}
`

    let styleInjected = false
    function ensureStyle() {
      if (styleInjected || typeof document === 'undefined') return
      if (document.getElementById('gpu-swap-image-style')) {
        styleInjected = true
        return
      }
      const el = document.createElement('style')
      el.id = 'gpu-swap-image-style'
      el.textContent = CSS
      document.head.appendChild(el)
      styleInjected = true
    }

    /* ============================================================== 共享状态 */

    const listeners = new Set()
    const state = {
      on: false,
      busy: false,
      pending: false,
      lastError: null,
      // 接入/复用类提示（不是错误）：例如「端口上本来就有一个 LLM，直接接入了」
      notice: null,
      llm: { up: false },
      comfyui: { up: false },
      since: null,
      loaded: false,
      stale: true,
    }

    let es = null
    let pollTimer = null
    let bootTimer = null
    let mounted = 0

    function emit() {
      for (const fn of listeners) {
        try {
          fn(state)
        } catch {
          /* 单个订阅者出错不影响其他 */
        }
      }
    }

    function patch(next) {
      if (!next || typeof next !== 'object') return
      Object.assign(state, next)
      state.loaded = true
      state.stale = false
      emit()
    }

    async function fetchState() {
      try {
        const res = await fetch(`${BASE}/state`, { credentials: 'same-origin', cache: 'no-store' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const body = await res.json()
        if (body && body.state) patch(body.state)
      } catch (err) {
        state.stale = true
        emit()
      }
    }

    function connect() {
      if (es || typeof window === 'undefined' || typeof EventSource === 'undefined') return
      try {
        es = new EventSource(`${BASE}/events`)
        es.addEventListener('state', (ev) => {
          try {
            patch(JSON.parse(ev.data))
          } catch {
            /* 坏帧忽略 */
          }
        })
        es.addEventListener('open', () => {
          state.stale = false
        })
        es.addEventListener('error', () => {
          state.stale = true
          emit()
          if (es && es.readyState === 2) {
            try {
              es.close()
            } catch {
              /* noop */
            }
            es = null
            if (mounted > 0) bootTimer = window.setTimeout(connect, 5000)
          }
        })
      } catch {
        es = null
      }
    }

    function startBackground() {
      if (pollTimer) return
      fetchState()
      connect()
      pollTimer = window.setInterval(fetchState, POLL_MS)
    }

    function stopBackground() {
      if (pollTimer) {
        window.clearInterval(pollTimer)
        pollTimer = null
      }
      if (bootTimer) {
        window.clearTimeout(bootTimer)
        bootTimer = null
      }
      if (es) {
        try {
          es.close()
        } catch {
          /* noop */
        }
        es = null
      }
    }

    async function toggle() {
      if (state.busy || state.pending) return
      const wantOn = !state.on
      const prev = { on: state.on, busy: state.busy, lastError: state.lastError }
      Object.assign(state, { on: wantOn, busy: false, pending: true, lastError: null })
      emit()
      try {
        const res = await fetch(`${BASE}/${wantOn ? 'on' : 'off'}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ reason: `ui:${wantOn ? 'on' : 'off'}` }),
        })
        const body = await res.json().catch(() => ({}))
        if (!res.ok || (body && body.ok === false)) {
          throw new Error((body && body.error) || (wantOn ? '开启本地失败' : '关闭本地失败'))
        }
        if (body && body.state) patch(body.state)
        else await fetchState()
        // 端口上本来就有上一轮留下的 llama-server：这次是「直接接入」而不是重新拉起。
        // 让用户看见这件事，免得以为是新起的（尤其是改过参数却看到旧 n_ctx 的时候）。
        if (wantOn && body && body.adopted) {
          const h = (body.llm && body.llm.health) || {}
          const bits = [h.alias ? `模型 ${h.alias}` : null, h.n_ctx ? `n_ctx ${h.n_ctx}` : null].filter(Boolean)
          const m = body.llm && body.llm.mismatch
          let note = `已接入端口上已有的本地模型（${bits.join('，') || '服务在线'}），未重新加载`
          if (m) {
            const diffs = []
            if (m.want && m.got && m.want !== m.got) diffs.push(`别名配置为 ${m.want}，实际是 ${m.got}`)
            if (m.wantCtx && m.gotCtx && m.wantCtx !== m.gotCtx) diffs.push(`上下文配置为 ${m.wantCtx}，实际是 ${m.gotCtx}`)
            note += `。注意：${diffs.join('；')} —— 这是上次留下的进程，想换成新参数请先「关闭本地」再「开启本地」`
          }
          patch({ lastError: null, notice: note })
        } else if (wantOn && body && body.llm && body.llm.launched) {
          patch({ notice: null })
        }
        if (!wantOn && body && body.stopped) {
          const warns = [body.stopped.llm_error, body.stopped.comfy_error, body.stopped.llm_warning].filter(Boolean)
          if (warns.length) patch({ lastError: warns.join('；') })
        }
      } catch (err) {
        Object.assign(state, prev, { lastError: String((err && err.message) || err) })
        emit()
        await fetchState()
      } finally {
        state.pending = false
        emit()
      }
    }

    function useLocal() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        ensureStyle()
        const fn = () => force((n) => n + 1)
        listeners.add(fn)
        mounted += 1
        startBackground()
        return () => {
          listeners.delete(fn)
          mounted -= 1
          if (mounted <= 0) {
            mounted = 0
            stopBackground()
          }
        }
      }, [])
      return state
    }

    /* ========================================================== 开关按钮 */

    function label(s) {
      if (s.pending) return s.on ? '开启中…' : '关闭中…'
      return s.on ? '关闭本地' : '开启本地'
    }

    function title(s) {
      const llm = s.llm && s.llm.up ? `LLM 在线${s.llm.alias ? `（${s.llm.alias}）` : ''}` : 'LLM 未启动'
      const comfy = s.comfyui && s.comfyui.up ? 'ComfyUI 在跑' : 'ComfyUI 待命'
      const base = s.on
        ? `本地模式已开启（${llm}，${comfy}）。点击关闭：停掉 LLM 与 ComfyUI，并停止显存接力链路。`
        : `本地模式已关闭，接力链路不会执行（${llm}，${comfy}）。点击开启：拉起本地 LLM，出图时按需借用显存。`
      return s.lastError ? `${base}\n上次错误：${s.lastError}` : base
    }

    function LocalSwitch() {
      const s = useLocal()
      const disabled = s.pending || s.busy
      const cls = ['gsi-local']
      if (s.on) cls.push('gsi-local-on')
      if (disabled) cls.push('gsi-local-busy')
      return h(
        'button',
        {
          type: 'button',
          className: cls.join(' '),
          title: title(s),
          'aria-pressed': s.on ? 'true' : 'false',
          disabled,
          onClick: toggle,
        },
        h('span', { className: 'gsi-dot', 'aria-hidden': 'true' }),
        label(s),
      )
    }

    function LocalCard() {
      const s = useLocal()
      const disabled = s.pending || s.busy
      const cls = ['gsi-local']
      if (s.on) cls.push('gsi-local-on')
      if (disabled) cls.push('gsi-local-busy')
      const row = (k, v) => [h('dt', { key: `d-${k}` }, k), h('dd', { key: `v-${k}` }, v)]
      const vram = s.comfyui && s.comfyui.vram_free ? Math.round(s.comfyui.vram_free / 1024 ** 2) : 0
      return h(
        'div',
        { className: 'gsi-card' },
        h(
          'h4',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
          h('span', null, '本地算力'),
          h(
            'button',
            {
              type: 'button',
              className: cls.join(' '),
              title: title(s),
              'aria-pressed': s.on ? 'true' : 'false',
              disabled,
              onClick: toggle,
              style: { marginRight: 0 },
            },
            h('span', { className: 'gsi-dot', 'aria-hidden': 'true' }),
            label(s),
          ),
        ),
        h(
          'dl',
          null,
          row(
            'LLM',
            h(
              'span',
              { className: s.llm && s.llm.up ? 'gsi-ok' : 'gsi-off' },
              s.llm && s.llm.up ? `${s.llm.alias || '在线'} · ctx ${s.llm.n_ctx == null ? '?' : s.llm.n_ctx}` : '未启动',
            ),
          ),
          row(
            'ComfyUI',
            h(
              'span',
              { className: s.comfyui && s.comfyui.up ? 'gsi-ok' : 'gsi-off' },
              s.comfyui && s.comfyui.up ? `在跑 · 空闲 ${vram} MB` : '待命（出图时自动拉起）',
            ),
          ),
          row('开关', s.on ? '已开启 · 接力链路可用' : '已关闭 · 接力链路不执行'),
        ),
        s.lastError ? h('div', { className: 'gsi-err' }, s.lastError) : null,
        s.notice ? h('div', { className: 'gsi-hint' }, s.notice) : null,
      )
    }

    /* ======================================================== 配置页表单 */

    // 字段表：key 与 Host 端 settings 的键一一对应。
    // kind: text | number | bool | list（每行一项的文本域）
    const SECTIONS = [
      {
        title: '本地 LLM（llama-server）',
        note: '本地模型的启动参数。改了会在下次「开启本地」时生效；已经开着的话，关掉再开一次。',
        fields: [
          ['llmPort', '编号', 'number', 'llama-server 监听端口，默认 8080。'],
          ['llamaServerPath', 'llama-server 路径', 'text', 'llama-server.exe 的位置。'],
          ['llamaCwd', '工作目录', 'text', '启动 llama-server 的当前目录（找不到依赖 dll 时改这里）。'],
          ['modelPath', '模型文件', 'text', '.gguf 权重路径。'],
          ['modelAlias', '模型别名', 'text', '接口里显示的模型名，例如 my-local-model。'],
          ['llmArgs', '额外启动参数', 'list', '每行一个参数，追加在默认参数之后。例如 -c 8192 / -ngl 40 / --moe-cache-mib 2048。'],
          ['llmReadyTimeoutSeconds', '就绪超时（秒）', 'number', '等 llama-server 起来的最长时间，默认 240 秒。'],
        ],
      },
      {
        title: 'ComfyUI',
        note: '',
        fields: [
          ['comfyPort', '编号', 'number', 'ComfyUI 端口，默认 8188；baseUrl 不填时按它拼。'],
          ['comfyPython', 'Python 可执行文件', 'text', 'ComfyUI 自带的 python_embeded\\python.exe。'],
          ['comfyDir', 'ComfyUI 目录', 'text', 'main.py 所在的父目录（启动工作目录）。'],
          ['comfyArgs', '额外启动参数', 'list', '每行一个，追加在默认参数之后。'],
          ['comfyReadyTimeout', '就绪超时（秒）', 'number', '等 ComfyUI 起监听的最长时间，默认 600 秒。'],
        ],
      },
      {
        title: '出图',
        note: '',
        fields: [
          ['workflowPath', '工作流 JSON', 'text', 'API 格式工作流的绝对路径。'],
          ['promptNode', '提示词节点 id', 'text', '写正向提示词的那个节点，默认 6。'],
          ['imageTimeoutSeconds', '单张超时（秒）', 'number', '一次出图最多等多久，默认 600。'],
          ['outputDir', '副本目录', 'text', '出图后额外复制一份到这里；留空只回报 ComfyUI 自己的路径。'],
          ['comfyOutputRoot', 'ComfyUI 输出根', 'text', 'ComfyUI 的 output 目录；填了才会据 subfolder 拼出源路径。'],
        ],
      },
      {
        title: '显存接力',
        note: 'LLM 与 ComfyUI 共用一块显卡：出图前把 LLM 请下去、出完再请回来。',
        fields: [
          ['manageVRAM', '启用接力', 'bool', '关掉后出图不会借显存，要求 ComfyUI 已经在跑。'],
          ['leaseSeconds', '租约（秒）', 'number', '一次借用最多占多久，超时会自动归还，默认 900。'],
          [
            'idleReleaseSeconds',
            '空闲自动归还（秒）',
            'number',
            '0 = 每张图出完立刻停 ComfyUI、把 LLM 拉回来（单张链路最短）。大于 0 = 出图后 ComfyUI 继续占着显存等下一张，空闲这么久再交还；这一段里本地 LLM 不可用，多张连出时省掉每次约 9 秒的冷启动。',
          ],
          ['vramProfile', '交接配置', 'text', 'profile.local.json 的路径（LLM / ComfyUI 的启停定义都在里面）。'],
          ['pythonPath', 'Python', 'text', '跑交接守护脚本的 python；留空按 DSH 内置 python 依次尝试。'],
          ['dataDir', '日志目录', 'text', 'llm.log / comfyui_console.log 之类落在哪；留空用交接配置同目录的 data。'],
        ],
      },
      {
        title: '「开启本地 / 关闭本地」',
        note: '',
        fields: [
          ['localSwitchOnLoad', '宿主启动时自动开启', 'bool', '一般保持关闭，交给按钮。'],
          ['localSwitchKeepLLMAlive', '保活', 'bool', 'LLM 崩了或被挤掉，自动重新拉起。'],
          ['localWatchdogSeconds', '保活检查间隔（秒）', 'number', '默认 30。'],
          ['keepLLMRunningOnOff', '关闭时保留 LLM', 'bool', '默认连 LLM 一起停。'],
          ['panelRelay', '面板中转地址', 'text', '插件自带 relay 的地址，默认 http://127.0.0.1:8099。'],
        ],
      },
    ]

    const ALL_FIELDS = []
    for (const s of SECTIONS) for (const f of s.fields) ALL_FIELDS.push(f)
    const FIELD_BY_KEY = {}
    for (const f of ALL_FIELDS) FIELD_BY_KEY[f[0]] = f

    function fromDraft(kind, raw) {
      if (kind === 'bool') return !!raw
      if (kind === 'number') {
        if (raw === '' || raw == null) return undefined
        const n = Number(raw)
        return Number.isFinite(n) ? n : undefined
      }
      if (kind === 'list') {
        return String(raw || '')
          .split(/\r?\n/)
          .map((x) => x.trim())
          .filter(Boolean)
      }
      const v = String(raw == null ? '' : raw).trim()
      return v === '' ? undefined : v
    }

    function sameValue(a, b) {
      if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a || []) === JSON.stringify(b || [])
      if (typeof a === 'boolean' || typeof b === 'boolean') return !!a === !!b
      if (a == null && b == null) return true
      return String(a == null ? '' : a) === String(b == null ? '' : b)
    }

    function participant() {
      return Math.random().toString(36).slice(2) + Date.now().toString(36)
    }

    // 直连 REST 的兜底读写（不用 configForms 时）
    async function restLoad() {
      const res = await fetch(`${BASE}/settings`, { credentials: 'same-origin', cache: 'no-store' })
      if (!res.ok) throw new Error(`读取配置失败：HTTP ${res.status}`)
      const body = await res.json()
      return body || {}
    }

    /**
     * 把 /settings 的响应包摊平成表单需要的快照。
     *
     * 坑：/settings 返回的是 { ok, persisted, overrides, defaults, settings, fromProfile }，
     * 真正该填进输入框的是 body.settings。以前直接把整个 body 当 value 塞进去，
     * accepted[key] 全是 undefined —— 于是界面一片空白，而后端其实是有值的。
     */
    function snapshotFromRest(body) {
      const b = body && typeof body === 'object' ? body : {}
      return {
        ok: b.ok !== false,
        value: (b.settings && typeof b.settings === 'object' ? b.settings : b.value) || {},
        user: (b.overrides && typeof b.overrides === 'object' ? b.overrides : {}) || {},
        writable: b.writable !== false,
        rest: true,
      }
    }

    async function restSave(patchObject) {
      const res = await fetch(`${BASE}/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(patchObject),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || (body && body.ok === false)) {
        throw new Error((body && body.error) || `保存失败：HTTP ${res.status}`)
      }
      return body
    }

    /**
     * 配置页主体。ctx 是 Cordis 上下文。
     * 优先走 ui-settings 的 configForms（读写宿主设置文档），
     * 拿不到就退回插件自己的 REST。
     */
    function useConfigForm(ctx, entryId) {
      const [snap, setSnap] = React.useState(null)
      const [error, setError] = React.useState(null)
      const formRef = React.useRef(null)

      React.useEffect(() => {
        let disposed = false
        let off = null
        const configForms = ctx && typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
        if (configForms && typeof configForms.get === 'function') {
          try {
            const form = configForms.get(entryId || 'gpu-swap-image')
            formRef.current = form
            const read = () => {
              if (disposed) return
              const s = form.getSnapshot && form.getSnapshot()
              setSnap(s || null)
            }
            read()
            if (typeof form.subscribe === 'function') {
              off = form.subscribe(read)
            }
          } catch (err) {
            setError(String((err && err.message) || err))
          }
        }
        if (!formRef.current) {
          // 退化：直连 REST，一次性读出当前合并值
          restLoad()
            .then((cfg) => {
              if (!disposed) setSnap(snapshotFromRest(cfg))
            })
            .catch((err) => {
              if (!disposed) setError(String((err && err.message) || err))
            })
        }
        return () => {
          disposed = true
          if (typeof off === 'function') off()
          else if (off && typeof off.dispose === 'function') off.dispose()
        }
      }, [])

      return { snap, error, formRef }
    }

    /**
     * 交接配置（profile.local.json）里「当前实际生效」的值。
     *
     * 为什么要这块：llama-server 的完整命令行是写在交接配置里的，设置页的字段
     * 在 config 层还是空的 —— 于是界面全空、程序照跑，很容易被当成「参数硬编码」。
     * 这里把交接配置反解成字段摊开给用户看，并允许一键搬进 config 层。
     */
    function ProfileFacts(props) {
      const [facts, setFacts] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState(null)
      const onImported = props.onImported

      React.useEffect(() => {
        let disposed = false
        fetch(`${BASE}/settings`, { credentials: 'same-origin', cache: 'no-store' })
          .then((r) => r.json())
          .then((b) => {
            if (!disposed) setFacts(b && b.fromProfile ? b.fromProfile : { ok: false, error: '没有返回交接配置' })
          })
          .catch((err) => {
            if (!disposed) setFacts({ ok: false, error: String((err && err.message) || err) })
          })
        return () => {
          disposed = true
        }
      }, [])

      if (!facts) return null
      if (!facts.ok) {
        // 交接配置没有是正常状态（参数已经搬进配置层了），只在确实需要它时才提示。
        return h(
          'div',
          { className: 'gsi-note' },
          h('b', null, '交接配置：'),
          ' 没有这个文件（' + String(facts.error || '未知原因') + '）。',
          '本地 LLM 的参数以下面填的为准；显存接力的守护进程若需要它，会另行提示。',
        )
      }

      const p = facts.patch || {}
      const keys = Object.keys(p)
      if (!keys.length) return null

      const label = {
        llamaServerPath: 'llama-server 路径',
        llamaCwd: '工作目录',
        modelPath: '模型文件',
        modelAlias: '模型别名',
        llmPort: 'LLM 端口',
        llmArgs: '额外启动参数',
        comfyPython: 'ComfyUI Python',
        comfyDir: 'ComfyUI 目录',
        comfyPort: 'ComfyUI 端口',
        comfyArgs: 'ComfyUI 参数',
      }
      const show = (v) => (Array.isArray(v) ? v.join(' ') : String(v))

      async function doImport() {
        setBusy(true)
        setMsg(null)
        try {
          const res = await fetch(`${BASE}/settings/import-profile`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: '{}',
          })
          const body = await res.json().catch(() => ({}))
          if (!res.ok || (body && body.ok === false)) {
            throw new Error((body && body.error) || `导入失败：HTTP ${res.status}`)
          }
          setMsg({ ok: true, text: `已导入 ${(body.imported || []).length} 项，上面的字段已填好，可以逐项修改。` })
          if (typeof onImported === 'function') onImported()
        } catch (err) {
          setMsg({ ok: false, text: String((err && err.message) || err) })
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { className: 'gsi-note' },
        h('b', null, '当前实际生效的值'),
        h('span', { className: 'gsi-hint' }, '（来自交接配置 profile.local.json，不是下面的输入框）'),
        h(
          'table',
          { className: 'gsi-facts' },
          h(
            'tbody',
            null,
            keys.map((k) =>
              h(
                'tr',
                { key: k },
                h('th', null, label[k] || k),
                h('td', null, show(p[k])),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'gsi-facts-bar' },
          h(
            'button',
            { type: 'button', className: 'gsi-btn', disabled: busy, onClick: doImport },
            busy ? '导入中…' : '把上面这些导入为配置',
          ),
          h('span', { className: 'gsi-hint' }, '导入后这些参数就归配置页管，改了立刻生效；不再依赖交接配置文件。'),
        ),
        msg ? h('div', { className: `gsi-msg ${msg.ok ? 'gsi-msg-ok' : 'gsi-msg-err'}` }, msg.text) : null,
      )
    }

    function ConfigForm(props) {
      const ctx = props.ctx
      const { snap, error, formRef } = useConfigForm(ctx, props.entryId || props.id)
      const [draft, setDraft] = React.useState({})
      const [msg, setMsg] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const seeded = React.useRef(false)

      const accepted = (snap && (snap.value || {})) || {}
      const user = (snap && snap.user) || {}

      React.useEffect(() => {
        if (seeded.current) return
        if (!snap) return
        const d = {}
        for (const f of ALL_FIELDS) {
          const v = accepted[f[0]]
          if (f[2] === 'list') d[f[0]] = Array.isArray(v) ? v.join('\n') : ''
          else if (f[2] === 'bool') d[f[0]] = !!v
          else d[f[0]] = v == null ? '' : String(v)
        }
        seeded.current = true
        setDraft(d)
      }, [snap])

      const setField = (key, val) => setDraft((d) => Object.assign({}, d, { [key]: val }))

      const changes = () => {
        const out = {}
        for (const f of ALL_FIELDS) {
          const [key, , kind] = f
          const next = fromDraft(kind, draft[key])
          if (!sameValue(next === undefined ? kind === 'list' ? [] : undefined : next, accepted[key])) {
            out[key] = next
          }
        }
        return out
      }

      async function save() {
        setSaving(true)
        setMsg(null)
        try {
          const delta = changes()
          if (Object.keys(delta).length === 0) {
            setMsg({ ok: true, text: '没有改动。' })
            return
          }
          const form = formRef.current
          if (form && typeof form.set === 'function') {
            for (const key of Object.keys(delta)) {
              const v = delta[key]
              if (v === undefined) await form.unset(key)
              else await form.set(key, v)
            }
          } else {
            await restSave(delta)
          }
          seeded.current = false
          if (!form) {
            const cfg = await restLoad()
            setSnap(snapshotFromRest(cfg))
          }
          setMsg({ ok: true, text: `已保存 ${Object.keys(delta).length} 项，立即生效。` })
        } catch (err) {
          setMsg({ ok: false, text: String((err && err.message) || err) })
        } finally {
          setSaving(false)
        }
      }

      function resetField(key) {
        const f = FIELD_BY_KEY[key]
        const v = accepted[key]
        setField(key, f[2] === 'list' ? (Array.isArray(v) ? v.join('\n') : '') : f[2] === 'bool' ? !!v : v == null ? '' : String(v))
        const form = formRef.current
        if (form && typeof form.unset === 'function' && key in user) {
          form.unset(key).catch((err) => setMsg({ ok: false, text: String((err && err.message) || err) }))
        }
      }

      if (error) return h('div', { className: 'gsi-form' }, h('div', { className: 'gsi-msg gsi-msg-err' }, error))
      if (!snap) return h('div', { className: 'gsi-form' }, h('div', { className: 'gsi-hint' }, '读取配置中…'))

      const writable = snap.writable !== false
      const dirty = Object.keys(changes()).length > 0

      const rows = []
      SECTIONS.forEach((sec, si) => {
        rows.push(h('h3', { key: `h${si}` }, sec.title))
        if (sec.note) rows.push(h('div', { key: `n${si}`, className: 'gsi-hint' }, sec.note))
        for (const f of sec.fields) {
          const [key, text, kind, hint] = f
          const overridden = key in user
          const id = `gsi-${key}`
          const disabled = !writable || saving
          let control
          if (kind === 'bool') {
            control = h(
              'label',
              { className: 'gsi-check' },
              h('input', {
                type: 'checkbox',
                checked: !!draft[key],
                disabled,
                onChange: (e) => setField(key, e.target.checked),
              }),
              h('span', null, draft[key] ? '开' : '关'),
            )
          } else if (kind === 'list') {
            control = h('textarea', {
              id,
              className: 'gsi-ta',
              value: draft[key] == null ? '' : draft[key],
              disabled,
              spellCheck: false,
              rows: Math.min(6, Math.max(2, String(draft[key] || '').split('\n').length)),
              onChange: (e) => setField(key, e.target.value),
            })
          } else {
            control = h('input', {
              id,
              className: 'gsi-in',
              type: kind === 'number' ? 'number' : 'text',
              value: draft[key] == null ? '' : draft[key],
              disabled,
              spellCheck: false,
              onChange: (e) => setField(key, e.target.value),
            })
          }
          rows.push(
            h(
              'div',
              { key: `r-${key}`, className: 'gsi-row' },
              h(
                'label',
                { htmlFor: kind === 'bool' ? undefined : id },
                text,
                overridden
                  ? h(
                      'span',
                      null,
                      h('span', { className: 'gsi-badge' }, '已覆盖'),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'gsi-reset',
                          onClick: () => resetField(key),
                          disabled,
                        },
                        '恢复默认',
                      ),
                    )
                  : null,
              ),
              h('div', null, control, hint ? h('div', { className: 'gsi-hint' }, hint) : null),
            ),
          )
        }
      })

      return h(
        'div',
        { className: 'gsi-form' },
        h(ProfileFacts, {
          onImported: () => {
            seeded.current = false
            restLoad()
              .then((cfg) => setSnap(snapshotFromRest(cfg)))
              .catch(() => {})
          },
        }),
        rows,
        h(
          'div',
          { className: 'gsi-savebar' },
          h(
            'div',
            { className: 'gsi-foot' },
            h(
              'button',
              { type: 'button', className: 'gsi-btn gsi-btn-primary', disabled: saving || !writable || !dirty, onClick: save },
              saving ? '保存中…' : '保存',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'gsi-btn',
                disabled: saving || !dirty,
                onClick: () => {
                  seeded.current = false
                  setMsg(null)
                  setSnap((s) => (s ? Object.assign({}, s) : s))
                },
              },
              '放弃改动',
            ),
            msg
              ? h('span', { className: `gsi-msg ${msg.ok ? 'gsi-msg-ok' : 'gsi-msg-err'}` }, msg.text)
              : dirty
                ? h('span', { className: 'gsi-hint' }, '有未保存的改动')
                : h('span', { className: 'gsi-hint' }, writable ? '与当前配置一致' : '此部署不允许写配置'),
          ),
        ),
      )
    }

    /** 设置窗口里的整页：标题 + 配置表单。外壳只给 close，不给别的 props。 */
    function SectionPage(props) {
      React.useEffect(() => {
        ensureStyle()
      }, [])
      return h(
        'div',
        { className: 'gsi-page' },
        h('h2', { className: 'gsi-page-title' }, '本地算力：LLM ↔ ComfyUI 显存接力'),
        h(
          'p',
          { className: 'gsi-page-note' },
          '本地大模型与 ComfyUI 共用一张显卡，出图时自动把 LLM 停掉、画完再请回来。下面的参数改完点「保存」即刻生效，下次「开启本地」或出图时按新值执行。',
        ),
        h(ConfigForm, { ctx: props.ctx, entryId: 'gpu-swap-image' }),
        h(ModelSection, { ctx: props.ctx }),
      )
    }

    /* ====================== 本地模型：把 llama-server 的模型接进 DSH 路由 ====================== */

    async function modelsGet() {
      const res = await fetch(`${BASE}/models`, { credentials: 'same-origin', cache: 'no-store' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.ok === false) throw new Error((body && body.error) || `读取失败：HTTP ${res.status}`)
      return body
    }

    async function modelsPost(path, payload) {
      const res = await fetch(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload || {}),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.ok === false) throw new Error((body && body.error) || `操作失败：HTTP ${res.status}`)
      return body
    }

    const STATUS_LABEL = {
      same: '已在路由表',
      renamed: '路由表里的名字不同',
      stale: 'llama 文件换过了',
      missing: '未加入路由',
      offline: '本地 LLM 未运行',
    }

    /**
     * 模型卡片。两个动作：
     *   「获取本地模型」拉一次 /v1/models，列出 llama-server 现在能提供什么；
     *   「保存」把勾选的行写进 platform 层（$DSH_HOME/cordis.patch.yml）——已有就改，没有就加。
     * 删除只删本插件自己插进去的那条，profile 层用户手写的行不动。
     */
    function ModelSection(props) {
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [msg, setMsg] = React.useState(null)
      const [rows, setRows] = React.useState([])

      const project = (s) => {
        // 服务端给的是 rows（每条都和路由表比对过）+ missing（llama 有但路由表没有的）
        const list = (s && s.rows) || []
        const next = list.map((m) => {
          const added = !!m.entryId   // 有 entryId = 这行是本插件自己插的，可以整条删
          return {
            key: m.key || m.id,
            id: m.id,
            // 路由表里已经有的行，名字用路由表里的；新行先填模型 id
            name: m.inRoute ? m.name || m.id : m.id,
            routeName: m.inRoute ? m.name || '' : '',
            checked: m.status !== 'missing',
            status: m.status,
            added,
            contextWindow: m.contextWindow || '',
            maxTokens: m.maxTokens || '',
            changed: false,
            confirmed: false,
            entryId: m.entryId || '',
          }
        })
        setRows(next)
      }

      async function load() {
        setBusy('load')
        setMsg(null)
        try {
          const s = await modelsGet()
          setState(s)
          project(s)
          setError(null)
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setBusy(null)
        }
      }

      React.useEffect(() => {
        load()
      }, [])

      const setRow = (key, patch) =>
        setRows((rs) => rs.map((r) => (r.key === key ? Object.assign({}, r, patch) : r)))

      const num = (v) => {
        if (v === '' || v === null || v === undefined) return undefined
        const n = Number(v)
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
      }

      const selection = () =>
        rows
          .filter((r) => r.checked)
          .map((r) => {
            const item = { id: r.id }
            if (r.name && r.name !== r.id) item.name = r.name
            const cw = num(r.contextWindow)
            const mt = num(r.maxTokens)
            if (cw) item.contextWindow = cw
            if (mt) item.maxTokens = mt
            // 改名/换文件要用户明确确认过才写
            if (r.changed || r.confirmed) item.confirmed = true
            return item
          })

      const removed = rows.filter((r) => !r.checked && r.added).map((r) => r.entryId || r.id)

      async function save() {
        setBusy('save')
        setMsg(null)
        try {
          const out = await modelsPost('/models', { selection: selection() })
          const done = (out.plan || []).length
          const reload = out.reload || {}
          const live = reload.reloaded === true
          setMsg({
            ok: true,
            text: `已写入 ${done} 条` +
              (live ? '，已热生效' : `，重启 DSH 后生效（热重载不可用：${reload.reason || '未知原因'}）`),
          })
          await load()
        } catch (err) {
          setMsg({ ok: false, text: String((err && err.message) || err) })
        } finally {
          setBusy(null)
        }
      }

      async function remove() {
        setBusy('remove')
        setMsg(null)
        try {
          const out = await modelsPost('/models/remove', { ids: removed })
          const n = (out.removed || []).length
          const still = out.stillInProfile || []
          const kept = out.kept || []
          setMsg({
            ok: true,
            text:
              `已删除 ${n} 条` +
              (still.length ? `；${still.join('、')} 仍由 profile 层提供（那些行本插件不动）` : '') +
              (kept.length ? `；${kept.join('、')} 不是本插件插的，没删` : ''),
          })

          await load()
        } catch (err) {
          setMsg({ ok: false, text: String((err && err.message) || err) })
        } finally {
          setBusy(null)
        }
      }

      const offline = state && state.offline === true

      return h(
        'section',
        { className: 'gsi-models' },
        h('h3', { className: 'gsi-page-title gsi-models-title' }, '本地模型'),
        h(
          'p',
          { className: 'gsi-page-note' },
          '把 llama-server 现在提供的模型写进 DSH 的路由表（platform 层 $DSH_HOME/cordis.patch.yml）。保存时：已经有的只改名字，没有的插一条新行；删除只删本插件自己插的行。',
        ),
        h(
          'div',
          { className: 'gsi-row' },
          h(
            'button',
            { className: 'gsi-btn', type: 'button', disabled: busy === 'load', onClick: load },
            busy === 'load' ? '获取中…' : '获取本地模型',
          ),
          offline
            ? h('span', { className: 'gsi-hint gsi-warn' }, '本地 LLM 没在运行：只能看到路由表里已有的行。先点「开启本地」再获取。')
            : state && state.baseUrl
              ? h('span', { className: 'gsi-hint' }, `来源 ${state.baseUrl}`)
              : null,
        ),
        error ? h('p', { className: 'gsi-msg gsi-msg-err' }, error) : null,
        rows.length
          ? h(
              'table',
              { className: 'gsi-table' },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', null, '选'),
                  h('th', null, '模型 id'),
                  h('th', null, '显示名称'),
                  h('th', null, '上下文'),
                  h('th', null, '最大输出'),
                  h('th', null, '状态'),
                ),
              ),
              h(
                'tbody',
                null,
                rows.map((r) =>
                  h(
                    'tr',
                    { key: r.key, className: r.checked ? '' : 'gsi-row-off' },
                    h('td', null, h('input', {
                      type: 'checkbox',
                      checked: r.checked,
                      disabled: r.status === 'offline' && !r.added,
                      onChange: (e) => {
                        const on = e.target.checked
                        setRow(r.key, on ? { checked: true } : { checked: false, confirmed: false, changed: r.status === 'renamed' || r.status === 'stale' })
                      },
                    })),
                    h('td', { className: 'gsi-mono' }, r.id),
                    h('td', null, h('input', {
                      className: 'gsi-input',
                      value: r.name,
                      onChange: (e) => {
                        const v = e.target.value
                        const changed = v !== (r.routeName || r.id)
                        setRow(r.key, { name: v, confirmed: changed ? false : r.confirmed, changed })
                      },
                    })),
                    h('td', null, h('input', {
                      className: 'gsi-input gsi-input-num',
                      value: r.contextWindow,
                      onChange: (e) => setRow(r.key, { contextWindow: e.target.value }),
                    })),
                    h('td', null, h('input', {
                      className: 'gsi-input gsi-input-num',
                      value: r.maxTokens,
                      onChange: (e) => setRow(r.key, { maxTokens: e.target.value }),
                    })),
                    h(
                      'td',
                      null,
                      h('span', { className: `gsi-badge gsi-badge-${r.status}` }, STATUS_LABEL[r.status] || r.status),
                      r.changed && r.checked
                        ? h('label', { className: 'gsi-hint gsi-confirm' },
                            h('input', {
                              type: 'checkbox',
                              checked: !!r.confirmed,
                              onChange: (e) => setRow(r.key, { confirmed: e.target.checked }),
                            }),
                            '确认覆盖',
                          )
                        : null,
                    ),
                  ),
                ),
              ),
            )
          : h('p', { className: 'gsi-hint' }, offline ? '本地 LLM 未运行，路由表里也还没有本地模型。' : '点上面的按钮读取一次。'),
        h(
          'div',
          { className: 'gsi-row gsi-actions' },
          h(
            'button',
            { className: 'gsi-btn gsi-btn-primary', type: 'button', disabled: busy === 'save' || !rows.length, onClick: save },
            busy === 'save' ? '保存中…' : '保存到路由表',
          ),
          removed.length
            ? h(
                'button',
                { className: 'gsi-btn', type: 'button', disabled: busy === 'remove', onClick: remove },
                `删除 ${removed.length} 条`,
              )
            : null,
          msg ? h('span', { className: `gsi-msg ${msg.ok ? 'gsi-msg-ok' : 'gsi-msg-err'}` }, msg.text) : null,
        ),
      )
    }

    /* ============================================================ 注册 */

    return {
      inject: ['slots'],

      apply(ctx) {
        ensureStyle()

        // 1) 输入框左侧：总开关
        ctx.slots.inject('conversation.input.left', () => {
          ctx.slots.register({ name: 'conversation.input.left', id: 'gpu-swap-local', order: 21 }, LocalSwitch)
        })

        // 2) 右侧边栏：同一状态的卡片（宿主声明了这些槽位时）
        const sidebarSlots = ['sidebar.view', 'sidebar.panel', 'sidebar.tab', 'sidebar.footer', 'app.sidebar']
        for (const slot of sidebarSlots) {
          try {
            ctx.slots.inject(slot, () => {
              ctx.slots.register(
                { name: slot, id: 'gpu-swap-local', order: 30, label: () => '本地算力' },
                LocalCard,
              )
            })
          } catch {
            /* 槽位不存在时跳过 */
          }
        }

        // 3) 设置窗口左侧的「本地算力」页签（settings.section 是 list 槽位，
        //    id/order/label 写在 options 上，外壳负责渲染导航行与图标）
        try {
          ctx.slots.inject('settings.section', () => {
            ctx.slots.register(
              { name: 'settings.section', id: 'gpu-swap-image', order: 60, label: () => '本地算力' },
              SectionPage,
            )
          })
        } catch {
          /* 没有设置外壳就跳过 */
        }
      },
    }
  },
})
