/**
 * gpu-swap-image — 客户端半边（Web UI）
 *
 * 两件事：
 *  1) 输入框左侧的「开启本地 / 关闭本地」按钮（conversation.input.left），
 *     外加右侧边栏的同名卡片（宿主暴露 sidebar.* 时）。
 *  2) 「插件」页里本插件的配置页（plugins.bundle.config，键 = 包名
 *     gpu-swap-image），以及每一行的 Configure 副页（plugins.row.config）。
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
          ['modelAlias', '模型别名', 'text', '接口里显示的模型名，默认 my-local-model。'],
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
              if (!disposed) setSnap({ ok: true, value: cfg, writable: true, rest: true })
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
            setSnap({ ok: true, value: cfg, writable: true, rest: true })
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

    function ConfigPage(props) {
      React.useEffect(() => {
        ensureStyle()
      }, [])
      return h(ConfigForm, { ctx: props.ctx, entryId: props.entryId })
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

        // 4) 「插件」页：本 bundle 的配置页
        try {
          ctx.slots.inject('plugins.bundle.config', () => {
            ctx.slots.register(
              { name: 'plugins.bundle.config', key: 'gpu-swap-image', order: 30 },
              ({ view, subject }) => (view === 'page' ? h(ConfigPage, { ctx, entryId: (subject && (subject.entryId || subject.id)) || 'gpu-swap-image' }) : null),
            )
          })
        } catch {
          /* 没有插件管理器就跳过 */
        }

        // 4) 「插件」页：各行的 Configure 副页
        try {
          ctx.slots.inject('plugins.row.config', () => {
            ctx.slots.register(
              { name: 'plugins.row.config', key: 'gpu-swap-image#gpu-swap-image', order: 30 },
              ({ view, subject }) => (view === 'page' ? h(ConfigPage, { ctx, entryId: (subject && (subject.entryId || subject.id)) || 'gpu-swap-image' }) : null),
            )
          })
        } catch {
          /* 同上 */
        }
      },
    }
  },
})
