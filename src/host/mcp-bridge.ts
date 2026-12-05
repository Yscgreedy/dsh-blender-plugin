/**
 * Host-agnostic MCP adapter bridge.
 *
 * Projects the 6 model `ToolSpec` definitions from `src/tools/registry.ts`
 * into standard MCP tool definitions, provides an in-memory attachment store,
 * executes calls through `invokeToolSpec`, and formats receipts/images within
 * MCP's 1 MiB inline payload budget.
 */
import { randomUUID } from 'node:crypto'
import { PLUGIN_VERSION } from '../constants.js'
import { asArray, asRecord, isRecord } from '../contracts/dynamic.js'
import { legacyToolHint } from '../tools/migration.js'
import { ALL_TOOL_SPECS, findToolSpec } from '../tools/registry.js'
import { pngSize } from '../tools/see/presenter.js'
import { invokeToolSpec, toMcpInputSchema } from '../tools/spec.js'
import type { CallerInfo } from './exec-context.js'

export const DEFAULT_MAX_INLINE_IMAGES = 6
export const DEFAULT_MAX_INLINE_IMAGE_BYTES = 750 * 1024

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpContentBlock =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export interface McpToolResult {
  content: McpContentBlock[]
  isError: boolean
}

export interface SavedMcpImage {
  base64: string
  mediaType: string
  bytes: number
}

export interface McpImageLimits {
  maxImages?: number
  maxInlineBytes?: number
}

export interface McpCallOptions {
  port: number
  caller: CallerInfo
  cwd?: string
  signal?: AbortSignal
  imageLimits?: McpImageLimits
}

/** Build a lightweight `ctx.get('attachments')` implementation backed by an in-memory Map. */
export function createMemoryAttachmentHost(): {
  ctx: { get: (name: string) => unknown }
  savedImages: Map<string, SavedMcpImage>
} {
  const savedImages = new Map<string, SavedMcpImage>()
  const service = {
    imageLimits: { mediaTypes: ['image/png', 'image/jpeg', 'image/webp'] },
    async saveImage(input: { data: Uint8Array; mediaType?: string; name?: string }) {
      const bytes = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data)
      const [width, height] = pngSize(bytes)
      const mediaType = input.mediaType || 'image/png'
      const attachmentId = randomUUID()
      savedImages.set(attachmentId, {
        base64: Buffer.from(bytes).toString('base64'),
        mediaType,
        bytes: bytes.byteLength,
      })
      return {
        attachmentId,
        mediaType,
        bytes: bytes.byteLength,
        width: width || 0,
        height: height || 0,
        name: input.name,
      }
    },
  }
  return {
    ctx: { get: (name: string) => (name === 'attachments' ? service : undefined) },
    savedImages,
  }
}

/** Project the 6 registered `ToolSpec` entries into standard MCP tool definitions. */
export function listModelMcpTools(): McpToolDefinition[] {
  return ALL_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: '[v' + PLUGIN_VERSION + '] ' + spec.description,
    inputSchema: toMcpInputSchema(spec.parameters),
  }))
}

/** Convert a sanitized tool receipt + saved attachment map into an MCP tool result. */
export function toMcpToolResult(
  raw: unknown,
  savedImages: ReadonlyMap<string, SavedMcpImage>,
  limits: McpImageLimits = {},
): McpToolResult {
  const maxImages = limits.maxImages ?? DEFAULT_MAX_INLINE_IMAGES
  const maxInlineBytes = limits.maxInlineBytes ?? DEFAULT_MAX_INLINE_IMAGE_BYTES
  const record = isRecord(raw) ? raw : { text: String(raw ?? '') }
  const content: McpContentBlock[] = []
  if (record.envelope !== undefined) {
    content.push({ type: 'text', text: JSON.stringify(record.envelope) })
  }
  content.push({ type: 'text', text: String(record.text ?? '') })

  const refs: unknown[] = []
  if (record.image !== undefined) refs.push(record.image)
  refs.push(...asArray(record.images))

  let usedBytes = 0
  let attached = 0
  let omitted = 0
  for (const ref of refs) {
    const id = isRecord(ref) && typeof ref.attachmentId === 'string' ? ref.attachmentId : ''
    const entry = id ? savedImages.get(id) : undefined
    if (!entry) continue
    if (attached >= maxImages || usedBytes + entry.base64.length > maxInlineBytes) {
      omitted += 1
      continue
    }
    content.push({ type: 'image', data: entry.base64, mimeType: entry.mediaType })
    usedBytes += entry.base64.length
    attached += 1
  }
  if (omitted > 0) {
    content.push({
      type: 'text',
      text: `[antigravity-mcp] 已省略 ${omitted} 张图片以控制单次工具回执在 1 MiB 上限内。`,
    })
  }
  return { content, isError: Boolean(record.isError) }
}

/** Execute one of the 6 model tools through the shared `ToolSpec` pipeline. */
export async function callModelMcpTool(
  name: string,
  args: unknown,
  opts: McpCallOptions,
): Promise<McpToolResult> {
  const spec = findToolSpec(name)
  if (!spec) {
    const hint = legacyToolHint(name)
    return {
      isError: true,
      content: [{ type: 'text', text: hint ?? `Unknown tool: ${name}` }],
    }
  }
  const { ctx, savedImages } = createMemoryAttachmentHost()
  const exec = {
    agent: {
      id: opts.caller.agentId,
      role: opts.caller.role,
      session: {
        id: opts.caller.dshSessionId,
        cwd: opts.cwd || process.cwd(),
      },
    },
  }
  const raw = await invokeToolSpec(spec, asRecord(args), {
    ctx,
    port: opts.port,
    exec,
    caller: opts.caller,
    signal: opts.signal,
    warnOnSanitize: false,
  })
  return toMcpToolResult(raw, savedImages, opts.imageLimits)
}
