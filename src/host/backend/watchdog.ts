/**
 * Shared Gateway bootstrap & 15 s watchdog lifecycle.
 *
 * Used by both the DSH Cordis lifecycle (`src/plugin-lifecycle.ts`) and the
 * standalone MCP server (`antigravity/mcp-server.mjs`) so probe cadence,
 * 2-miss stale cleanup, and bounded auto-restart never diverge.
 */
import { refreshHostManifest } from './host-manifest.js'
import {
  ensureBackend,
  isPaused,
  killBackendByCmd,
  killChildHandle,
  probe,
  setGatewayConsentMode,
  sleep,
} from './index.js'
import {
  canRestartGateway,
  noteGatewayRestartFailure,
  noteGatewayRestartSuccess,
} from './restart.js'

export interface GatewayBootstrapOptions {
  autoStart?: boolean
  refreshManifest?: boolean
  onSettled?: () => Promise<unknown> | unknown
}

export interface GatewayWatchdogOptions {
  intervalMs?: number
  unrefTimer?: boolean
  ownChildOnly?: boolean
}

export interface GatewayLifecycleOptions {
  port: number
  autoStart?: boolean
  consentMode?: string
  refreshManifest?: boolean
  unrefTimer?: boolean
  ownChildOnly?: boolean
}

async function killStaleBackend(port: number): Promise<void> {
  try {
    killBackendByCmd(port, 'SIGTERM')
  } catch {
    /* ignore */
  }
  await sleep(1200)
  try {
    killBackendByCmd(port, 'SIGKILL')
  } catch {
    /* ignore */
  }
}

/** Refresh host manifest (optional) and asynchronously ensure the Gateway backend is running. */
export function startGatewayBootstrap(port: number, opts: GatewayBootstrapOptions = {}): void {
  if (opts.refreshManifest) {
    try {
      refreshHostManifest()
    } catch {
      /* manifest failure degrades gracefully */
    }
  }
  const autoStart = opts.autoStart ?? true
  void (async () => {
    if (autoStart && !isPaused()) {
      if (await ensureBackend(port)) noteGatewayRestartSuccess()
      else noteGatewayRestartFailure()
    }
    if (opts.onSettled) {
      try {
        await opts.onSettled()
      } catch {
        /* settle failure must not affect backend availability */
      }
    }
  })()
}

/** Start the 15 s Gateway health probe and 2-miss auto-restart watchdog; returns a disposer. */
export function startGatewayWatchdog(port: number, opts: GatewayWatchdogOptions = {}): () => void {
  const intervalMs = opts.intervalMs ?? 15000
  let probeMisses = 0
  const wd = setInterval(() => {
    void (async () => {
      try {
        if (isPaused()) return
        if (await probe(port)) {
          probeMisses = 0
          noteGatewayRestartSuccess()
          return
        }
        probeMisses += 1
        if (probeMisses >= 2) {
          probeMisses = 0
          if (opts.ownChildOnly) killChildHandle()
          else await killStaleBackend(port)
        }
        if (!canRestartGateway()) return
        if (await ensureBackend(port)) noteGatewayRestartSuccess()
        else noteGatewayRestartFailure()
      } catch {
        /* watchdog failure stays silent until next tick */
      }
    })()
  }, intervalMs)
  if (opts.unrefTimer) wd.unref()
  return () => clearInterval(wd)
}

/** Combined bootstrap + watchdog + child-handle cleanup for standalone MCP hosts. */
export function createGatewayLifecycle(opts: GatewayLifecycleOptions): { stop(): void } {
  if (opts.consentMode !== undefined) {
    setGatewayConsentMode(opts.consentMode)
  }
  startGatewayBootstrap(opts.port, {
    autoStart: opts.autoStart ?? true,
    refreshManifest: opts.refreshManifest ?? true,
  })
  const stopWatchdog = startGatewayWatchdog(opts.port, {
    unrefTimer: opts.unrefTimer ?? true,
    ownChildOnly: opts.ownChildOnly,
  })
  let stopped = false
  return {
    stop() {
      if (stopped) return
      stopped = true
      stopWatchdog()
      try {
        killChildHandle()
      } catch {
        /* ignore */
      }
    },
  }
}
