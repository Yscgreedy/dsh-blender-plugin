// virtual-gui addon handshake: wait for the instance, fail fast when it dies (#86).
//
// "ready" from the display provider only means a private desktop and a Blender
// process exist; the start is complete when the addon of that exact instance
// connects to the Gateway. Issue #86: the helper could exit seconds after
// "ready" and the caller still waited the whole 30 s budget with no diagnostics,
// so this module watches the provider while waiting, cuts the wait short when the
// instance is gone, and puts the relayed stdout/stderr tail plus exit code into
// the failure envelope.
import { availabilityFailure } from '../availability.js'
import type { AvailabilityFailure } from '../availability.js'
import { errorMessage } from '../../foundation/json.js'
import type {
  DisplayHealth,
  DisplayInstance,
  DisplayOutputTail,
  DisplayProvider,
} from '../../display/types.js'

const HANDSHAKE_POLL_MS = 100
/** Lines of relayed child output kept in a handshake failure (issue #86). */
const HANDSHAKE_TAIL_LINES = 20

/** Everything the handshake needs from the registry that owns the wait. */
export interface HandshakeWait {
  waitForInstance(instanceId: string, timeoutMs: number): Promise<boolean>
}

export interface HandshakeRequest {
  wait: HandshakeWait
  provider: DisplayProvider
  display: DisplayInstance
  instanceId: string
  /** The caller's whole handshake budget; the waiter owns it, the watch only cuts it. */
  timeoutMs: number
}

interface HandshakeOutcome {
  ready: boolean
  /** Set only when the provider reported the instance dead. */
  health: DisplayHealth | null
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const unref = (timer as unknown as { unref?: () => void }).unref
  if (typeof unref === 'function') unref.call(timer)
}

/**
 * Provider-side evidence for a start that never reached the addon handshake.
 *
 * The provider relays the launched Blender's stdout/stderr and its helper exits
 * with Blender's own exit code, so that tail and code are the only record of why
 * the instance vanished seconds after "ready". A provider that keeps no relay
 * contributes nothing rather than a fabricated empty tail.
 */
function providerEvidence(
  provider: DisplayProvider,
  display: DisplayInstance,
): Record<string, unknown> {
  // Assigned only on the success path: the catch returns, so a throwing output()
  // never leaves an uninitialised value to read.
  let tail: DisplayOutputTail | null
  try {
    tail = provider.output ? provider.output(display) : null
  } catch (error) {
    return { output_error: errorMessage(error) }
  }
  if (!tail) return {}
  return {
    exitCode: tail.exitCode,
    alive_ms: Math.max(0, Date.now() - tail.startedAt),
    stdout_tail: tail.stdout.slice(-HANDSHAKE_TAIL_LINES),
    stderr_tail: tail.stderr.slice(-HANDSHAKE_TAIL_LINES),
  }
}

/**
 * Decode the Windows exit code of a provider-launched Blender (issue #86).
 *
 * 0xC0000142 is the one that reads as "the process was there and then was not":
 * Windows cannot initialise the child on the private desktop, which happens when
 * the helper image and the Blender image carry different integrity labels (a
 * sandboxed tool extracts a Low-labelled install next to a Medium helper).
 */
function exitCodeNote(code: unknown): string {
  const value = Number(code)
  if (!Number.isInteger(value)) return ''
  if (value !== 0xc0000142 && value !== -1073741502) return ''
  return (
    ' (0xC0000142 STATUS_DLL_INIT_FAILED: Windows could not initialise the process on the ' +
    'private desktop — the usual cause is a helper image and a Blender image with different ' +
    'integrity labels, for example a Low-labelled install extracted by a sandboxed tool)'
  )
}

function handshakeFailure(request: HandshakeRequest): AvailabilityFailure {
  return availabilityFailure({
    stage: 'handshake',
    code: 'addon_handshake_timeout',
    rootCause:
      'the spawned Blender did not connect to the Gateway within ' +
      String(request.timeoutMs) +
      'ms (instance ' +
      request.instanceId +
      ')',
    fix:
      'check evidence.stdout_tail / evidence.stderr_tail first: the provider runs the ' +
      'boot script that enables the packaged DSH Blender Bridge, so a tail that stops mid-startup ' +
      'means Blender itself is failing; otherwise install and enable the extension, then retry',
    fallback: {
      kind: 'unavailable',
      summary: 'the provider was stopped; no half instance was left behind',
    },
    evidence: {
      instanceId: request.instanceId,
      display: request.display.display,
      pid: request.display.pid,
      timeoutMs: request.timeoutMs,
      ...providerEvidence(request.provider, request.display),
    },
  })
}

/**
 * The instance died before the addon handshake (issue #86).
 *
 * Same stage as a timeout, separate code: "the provider reported it dead" and "it
 * never showed up" need different fixes, and waiting out the rest of the budget
 * only hides which one happened.
 */
function providerExitedFailure(
  request: HandshakeRequest,
  health: DisplayHealth,
  waitedMs: number,
): AvailabilityFailure {
  const evidence = providerEvidence(request.provider, request.display)
  return availabilityFailure({
    stage: 'handshake',
    code: 'provider_exited',
    rootCause:
      'the display provider reported the instance dead ' +
      String(Math.max(0, Math.round(waitedMs))) +
      'ms into the addon handshake: ' +
      health.detail +
      ' (instance ' +
      request.instanceId +
      ')' +
      exitCodeNote(evidence.exitCode),
    fix:
      'read evidence.stdout_tail (the boot script prints DSH_LAUNCH {...}), ' +
      'evidence.stderr_tail and evidence.exitCode: the helper exits with the Blender exit code, ' +
      'so a non-zero code there is Blender failing, not the Gateway; then retry',
    fallback: {
      kind: 'unavailable',
      summary: 'the provider was stopped; no half instance was left behind',
    },
    evidence: {
      instanceId: request.instanceId,
      display: request.display.display,
      pid: request.display.pid,
      waitedMs,
      exited_before_handshake: true,
      provider_detail: health.detail,
      ...evidence,
    },
  })
}

async function probeHealth(
  provider: DisplayProvider,
  display: DisplayInstance,
): Promise<DisplayHealth> {
  try {
    return await provider.health(display)
  } catch (error) {
    // A probe that throws is not evidence that the instance died.
    return { ok: true, detail: 'health probe failed: ' + errorMessage(error) }
  }
}

/**
 * Watch the provider while the addon handshake is pending (issue #86).
 *
 * Resolves only when the provider reports the instance dead, so the caller fails
 * fast instead of burning the whole budget on a process that is already gone. The
 * waiter keeps owning the timeout: a healthy but slow Blender still gets the full
 * budget. The timer is unref'd and cleared by cancel(), so watching never holds
 * the Gateway open and never outlives the start.
 */
function watchLiveness(
  provider: DisplayProvider,
  display: DisplayInstance,
  timeoutMs: number,
): { dead: Promise<HandshakeOutcome>; cancel: () => void } {
  const deadline = Date.now() + timeoutMs
  let timer: ReturnType<typeof setTimeout> | null = null
  let cancelled = false
  let settle: (outcome: HandshakeOutcome) => void = () => {}
  const dead = new Promise<HandshakeOutcome>((resolve) => {
    settle = resolve
  })
  const cancel = () => {
    cancelled = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  const tick = async () => {
    timer = null
    const health = await probeHealth(provider, display)
    if (cancelled) return
    if (!health.ok) {
      cancel()
      settle({ ready: false, health })
      return
    }
    // Past the budget the waiter reports the timeout; stop probing.
    if (Date.now() >= deadline) return
    timer = setTimeout(tick, HANDSHAKE_POLL_MS)
    unrefTimer(timer)
  }
  timer = setTimeout(tick, HANDSHAKE_POLL_MS)
  unrefTimer(timer)
  return { dead, cancel }
}

/**
 * Wait for the addon handshake of one spawned instance.
 *
 * Returns null when the instance connected, or the three-state failure envelope
 * the caller must return as-is. The provider is watched only while waiting, so a
 * healthy start costs nothing after the handshake lands.
 */
export async function awaitVirtualGuiHandshake(
  request: HandshakeRequest,
): Promise<AvailabilityFailure | null> {
  const startedAt = Date.now()
  const liveness = watchLiveness(request.provider, request.display, request.timeoutMs)
  let outcome: HandshakeOutcome
  try {
    outcome = await Promise.race([
      request.wait
        .waitForInstance(request.instanceId, request.timeoutMs)
        .then((ready) => ({ ready, health: null })),
      liveness.dead,
    ])
  } finally {
    liveness.cancel()
  }
  if (outcome.ready) return null
  if (outcome.health) {
    return providerExitedFailure(request, outcome.health, Date.now() - startedAt)
  }
  return handshakeFailure(request)
}
