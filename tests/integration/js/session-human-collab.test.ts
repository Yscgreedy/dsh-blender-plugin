/**
 * #27 GUI 集成回归：人改冲突的对象级精度 + 协作锁。
 *
 * 走真实 Gateway 进程 + 假 addon 事件通道（不启动 Blender GUI）：addon 报的
 * human_edit 事件按对象身份落账，写门只在写目标与脏集合真的相交时拦，锁则直接拒。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { startInProcessBackend } from '../../helpers/backend'
import { startFakeWsAddon } from '../../helpers/fake-ws-addon.mjs'

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (closers.length) {
    const close = closers.pop()!
    try {
      await close()
    } catch {
      /* best effort */
    }
  }
})

const main = {
  'x-dsh-host-id': 'host-it',
  'x-dsh-session-id': 'dsh-1',
  'x-dsh-agent-id': 'agent-main',
  'x-dsh-agent-role': 'main',
}

async function setup() {
  const backend = await startInProcessBackend()
  closers.push(() => backend.stop())
  const addon = await startFakeWsAddon({ gatewayPort: backend.port, instanceId: 'inst-1' })
  await addon.ready
  closers.push(() => addon.close())
  const attached = await backend.post('/lease', { action: 'attach' }, main)
  expect(attached.status).toBe(200)
  return { backend, addon, sessionId: String(attached.json.session.id) }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('condition not met before timeout')
}

describe('human collaboration granularity over the live Gateway', () => {
  it('blocks the member object of a collection edit and leaves its siblings writable', async () => {
    const { backend, addon, sessionId } = await setup()
    addon.sendEvent('human_edit', {
      instanceId: 'inst-1',
      objects: [],
      collections: [{ kind: 'collection', name: 'COL_A', revision: 1, objects: ['Cube'] }],
    })
    await waitFor(async () => {
      const who = await backend.get('/who', main)
      return who.json.sessions?.[0]?.humanModified?.collections?.[0]?.name === 'COL_A'
    })
    const blocked = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Cube', sessionId },
      main,
    )
    expect(blocked.status).toBe(409)
    expect(blocked.json.code).toBe('human_modified')
    expect(String(blocked.json.root_cause)).toContain('COL_A')
    const sibling = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Sphere', sessionId },
      main,
    )
    expect(sibling.status).toBe(200)
  })

  it('ignores an observation-only batch so a view change never blocks a write', async () => {
    const { backend, addon, sessionId } = await setup()
    // 同一通道按序处理：观察态先到，实质改动后到 —— 用后者的落账证明前者已被消费。
    addon.sendEvent('human_edit', {
      instanceId: 'inst-1',
      objects: [],
      views: [
        {
          kind: 'object',
          name: 'Cube',
          evidence: { decision: 'view', view_signals: ['hide_render'] },
        },
      ],
      collections: [],
    })
    addon.sendEvent('human_edit', {
      instanceId: 'inst-1',
      objects: [{ kind: 'object', name: 'Sphere', revision: 2 }],
      collections: [],
    })
    await waitFor(async () => {
      const who = await backend.get('/who', main)
      return who.json.sessions?.[0]?.humanModified?.objects?.[0]?.name === 'Sphere'
    })
    const who = await backend.get('/who', main)
    expect(who.json.sessions?.[0]?.humanModified?.objects).toEqual([
      { name: 'Sphere', revision: 2 },
    ])
    const viewOnly = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Cube', sessionId },
      main,
    )
    expect(viewOnly.status).toBe(200)
    const touched = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Sphere', sessionId },
      main,
    )
    expect(touched.status).toBe(409)
    expect(touched.json.code).toBe('human_modified')
  })

  it('promotes a mislabelled observation when its evidence still carries a data flag', async () => {
    const { backend, addon, sessionId } = await setup()
    // addon 把一条带 is_updated_geometry 的记录塞进 views：Gateway 必须复核并升格。
    addon.sendEvent('human_edit', {
      instanceId: 'inst-1',
      objects: [],
      collections: [],
      views: [
        {
          kind: 'object',
          name: 'Cube',
          evidence: { decision: 'view', data_flags: ['is_updated_geometry'], view_signals: [] },
        },
      ],
    })
    await waitFor(async () => {
      const who = await backend.get('/who', main)
      return who.json.sessions?.[0]?.humanModified?.objects?.[0]?.name === 'Cube'
    })
    const blocked = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Cube', sessionId },
      main,
    )
    expect(blocked.status).toBe(409)
    expect(blocked.json.code).toBe('human_modified')
  })

  it('keeps an agent-window observation visible without blocking the write', async () => {
    const { backend, addon, sessionId } = await setup()
    addon.sendEvent('human_edit', {
      instanceId: 'inst-1',
      objects: [
        {
          kind: 'object',
          name: 'Cube',
          origin: 'agent_window',
          approximate: true,
          evidence: { decision: 'data', data_flags: ['is_updated_geometry'] },
        },
      ],
      collections: [],
    })
    await waitFor(async () => {
      const who = await backend.get('/who', main)
      return who.json.sessions?.[0]?.humanObserved?.items?.[0]?.name === 'Cube'
    })
    const allowed = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Cube', sessionId },
      main,
    )
    expect(allowed.status).toBe(200)
  })

  it('lets the human panel create a lock the agent cannot release', async () => {
    const { backend, sessionId } = await setup()
    // 面板路径没有 DSH 身份头：人类是窗口的主人，agent 拆不掉他建的锁。
    const human = await backend.get('/lease?action=lock&scopes=object:Cube&note=panel+lock')
    expect(human.status).toBe(200)
    expect((human.json.locked as Array<Record<string, unknown>>)[0].origin).toBe('human')
    const blocked = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Cube', sessionId },
      main,
    )
    expect(blocked.status).toBe(409)
    expect(blocked.json.code).toBe('human_locked')
    const denied = await backend.post(
      '/lease',
      { action: 'unlock', sessionId, scopes: ['object:Cube'] },
      main,
    )
    expect(denied.status).toBe(409)
    expect(denied.json.code).toBe('human_action_required')
    const released = await backend.get('/lease?action=unlock&scopes=object:Cube')
    expect(released.status).toBe(200)
    expect(released.json.released).toBe(1)
  })

  it('refuses a locked object, keeps the rest writable, and releases on unlock', async () => {
    const { backend, sessionId } = await setup()
    const locked = await backend.post(
      '/lease',
      { action: 'lock', sessionId, scopes: ['object:Cube'], note: 'human is refining the cube' },
      main,
    )
    expect(locked.status).toBe(200)
    expect(locked.json.locked).toEqual([
      {
        kind: 'object',
        name: 'Cube',
        at: expect.any(Number),
        note: 'human is refining the cube',
        origin: 'agent',
      },
    ])
    const blocked = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Cube', sessionId },
      main,
    )
    expect(blocked.status).toBe(409)
    expect(blocked.json.code).toBe('human_locked')
    const other = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Sphere', sessionId },
      main,
    )
    expect(other.status).toBe(200)
    const released = await backend.post(
      '/lease',
      { action: 'unlock', sessionId, scopes: ['object:Cube'] },
      main,
    )
    expect(released.status).toBe(200)
    expect(released.json.released).toBe(1)
    const allowed = await backend.post(
      '/act',
      { code: 'print(1)', write_scope: 'object:Cube', sessionId },
      main,
    )
    expect(allowed.status).toBe(200)
  })
})
