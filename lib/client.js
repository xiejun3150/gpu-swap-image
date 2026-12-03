/**
 * gpu-swap-image — 客户端半边（Web UI）
 *
 * 在输入框左侧（conversation.input.left）注册一个「开启本地 / 关闭本地」按钮：
 *   - 未开启：灰色描边，文本「开启本地」；点击后拉起本地 LLM，按钮变绿、文本变「关闭本地」。
 *   - 已开启：绿色实底 + 呼吸点；点击后关闭 LLM 与 ComfyUI，绿色消失、文本变「开启本地」。
 *   - 切换中：按钮禁用并显示「开启中…」/「关闭中…」。
 *
 * 状态来源：
 *   1) 首屏 GET  /api/gpu-swap-image/state
 *   2) 之后订阅 /api/gpu-swap-image/events（SSE），Host 每次状态变化都会推一帧；
 *      另外每 15s 兜底轮询一次，SSE 断开（例如宿主重启）也能自愈重连。
 *
 * 同一份实现在右侧边栏也注册一次（若宿主暴露了 sidebar.* 视图槽位），
 * 这样「输入框旁」与「右侧边栏」都能看到同一个开关，且永远显示同一状态。
 */
window.__ModuleLoader__.load({
  id: 'gpu-swap-image',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const BASE = '/api/gpu-swap-image'
    const POLL_MS = 15000

    /* ---------------------------------------------------------------- 样式 */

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

    /* ------------------------------------------------------------ 状态管理 */

    const listeners = new Set()
    const state = {
      on: false,
      busy: false,
      pending: false, // 本地乐观更新中（等 Host 回话）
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
          /* ignore */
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
        if (body?.state) patch(body.state)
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
            /* ignore */
          }
        })
        es.addEventListener('open', () => {
          state.stale = false
        })
        es.addEventListener('error', () => {
          state.stale = true
          emit()
          // EventSource 会自己重连；连不上就回落到轮询
          if (es && es.readyState === 2) {
            try {
              es.close()
            } catch {
              /* ignore */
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
          /* ignore */
        }
        es = null
      }
    }

    async function toggle() {
      if (state.busy) return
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
        if (!res.ok || body?.ok === false) {
          throw new Error(body?.error || (wantOn ? '开启本地失败' : '关闭本地失败'))
        }
        if (body?.state) patch(body.state)
        else await fetchState()
        // 关闭后若还有端口没退干净，把域名写进错误条提示
        if (!wantOn && body?.stopped) {
          const warns = [body.stopped.llm_error, body.stopped.comfy_error, body.stopped.llm_warning].filter(Boolean)
          if (warns.length) patch({ lastError: warns.join('；') })
        }
      } catch (err) {
        Object.assign(state, prev, { lastError: String(err?.message || err) })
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

    /* -------------------------------------------------------------- 组件 */

    function label(s) {
      if (s.pending) return s.on ? '开启中…' : '关闭中…'
      return s.on ? '关闭本地' : '开启本地'
    }

    function title(s) {
      const llm = s.llm?.up ? `LLM 在线${s.llm?.alias ? `（${s.llm.alias}）` : ''}` : 'LLM 未启动'
      const comfy = s.comfyui?.up ? 'ComfyUI 在跑' : 'ComfyUI 待命'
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

    /** 右侧边栏卡片：常驻显示端口/模型/显存等细节，按钮状态与输入框旁完全同步。 */
    function LocalCard() {
      const s = useLocal()
      const disabled = s.pending || s.busy
      const cls = ['gsi-local']
      if (s.on) cls.push('gsi-local-on')
      if (disabled) cls.push('gsi-local-busy')
      const row = (k, v) => [h('dt', { key: `d-${k}` }, k), h('dd', { key: `v-${k}` }, v)]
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
          row('LLM', h('span', { className: s.llm?.up ? 'gsi-ok' : 'gsi-off' }, s.llm?.up ? `${s.llm.alias || '在线'} · ctx ${s.llm.n_ctx ?? '?'}` : '未启动')),
          row(
            'ComfyUI',
            h('span', { className: s.comfyui?.up ? 'gsi-ok' : 'gsi-off' }, s.comfyui?.up ? `在跑 · 空闲 ${Math.round((s.comfyui.vram_free || 0) / 1024 ** 2)} MB` : '待命（出图时自动拉起）'),
          ),
          row('开关', s.on ? '已开启 · 接力链路可用' : '已关闭 · 接力链路不执行'),
        ),
        s.lastError ? h('div', { className: 'gsi-err' }, s.lastError) : null,
      )
    }

    /* ---------------------------------------------------------- 注册槽位 */

    return {
      inject: ['slots'],

      apply(ctx) {
        // 1) 输入框左侧：与模型选择同一行走廊，最常用的位置
        ctx.slots.inject('conversation.input.left', () => {
          ctx.slots.register(
            { name: 'conversation.input.left', id: 'gpu-swap-local', order: 21 },
            LocalSwitch,
          )
        })

        // 2) 右侧边栏：若当前宿主暴露了 sidebar 视图槽位就再挂一张卡片（同名开关，同一状态）
        const sidebarSlots = [
          'sidebar.view',
          'sidebar.panel',
          'sidebar.tab',
          'sidebar.footer',
          'app.sidebar',
        ]
        for (const slot of sidebarSlots) {
          try {
            ctx.slots.inject(slot, () => {
              ctx.slots.register(
                { name: slot, id: 'gpu-swap-local', order: 30, label: () => '本地算力' },
                LocalCard,
              )
            })
          } catch {
            /* 槽位不存在时静默跳过，不影响输入框按钮 */
          }
        }
      },
    }
  },
})
