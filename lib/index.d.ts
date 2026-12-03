import type { Context } from '@deepseek-ai/cordis'

/** 插件名：与 patch 里的 id 一致 */
export declare const name: 'gpu-swap-image'
/** 依赖的宿主服务 */
export declare const inject: readonly ['tools']

export interface ComfyStartCommand {
  command: string
  args?: string[]
  cwd?: string
}

export interface GpuSwapImageConfig {
  /** ComfyUI HTTP 地址 */
  baseUrl?: string
  /** ComfyUI 端口，取决于 image profile */
  comfyPort?: number
  /** 本地 LLM 端口 */
  llmPort?: number
  /** API 格式工作流路径（可相对包根） */
  workflowPath?: string
  /** 正向提示词写进哪个节点 */
  promptNode?: string
  /** 结果额外复制目录 */
  outputDir?: string
  /** ComfyUI 输出根目录（用于回报文件路径） */
  comfyOutputRoot?: string
  /** 是否由本插件负责显存交接（默认 true） */
  manageVRAM?: boolean
  /** dsh-vram-switcher 读取的 profile JSON */
  vramProfile?: string
  /** vram-switcher 的 data 目录 */
  dataDir?: string
  /** Python 解释器 */
  pythonPath?: string
  /** vram-switcher 守护脚本路径（相对名会从 profile 的 node_modules 解析） */
  daemonPath?: string
  /** 抢占租约秒数 */
  leaseSeconds?: number
  /** 出图超时（秒） */
  imageTimeoutSeconds?: number
  /** ComfyUI 就绪超时（秒） */
  comfyReadyTimeout?: number
  /** 开启本地后是否保活 LLM */
  localSwitchKeepLLMAlive?: boolean
  /** 保活轮询间隔（秒） */
  localWatchdogSeconds?: number
  /** 插件加载时自动开启本地 */
  localSwitchOnLoad?: boolean
  /** 关闭本地时保留 LLM */
  keepLLMRunningOnOff?: boolean
  /** 降级：vram-switcher 不可用时如何自行拉起 ComfyUI */
  comfyStartCommand?: ComfyStartCommand
}

export interface GpuSwapLocalState {
  on: boolean
  since: string | null
  reason: string
  busy: boolean
  last_action: unknown
  last_error: string | null
  llm: { up: boolean; alias?: string | null; n_ctx?: number | null }
  comfyui: { up: boolean; vram_free?: number | null; vram_total?: number | null }
  ports: { llm: number; comfyui: number }
  keep_llm_alive: boolean
}

export interface GpuSwapImageResult {
  ok: boolean
  disabled?: boolean
  prompt: string
  negative?: string
  width: number
  height: number
  steps: number
  seed?: number
  prompt_id?: string
  images?: { node: string; filename: string; path: string; saved_to?: string }[]
  timeline?: Record<string, unknown>
  release?: Record<string, unknown>
  error?: string
}

export declare function apply(ctx: Context, config?: GpuSwapImageConfig): void
