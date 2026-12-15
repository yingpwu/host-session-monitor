// 用 Orca 传给 worker 的那个 orca 对象跑 activate(orca)，下面垫一个 mock 宿主。
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { buildSnapshot, hostLabel, locateCli, parseAliases } from './worker'

const workspaces = [
  {
    id: 'local-1',
    kind: 'folder' as const,
    name: 'orca维护',
    path: '/home/dev/.orca/bots/orca',
    branch: 'main',
    hostId: 'local',
    status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 1 }
  }
]

const agents = [
  {
    terminalId: 'term-a',
    title: 'orca维护',
    agent: 'doubao',
    state: 'working' as const,
    stateStartedAt: 1_000,
    sessionId: 'sess-a',
    task: null
  },
  {
    terminalId: 'term-b',
    title: '回归测试',
    agent: 'claude',
    state: 'blocked' as const,
    stateStartedAt: 2_000,
    sessionId: 'sess-b',
    task: null
  },
  {
    terminalId: 'term-c',
    title: '已经跑完的',
    agent: 'codex',
    state: 'done' as const,
    stateStartedAt: 3_000,
    sessionId: 'sess-c',
    task: null
  }
]

function hostOptions() {
  return {
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'workspace.list': { workspaces, truncated: false },
      'agents.list': { agents },
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true },
      'settings.get': { settings: {} },
      'notifications.show': {}
    }
  }
}

test('buildSnapshot 只算进行中的会话，按主机分组，本机排第一', () => {
  const snapshot = buildSnapshot({
    workspaces: [
      ...workspaces,
      {
        id: 'remote-1',
        kind: 'worktree' as const,
        name: '任务队列',
        path: '/home/dev/tasks',
        branch: 'feature/queue',
        hostId: 'runtime:a00cbfe0-5cb3-49b0-b921-a666b067d8b9',
        status: { state: 'working', unread: false, terminalCount: 2, lastActivityAt: 1 }
      }
    ],
    agentsByWorkspace: new Map([
      ['local-1', agents],
      [
        'remote-1',
        [
          {
            terminalId: 'term-z',
            title: '远程会话',
            agent: 'kimi',
            state: 'waiting' as const,
            stateStartedAt: 4_000,
            sessionId: 'sess-z',
            task: null
          }
        ]
      ]
    ]),
    aliases: new Map(),
    environmentNames: new Map([['a00cbfe0-5cb3-49b0-b921-a666b067d8b9', '10.10.10.33']]),
    truncated: false,
    now: 10_000
  })

  assert.deepEqual(
    snapshot.groups.map((group) => [group.hostId, group.label, group.sessions.length]),
    [
      ['local', '本机', 2],
      ['runtime:a00cbfe0-5cb3-49b0-b921-a666b067d8b9', '10.10.10.33', 1]
    ]
  )
  // done 的不算，blocked 算进行中也要计数到"等人"。
  assert.equal(snapshot.total, 3)
  assert.equal(snapshot.attention, 2)
  assert.deepEqual(
    snapshot.groups[0].sessions.map((row) => row.title),
    ['回归测试', 'orca维护']
  )
})

test('hostLabel 认别名、环境名，最后才退回 id', () => {
  const aliases = parseAliases('ssh-1795065428504-5ldgbt=debian12\n# 注释行\n坏行')
  assert.equal(hostLabel('local', aliases, new Map()), '本机')
  assert.equal(hostLabel('ssh:1795065428504-5ldgbt', aliases, new Map()), 'debian12')
  assert.equal(hostLabel('runtime:abc', new Map(), new Map([['abc', '10.10.11.101']])), '10.10.11.101')
  assert.equal(hostLabel('ssh:1795065428504-9zzz11', new Map(), new Map()), '9zzz11')
})

test('locateCli 从可执行文件推 CLI 入口', () => {
  const hit = locateCli('/opt/Orca/orca-ide', (file) =>
    file === '/opt/Orca/resources/app.asar.unpacked/out/cli/index.js'
  )
  assert.deepEqual(hit, { bin: '/opt/Orca/orca-ide', entry: '/opt/Orca/resources/app.asar.unpacked/out/cli/index.js' })
  assert.equal(locateCli('/opt/Orca/orca-ide', () => false), null)
})

test('状态栏按时报到总数，点会话能聚焦终端', async () => {
  const host = mockHost(hostOptions())
  const worker = await mountWorker(main, {
    host,
    events: ['agent.status.changed'],
    commands: [
      'sessions.open',
      'sessions.open.host1',
      'sessions.open.host2',
      'sessions.open.host3',
      'sessions.open.host4',
      'sessions.open.host5',
      'sessions.open.host6',
      'sessions.open.host7',
      'sessions.refresh'
    ]
  })

  const answer = await worker.request('sessions.snapshot')
  assert.equal(answer.snapshot?.total, 2)
  assert.equal(answer.focusHost, '')

  const updates = host
    .callsOf('statusBar.update')
    .map((params) => params as { id: string; text?: string; visible?: boolean })
  const total = updates.find((update) => update.id === 'total')
  assert.equal(total?.text, '进行中 2')
  const firstHost = updates.find((update) => update.id === 'host-1')
  assert.equal(firstHost?.text, '本机 2')
  // 没占到槽位的主机项要藏起来。
  assert.equal(updates.find((update) => update.id === 'host-2')?.visible, false)

  const focused = await worker.request('session.focus', { terminalId: 'term-a', workspaceId: 'local-1' })
  assert.deepEqual(focused, { focused: true, via: 'terminal' })
  assert.deepEqual(host.callsOf('terminal.focus').at(-1), { terminalId: 'term-a' })

  // 没有 terminalId 时退回打开工作区。
  const viaWorkspace = await worker.request('session.focus', { terminalId: null, workspaceId: 'local-1' })
  assert.deepEqual(viaWorkspace, { focused: true, via: 'workspace' })

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})