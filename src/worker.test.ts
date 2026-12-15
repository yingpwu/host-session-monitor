// 用 Orca 传给 worker 的那个 orca 对象跑 activate(orca)，下面垫一个 mock 宿主。
// 环境清单指向一个不存在的目录，免得测试读到这台机器真正连着的主机。
process.env.ORCA_USER_DATA_PATH = '/tmp/host-session-monitor-test/no-orca-data'

import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import {
  buildSnapshot,
  buildStatusItems,
  buildTooltip,
  formatElapsed,
  hostLabel,
  locateCli,
  parseAliases,
  parseHostTones
} from './worker'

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
  assert.equal(total?.text, '进行中: 2')
  const firstHost = updates.find((update) => update.id === 'host-1')
  assert.equal(firstHost?.text, '本机: 2')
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
function sampleSnapshot() {
  return buildSnapshot({
    workspaces: [
      ...workspaces,
      {
        id: 'remote-1',
        kind: 'worktree' as const,
        name: '任务队列',
        path: '/home/dev/tasks',
        branch: 'feature/queue',
        hostId: 'runtime:abc',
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
            state: 'working' as const,
            stateStartedAt: 4_000,
            sessionId: 'sess-z',
            task: null
          }
        ]
      ]
    ]),
    aliases: new Map(),
    environmentNames: new Map([['abc', '10.10.11.101']]),
    truncated: false,
    now: 10_000
  })
}

test('状态栏用「主机名: 数量」，并按三档颜色取色', () => {
  const snapshot = sampleSnapshot()
  const items = buildStatusItems(snapshot, { running: 'success', attention: 'danger', idle: 'neutral' })
  assert.deepEqual(
    items.slice(0, 3).map((item) => [item.id, item.text]),
    [
      ['total', '进行中: 3'],
      ['host-1', '本机: 2'],
      ['host-2', '10.10.11.101: 1']
    ]
  )
  // 有人等人处理时，总数项用第二档颜色；主机项跟着自己的会话状态走。
  assert.equal(items[0].tone, 'danger')
  assert.equal(items[1].tone, 'danger')
  assert.equal(items[2].tone, 'success')
})

test('悬浮提示按主机分组列出会话标题与状态', () => {
  const snapshot = sampleSnapshot()
  const all = buildTooltip(snapshot)
  const lines = all.split('\n')
  assert.equal(lines[0], '进行中 3 个（1 个等人处理）')
  assert.ok(lines.includes('本机: 2'), '要带上主机名和数量')
  assert.ok(lines.some((line) => line.includes('orca维护 · 在跑 不到 1 分钟')), '要带标题、状态与时长')
  assert.ok(lines.some((line) => line.includes('远程会话 · 在跑')))
  assert.equal(lines.at(-1), '点击打开会话列表')

  const onlyRemote = buildTooltip(snapshot, 'runtime:abc')
  assert.equal(onlyRemote.split('\n')[0], '10.10.11.101: 1 个进行中')
  assert.ok(!onlyRemote.includes('orca维护'), '单主机的提示不该串到别的主机')
})

test('formatElapsed 按分钟取整，超过一小时给小时加分钟', () => {
  assert.equal(formatElapsed(59_000), '不到 1 分钟')
  assert.equal(formatElapsed(5 * 60_000), '5 分钟')
  assert.equal(formatElapsed(2 * 3_600_000 + 7 * 60_000), '2 小时 7 分')
  assert.equal(formatElapsed(3_600_000), '1 小时')
})

test('连着的主机就算没有会话也要占一格：名称: 0', () => {
  const snapshot = buildSnapshot({
    workspaces,
    agentsByWorkspace: new Map([['local-1', agents]]),
    aliases: new Map(),
    environmentNames: new Map([['abc', '10.10.11.101']]),
    knownHostIds: ['local', 'runtime:abc', 'runtime:def'],
    truncated: false,
    now: 10_000
  })

  assert.deepEqual(
    snapshot.groups.map((group) => [group.label, group.sessions.length]),
    [
      ['本机', 2],
      ['10.10.11.101', 0],
      ['def', 0]
    ]
  )
  const items = buildStatusItems(snapshot, { running: 'success', attention: 'warning', idle: 'neutral' })
  assert.deepEqual(
    items.slice(0, 4).map((item) => [item.id, item.text, item.visible, item.tone]),
    [
      ['total', '进行中: 2', true, 'warning'],
      ['host-1', '本机: 2', true, 'warning'],
      ['host-2', '10.10.11.101: 0', true, 'neutral'],
      ['host-3', 'def: 0', true, 'neutral']
    ]
  )
  const hover = buildTooltip(snapshot)
  assert.ok(hover.includes('10.10.11.101: 0'), '没会话的主机也要出现在悬停清单里')
})

test('单台主机的颜色可以自己定，优先于状态色', () => {
  const snapshot = buildSnapshot({
    workspaces,
    agentsByWorkspace: new Map([['local-1', agents]]),
    aliases: new Map(),
    environmentNames: new Map([['abc', '10.10.11.101']]),
    knownHostIds: ['local', 'runtime:abc'],
    truncated: false,
    now: 10_000
  })
  const tones = { running: 'success', attention: 'warning', idle: 'neutral' } as const
  const perHost = parseHostTones('本机=橙\n# 注释\n10.10.11.101=绿\n坏行\nruntime:zzz=紫')
  assert.deepEqual([...perHost.entries()], [
    ['本机', 'warning'],
    ['10.10.11.101', 'success']
  ])

  const items = buildStatusItems(snapshot, tones, perHost)
  assert.deepEqual(
    items.slice(0, 3).map((item) => [item.id, item.text, item.tone]),
    [
      ['total', '进行中: 2', 'warning'],
      ['host-1', '本机: 2', 'warning'],
      ['host-2', '10.10.11.101: 0', 'success']
    ]
  )

  // 英文色名与 hostId 也认，runtime: 前缀可省。
  assert.deepEqual([...parseHostTones('local=红\nabc=danger').entries()], [
    ['local', 'danger'],
    ['abc', 'danger']
  ])
})
