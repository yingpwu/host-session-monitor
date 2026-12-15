// 用 Orca 传给 worker 的那个 orca 对象跑 activate(orca)，下面垫一个 mock 宿主。
// 数据全部来自 Orca CLI，所以这里把 CLI 那一层换成假的，不真的去起进程。
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import {
  buildSnapshot,
  buildStatusItems,
  buildTooltip,
  formatElapsed,
  hostLabel,
  hostsFromList,
  locateCli,
  parseAliases,
  parseHostScope,
  parseHostTones,
  setCliRunner,
  workspaceIdOf
} from './worker'

const COMMANDS = [
  'sessions.open',
  ...Array.from({ length: 7 }, (_, i) => `sessions.open.host${i + 1}`),
  'sessions.refresh'
]

const REMOTE_A = 'runtime:303796c1-33a2-4301-ad47-3f64e8fdde1b'
const REMOTE_B = 'runtime:4d3f7e57-1472-4e85-b4f1-b3e90254055c'

const localAgents = [
  {
    orcaSessionId: 'sess-a',
    kind: 'chat',
    agent: 'kimi',
    state: 'working' as const,
    worktreeId: 'folder:4c361862-9a05-4363-b34a-79f53cc139e7',
    workspace: 'orca维护',
    title: 'orca维护',
    updatedAt: 9_000
  },
  {
    orcaSessionId: 'sess-b',
    kind: 'terminal',
    agent: 'claude',
    state: 'blocked' as const,
    worktreeId: '4f46da3e-7857-4a30-9a42-6f26096c1119::/home/user/tasks',
    workspace: '任务队列',
    title: '回归测试',
    updatedAt: 8_000
  },
  {
    orcaSessionId: 'sess-c',
    kind: 'terminal',
    agent: 'codex',
    state: 'done' as const,
    worktreeId: '4f46da3e-7857-4a30-9a42-6f26096c1119::/home/user/old',
    workspace: '老任务',
    title: '已经跑完的',
    updatedAt: 7_000
  }
]

const remoteAgents = [
  {
    orcaSessionId: 'sess-z',
    kind: 'chat',
    agent: 'kimi',
    state: 'working' as const,
    worktreeId: 'folder:63ceb975-da5b-4fc5-9f7b-dee687c2f036',
    workspace: 'esp',
    title: '远程会话',
    updatedAt: 9_500
  }
]

/** 假 CLI：按 --environment 决定回哪台机器的数据，顺带记一下被调过什么。 */
function fakeCli(options: { fail?: string } = {}) {
  const calls: string[][] = []
  const runner = async (args: string[]): Promise<string> => {
    calls.push(args)
    const selectorAt = args.indexOf('--environment')
    const selector = selectorAt >= 0 ? args[selectorAt + 1] : null
    if (args[0] === 'host') {
      return JSON.stringify({
        ok: true,
        result: {
          hosts: [
            { kind: 'local', name: 'this machine', id: 'local', selector: '--host local', machineName: 'devbox', platform: 'linux' },
            { kind: 'ssh', name: 'debian12', id: 'ssh-1795065428504-5ldgbt', selector: '--host ssh:ssh-1795065428504-5ldgbt', connected: false },
            {
              kind: 'environment',
              name: '192.168.1.31',
              id: '303796c1-33a2-4301-ad47-3f64e8fdde1b',
              selector: '--environment 192.168.1.31'
            },
            {
              kind: 'environment',
              name: '192.168.1.32',
              id: '4d3f7e57-1472-4e85-b4f1-b3e90254055c',
              selector: '--environment 192.168.1.32'
            }
          ]
        }
      })
    }
    if (args[0] === 'environment') {
      return JSON.stringify({
        ok: true,
        result: {
          environments: [
            { id: '303796c1-33a2-4301-ad47-3f64e8fdde1b', name: '192.168.1.31' },
            { id: '4d3f7e57-1472-4e85-b4f1-b3e90254055c', name: '192.168.1.32' }
          ]
        }
      })
    }
    if (selector && selector === options.fail) {
      return JSON.stringify({ ok: false, error: { code: 'unreachable', message: '连不上' } })
    }
    if (selector === '192.168.1.31') {
      return JSON.stringify({ ok: true, result: { agents: remoteAgents, truncated: false } })
    }
    if (selector === '192.168.1.32') {
      return JSON.stringify({ ok: true, result: { agents: [], truncated: false } })
    }
    // 本机：顺带点名还连着哪些主机。
    return JSON.stringify({
      ok: true,
      result: {
        agents: localAgents,
        truncated: false,
        hostScope: {
          hostIds: ['local'],
          omittedHostIds: [REMOTE_A, REMOTE_B],
          omittedHostSelectors: [
            { hostId: REMOTE_A, selector: '--environment 192.168.1.31' },
            { hostId: REMOTE_B, selector: '--environment 192.168.1.32' }
          ]
        }
      }
    })
  }
  return { runner, calls }
}

function hostOptions() {
  return {
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'storage:own', 'settings:own', 'notifications:show'],
    results: {
      'agents.list': {
        agents: [
          {
            terminalId: 'term-a',
            title: 'orca维护',
            agent: 'kimi',
            state: 'working',
            stateStartedAt: 9_000,
            sessionId: 'sess-a',
            task: null
          }
        ]
      },
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true },
      'settings.get': { settings: {} },
      'notifications.show': {}
    }
  }
}

test('buildSnapshot 按主机分组列出全部会话，本机排第一', () => {
  const snapshot = buildSnapshot({
    hosts: [
      { hostId: 'local', selector: null, agents: localAgents, online: true },
      { hostId: REMOTE_A, selector: '192.168.1.31', agents: remoteAgents, online: true },
      { hostId: REMOTE_B, selector: '192.168.1.32', agents: [], online: true }
    ],
    aliases: new Map(),
    environmentNames: new Map([['303796c1-33a2-4301-ad47-3f64e8fdde1b', '192.168.1.31']]),
    now: 10_000
  })

  assert.deepEqual(
    snapshot.groups.map((group) => [group.hostId, group.label, group.sessions.length]),
    [
      ['local', '本机', 3],
      [REMOTE_A, '192.168.1.31', 1],
      [REMOTE_B, '192.168.1.32', 0]
    ]
  )
  // 全部会话都列出来，但只有 working / blocked / waiting 算进行中；blocked 同时计入「等人」。
  assert.equal(snapshot.total, 4)
  assert.equal(snapshot.active, 3)
  assert.equal(snapshot.attention, 1)
  assert.equal(snapshot.partial, false)
  // 等人 → 在跑 → 已结束，已结束的排在后面。
  assert.deepEqual(
    snapshot.groups[0].sessions.map((row) => row.title),
    ['回归测试', 'orca维护', '已经跑完的']
  )
})

test('连不上的主机保留上一轮会话，并标记 partial', () => {
  const snapshot = buildSnapshot({
    hosts: [
      { hostId: 'local', selector: null, agents: localAgents, online: true },
      { hostId: REMOTE_A, selector: '192.168.1.31', agents: remoteAgents, online: false }
    ],
    aliases: new Map(),
    environmentNames: new Map(),
    now: 10_000
  })
  assert.equal(snapshot.partial, true)
  assert.equal(snapshot.groups[1].online, false)
  assert.equal(snapshot.groups[1].sessions.length, 1)
  const items = buildStatusItems(snapshot, { running: 'success', attention: 'warning', idle: 'neutral' })
  assert.equal(items[2].text, '192.168.1.31: 连不上')
})

test('hostLabel 认别名、环境名、连接地址，最后才退回 id', () => {
  const aliases = parseAliases('ssh-1795065428504-5ldgbt=debian12\n# 注释行\n坏行')
  assert.equal(hostLabel('local', aliases, new Map()), '本机')
  assert.equal(hostLabel('ssh:1795065428504-5ldgbt', aliases, new Map()), 'debian12')
  assert.equal(hostLabel(REMOTE_A, new Map(), new Map([['303796c1-33a2-4301-ad47-3f64e8fdde1b', '101机']])), '101机')
  assert.equal(hostLabel(REMOTE_A, new Map(), new Map(), '192.168.1.31'), '192.168.1.31')
  assert.equal(hostLabel('ssh:1795065428504-9zzz11', new Map(), new Map()), '9zzz11')
  assert.equal(
    hostLabel(REMOTE_A, parseAliases('303796c1-33a2-4301-ad47-3f64e8fdde1b=构建机'), new Map(), '192.168.1.31'),
    '构建机'
  )
})

test('面板里改过的名字优先于别名和环境名', () => {
  const renames = new Map([
    ['local', '我的 Windows'],
    [REMOTE_A, '构建机']
  ])
  assert.equal(hostLabel('local', new Map(), new Map(), null, renames), '我的 Windows')
  assert.equal(hostLabel(REMOTE_A, parseAliases('303796c1-33a2-4301-ad47-3f64e8fdde1b=旧别名'), new Map(), null, renames), '构建机')
  // 没改过的主机照旧走别名 / 环境名。
  assert.equal(
    hostLabel(REMOTE_B, new Map(), new Map([[REMOTE_B.replace('runtime:', ''), '102']]), null, renames),
    '102'
  )
})

test('hostsFromList 只留本机与已配对的远程 Orca，跳过 SSH 主机', () => {
  const targets = hostsFromList([
    { kind: 'local', id: 'local', selector: '--host local', machineName: 'winbox', platform: 'win32' },
    { kind: 'ssh', id: 'ssh-1794468013951-6edklm', name: '192.168.1.22', connected: false },
    { kind: 'environment', id: '303796c1-33a2-4301-ad47-3f64e8fdde1b', name: '192.168.1.31', selector: '--environment 192.168.1.31' },
    { kind: 'environment', id: '4d3f7e57-1472-4e85-b4f1-b3e90254055c', name: '192.168.1.32' }
  ])
  assert.deepEqual(targets, [
    { hostId: 'local', selector: null, name: 'winbox' },
    { hostId: REMOTE_A, selector: '192.168.1.31', name: '192.168.1.31' },
    { hostId: REMOTE_B, selector: '192.168.1.32', name: '192.168.1.32' }
  ])
  assert.deepEqual(hostsFromList([]), [])
})

test('parseHostScope 从本机输出里认出其它主机与各自的 --environment 值', () => {
  const hosts = parseHostScope({
    ok: true,
    result: {
      hostScope: {
        hostIds: ['local'],
        omittedHostIds: [REMOTE_A, 'runtime:no-selector'],
        omittedHostSelectors: [{ hostId: REMOTE_A, selector: '--environment 192.168.1.31' }]
      }
    }
  })
  assert.deepEqual(hosts, [
    { hostId: REMOTE_A, selector: '192.168.1.31' },
    { hostId: 'runtime:no-selector', selector: 'no-selector' }
  ])
  assert.deepEqual(parseHostScope({ ok: true, result: {} }), [])
})

test('workspaceIdOf 把 CLI 的 worktreeId 换成 workspace.open 认的 id', () => {
  assert.equal(workspaceIdOf('folder:abc'), 'folder:abc')
  assert.equal(workspaceIdOf('id:abc::/p'), 'id:abc::/p')
  assert.equal(workspaceIdOf('abc::/home/user/tasks'), 'id:abc::/home/user/tasks')
  assert.equal(workspaceIdOf(''), '')
})

test('locateCli 从可执行文件推 CLI 入口', () => {
  const hit = locateCli('/opt/Orca/orca-ide', (file) =>
    file === '/opt/Orca/resources/app.asar.unpacked/out/cli/index.js'
  )
  assert.deepEqual(hit, { bin: '/opt/Orca/orca-ide', entry: '/opt/Orca/resources/app.asar.unpacked/out/cli/index.js' })
  assert.equal(locateCli('/opt/Orca/orca-ide', () => false), null)
})

test('worker 汇总本机与远端会话，写进状态栏', async () => {
  const { runner, calls } = fakeCli()
  setCliRunner(runner)
  const host = mockHost(hostOptions())
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'], commands: COMMANDS })

  const answer = await worker.request('sessions.snapshot')
  assert.equal(answer.snapshot?.total, 4)
  assert.equal(answer.snapshot?.active, 3)
  // 本机 + 两台远端都要跑过 CLI。
  assert.ok(calls.some((args) => args[0] === 'agent' && !args.includes('--environment')))
  assert.ok(calls.some((args) => args.includes('192.168.1.31')))
  assert.ok(calls.some((args) => args.includes('192.168.1.32')))

  const updates = host
    .callsOf('statusBar.update')
    .map((params) => params as { id: string; text?: string; visible?: boolean })
  assert.equal(updates.find((update) => update.id === 'total')?.text, '会话 4 (3)')
  assert.equal(updates.find((update) => update.id === 'host-1')?.text, '本机: 3 (2)')
  assert.equal(updates.find((update) => update.id === 'host-2')?.text, '192.168.1.31: 1 (1)')
  assert.equal(updates.find((update) => update.id === 'host-3')?.text, '192.168.1.32: 0')
  assert.equal(updates.find((update) => update.id === 'host-4')?.visible, false)

  assert.deepEqual(worker.refusals, [])
  setCliRunner(null)
  await worker.deactivate()
})

test('点会话：本机落到终端，远程打开工作区', async () => {
  const { runner } = fakeCli()
  setCliRunner(runner)
  const host = mockHost(hostOptions())
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'], commands: COMMANDS })
  await worker.request('sessions.snapshot')

  const local = await worker.request('session.focus', {
    hostId: 'local',
    workspaceId: 'id:4f46da3e-7857-4a30-9a42-6f26096c1119::/home/user/tasks',
    orcaSessionId: 'sess-a'
  })
  assert.deepEqual(local, { focused: true, via: 'terminal' })
  assert.deepEqual(host.callsOf('terminal.focus').at(-1), { terminalId: 'term-a' })

  const remote = await worker.request('session.focus', {
    hostId: REMOTE_A,
    workspaceId: 'folder:63ceb975-da5b-4fc5-9f7b-dee687c2f036',
    orcaSessionId: 'sess-z'
  })
  assert.deepEqual(remote, { focused: true, via: 'workspace' })
  assert.deepEqual(host.callsOf('workspace.open').at(-1), { workspaceId: 'folder:63ceb975-da5b-4fc5-9f7b-dee687c2f036' })

  setCliRunner(null)
  await worker.deactivate()
})

test('面板里改名：状态栏跟着换名字，并写进插件自己的 storage', async () => {
  const { runner } = fakeCli()
  setCliRunner(runner)
  const host = mockHost({ ...hostOptions(), storage: {} })
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'], commands: COMMANDS })
  await worker.request('sessions.snapshot')

  const renamed = await worker.request('host.rename', { hostId: 'local', label: '我的 Windows' })
  assert.equal(renamed.snapshot?.groups[0].label, '我的 Windows')
  const updates = host.callsOf('statusBar.update').map((params) => params as { id: string; text?: string })
  assert.equal(updates.filter((update) => update.id === 'host-1').at(-1)?.text, '我的 Windows: 3 (2)')
  assert.deepEqual(host.callsOf('storage.set').at(-1), { key: 'hostNames', value: { local: '我的 Windows' } })

  // 清空名字就回到默认。
  const reset = await worker.request('host.rename', { hostId: 'local', label: '' })
  assert.equal(reset.snapshot?.groups[0].label, '本机')

  setCliRunner(null)
  await worker.deactivate()
})

test('某台远端连不上时，状态栏写「连不上」而不是掉成 0', async () => {
  const { runner } = fakeCli({ fail: '192.168.1.32' })
  setCliRunner(runner)
  const host = mockHost(hostOptions())
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'], commands: COMMANDS })
  await worker.request('sessions.snapshot')

  const updates = host
    .callsOf('statusBar.update')
    .map((params) => params as { id: string; text?: string; tone?: string })
  const offline = updates.filter((update) => update.id === 'host-3').at(-1)
  assert.equal(offline?.text, '192.168.1.32: 连不上')

  setCliRunner(null)
  await worker.deactivate()
})

function sampleSnapshot() {
  return buildSnapshot({
    hosts: [
      { hostId: 'local', selector: null, agents: localAgents, online: true },
      { hostId: REMOTE_A, selector: '192.168.1.31', agents: remoteAgents, online: true }
    ],
    aliases: new Map(),
    environmentNames: new Map([['303796c1-33a2-4301-ad47-3f64e8fdde1b', '192.168.1.31']]),
    now: 10_000
  })
}

test('状态栏用「主机名: 数量」，并按三档颜色取色', () => {
  const snapshot = sampleSnapshot()
  const items = buildStatusItems(snapshot, { running: 'success', attention: 'danger', idle: 'neutral' })
  assert.deepEqual(
    items.slice(0, 3).map((item) => [item.id, item.text]),
    [
      ['total', '会话 4 (3)'],
      ['host-1', '本机: 3 (2)'],
      ['host-2', '192.168.1.31: 1 (1)']
    ]
  )
  // 有人等人处理时，总数项用第二档颜色；主机项跟着自己的会话状态走。
  assert.equal(items[0].tone, 'danger')
  assert.equal(items[1].tone, 'danger')
  assert.equal(items[2].tone, 'success')
})

test('悬浮提示按主机分组列出会话标题、状态与最后活动', () => {
  const snapshot = sampleSnapshot()
  const all = buildTooltip(snapshot)
  const lines = all.split('\n')
  assert.equal(lines[0], '共 4 个会话，3 个进行中（1 个等人处理）')
  assert.ok(lines.includes('本机: 3（2 进行中）'), '要带上主机名和数量')
  assert.ok(lines.some((line) => line.includes('orca维护 · 在跑 · 不到 1 分钟没动')), '要带标题、状态与时长')
  assert.ok(lines.some((line) => line.includes('远程会话 · 在跑')))
  assert.equal(lines.at(-1), '点击打开会话列表')

  const onlyRemote = buildTooltip(snapshot, REMOTE_A)
  assert.equal(onlyRemote.split('\n')[0], '192.168.1.31: 1 个会话，1 个进行中')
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
    hosts: [
      { hostId: 'local', selector: null, agents: localAgents, online: true },
      { hostId: REMOTE_A, selector: '192.168.1.31', agents: [], online: true },
      { hostId: 'runtime:abc', selector: '192.168.1.33', agents: [], online: true }
    ],
    aliases: new Map(),
    environmentNames: new Map([['303796c1-33a2-4301-ad47-3f64e8fdde1b', '192.168.1.31']]),
    now: 10_000
  })

  assert.deepEqual(
    snapshot.groups.map((group) => [group.label, group.sessions.length]),
    [
      ['本机', 3],
      ['192.168.1.31', 0],
      ['192.168.1.33', 0]
    ]
  )
  const items = buildStatusItems(snapshot, { running: 'success', attention: 'warning', idle: 'neutral' })
  assert.deepEqual(
    items.slice(0, 4).map((item) => [item.id, item.text, item.visible, item.tone]),
    [
      ['total', '会话 3 (2)', true, 'warning'],
      ['host-1', '本机: 3 (2)', true, 'warning'],
      ['host-2', '192.168.1.31: 0', true, 'neutral'],
      ['host-3', '192.168.1.33: 0', true, 'neutral']
    ]
  )
  const hover = buildTooltip(snapshot)
  assert.ok(hover.includes('192.168.1.31: 0'), '没会话的主机也要出现在悬停清单里')
})

test('单台主机的颜色可以自己定，优先于状态色', () => {
  const snapshot = buildSnapshot({
    hosts: [
      { hostId: 'local', selector: null, agents: localAgents, online: true },
      { hostId: REMOTE_A, selector: '192.168.1.31', agents: [], online: true }
    ],
    aliases: new Map(),
    environmentNames: new Map([['303796c1-33a2-4301-ad47-3f64e8fdde1b', '192.168.1.31']]),
    now: 10_000
  })
  const tones = { running: 'success', attention: 'warning', idle: 'neutral' } as const
  const perHost = parseHostTones('本机=橙\n# 注释\n192.168.1.31=绿\n坏行\nruntime:zzz=紫')
  assert.deepEqual([...perHost.entries()], [
    ['本机', 'warning'],
    ['192.168.1.31', 'success']
  ])

  const items = buildStatusItems(snapshot, tones, perHost)
  assert.deepEqual(
    items.slice(0, 3).map((item) => [item.id, item.text, item.tone]),
    [
      ['total', '会话 3 (2)', 'warning'],
      ['host-1', '本机: 3 (2)', 'warning'],
      ['host-2', '192.168.1.31: 0', 'success']
    ]
  )

  // 英文色名与 hostId 也认，runtime: 前缀可省。
  assert.deepEqual([...parseHostTones('local=红\nabc=danger').entries()], [
    ['local', 'danger'],
    ['abc', 'danger']
  ])
})