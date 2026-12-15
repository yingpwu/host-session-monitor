// `orca plugin test .` 在 Node 里用同一套运行时和检查跑这个文件。
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Snapshot } from './protocol'

const snapshot: Snapshot = {
  at: 10_000,
  total: 3,
  attention: 1,
  truncated: false,
  groups: [
    {
      hostId: 'local',
      label: '本机',
      working: 1,
      attention: 1,
      sessions: [
        {
          key: 'term-a',
          terminalId: 'term-a',
          title: 'orca维护',
          agent: 'doubao',
          state: 'working',
          stateStartedAt: 1_000,
          workspaceId: 'local-1',
          workspaceName: 'orca维护',
          branch: 'main',
          hostId: 'local',
          task: null
        },
        {
          key: 'term-b',
          terminalId: 'term-b',
          title: '回归测试',
          agent: 'claude',
          state: 'blocked',
          stateStartedAt: 2_000,
          workspaceId: 'local-1',
          workspaceName: 'orca维护',
          branch: 'main',
          hostId: 'local',
          task: null
        }
      ]
    },
    {
      hostId: 'runtime:abc',
      label: '10.10.11.101',
      working: 1,
      attention: 0,
      sessions: [
        {
          key: 'term-c',
          terminalId: 'term-c',
          title: '集群巡检',
          agent: 'kimi',
          state: 'working',
          stateStartedAt: 3_000,
          workspaceId: 'remote-1',
          workspaceName: '巡检',
          branch: 'main',
          hostId: 'runtime:abc',
          task: null
        }
      ]
    }
  ]
}

function host(withSnapshot: Snapshot) {
  return mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'storage:own', 'settings:own'],
    requests: {
      'sessions.snapshot': { snapshot: withSnapshot, focusHost: '' },
      'sessions.refresh': { snapshot: withSnapshot, focusHost: '' },
      'session.focus': { focused: true, via: 'terminal' }
    }
  })
}

test('按主机列出会话，点标题就跳过去', async () => {
  const mounted = await mount(panel, { host: host(snapshot) })
  await mounted.settled()

  // 两台主机各一组，组里三个会话。
  assert.equal(mounted.findAll({ type: 'ListItem' }).length, 3)
  assert.ok(mounted.find({ label: /orca维护/ }), '应列出本机的会话标题')
  assert.ok(mounted.find({ label: /集群巡检/ }), '应列出远程主机的会话标题')

  await mounted.press(mounted.find({ label: /集群巡检/ })!)
  assert.deepEqual(mounted.refusals, [])

  // 从状态栏点了某台主机：面板收到 focusHost 后只留那一台。
  mounted.post('sessions.changed', { snapshot, focusHost: 'local' })
  await mounted.settled()
  assert.equal(mounted.find({ label: /集群巡检/ }), null)
  assert.ok(mounted.find({ label: /orca维护/ }))
  assert.equal(mounted.findAll({ type: 'ListItem' }).length, 2)

  assert.deepEqual(mounted.errors, [])
  mounted.unmount()
})

test('没有进行中的会话时给空状态', async () => {
  const empty: Snapshot = { at: 10_000, total: 0, attention: 0, truncated: false, groups: [] }
  const mounted = await mount(panel, { host: host(empty) })
  await mounted.settled()
  assert.ok(mounted.find({ text: /没有进行中的会话/ }), '应给空状态')
  assert.equal(mounted.findAll({ type: 'ListItem' }).length, 0)
  assert.deepEqual(mounted.refusals, [])
  mounted.unmount()
})
