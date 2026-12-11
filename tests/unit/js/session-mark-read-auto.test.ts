/**
 * #87 mark_read must resolve the active session itself.
 *
 * Field (Case 07): `blender_session(action="mark_read", target="gui")` answered
 * `invalid_params` and forced callers to pass an explicit `session_id`, even
 * though mark_read is an agent action whose session the Gateway resolves from
 * the caller identity (the same rule presence / grants / heartbeat / detach /
 * locks already use). The extra id was pure friction: a wrong id silently
 * cleared nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type PostBody = Record<string, unknown>

const h = vi.hoisted(() => ({
  posts: [] as Array<{ path: string; body: PostBody }>,
  reply: null as null | PostBody,
}))

vi.mock('../../../src/host/backend/index.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, ensureBackend: async () => true }
})

vi.mock('../../../src/host/http.js', () => ({
  backendPost: vi.fn(async (_port: number, path: string, body: PostBody) => {
    h.posts.push({ path, body })
    return h.reply ?? { ok: true }
  }),
  backendJson: vi.fn(async () => ({ ok: true })),
  jsonPayload: (v: unknown) => v,
}))

import { executeSession } from '../../../src/tools/session/execute.js'

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}

const failureCode = (value: unknown): string =>
  String(record(record(record(value).envelope).error).code || '')

beforeEach(() => {
  h.posts.length = 0
  h.reply = null
})

describe('#87 mark_read resolves the active session by target', () => {
  it('does not demand a session_id when target=gui', async () => {
    h.reply = { ok: true, cleared: 2, sessionId: 'user-gui:inst-1' }
    const out = await executeSession(
      39877,
      { action: 'mark_read', target: 'gui' },
      undefined,
      undefined,
    )

    expect(failureCode(out)).toBe('')
    expect(h.posts).toHaveLength(1)
    expect(h.posts[0]?.path).toBe('/lease')
    expect(h.posts[0]?.body.action).toBe('mark_read')
    // The Gateway resolves the caller's session: no id is invented host-side.
    expect(h.posts[0]?.body.sessionId).toBeUndefined()
    expect(record(out).text).toContain('mark_read')
  })

  it('still forwards an explicit session_id and scopes', async () => {
    h.reply = { ok: true, cleared: 1, sessionId: 'user-gui:inst-1' }
    await executeSession(
      39877,
      {
        action: 'mark_read',
        target: 'gui',
        session_id: 'user-gui:inst-1',
        scopes: ['object:Cube'],
      },
      undefined,
      undefined,
    )

    expect(h.posts[0]?.body.sessionId).toBe('user-gui:inst-1')
    expect(h.posts[0]?.body.scopes).toEqual(['object:Cube'])
  })

  it('keeps the Gateway refusal instead of masking it as invalid_params', async () => {
    h.reply = {
      ok: false,
      code: 'session_in_use',
      root_cause: 'another DSH session owns this GUI session',
      fix: 'ask the owner to release it',
    }
    const out = await executeSession(
      39877,
      { action: 'mark_read', target: 'gui' },
      undefined,
      undefined,
    )

    expect(failureCode(out)).toBe('session_in_use')
    expect(h.posts).toHaveLength(1)
  })
})
