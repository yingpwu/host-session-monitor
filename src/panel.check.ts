// `orca plugin check` 每个场景把面板渲染一次，worker 跑在同一台 mock 宿主上。
// 会话来自 Orca CLI，这里把那一层换成固定数据，截图里就不会混进这台机器真实的会话。
import { defineCheck } from 'orca/testing'
import { setCliRunner } from './worker'

const REMOTE = 'runtime:a00cbfe0-5cb3-49b0-b921-a666b067d8b9'
const now = Date.now()

const busy = [
  {
    orcaSessionId: 's1',
    kind: 'chat',
    agent: 'doubao',
    state: 'working' as const,
    worktreeId: 'folder:4c361862-9a05-4363-b34a-79f53cc139e7',
    workspace: 'orca维护',
    title: 'orca维护',
    updatedAt: now - 12 * 60_000
  },
  {
    orcaSessionId: 's2',
    kind: 'terminal',
    agent: 'claude',
    state: 'blocked' as const,
    worktreeId: 'a00cbfe0-5cb3-49b0-b921-a666b067d8b9::/home/user/tasks',
    workspace: '回归测试',
    title: '回归测试',
    updatedAt: now - 3 * 60_000
  },
  {
    orcaSessionId: 's3',
    kind: 'terminal',
    agent: 'codex',
    state: 'done' as const,
    worktreeId: 'a00cbfe0-5cb3-49b0-b921-a666b067d8b9::/home/user/old',
    workspace: '写完的会话',
    title: '写完的会话',
    updatedAt: now - 40 * 60_000
  }
]

const remoteBusy = [
  {
    orcaSessionId: 'r1',
    kind: 'chat',
    agent: 'kimi',
    state: 'working' as const,
    worktreeId: 'folder:9b1f2c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
    workspace: '集群巡检',
    title: '集群巡检',
    updatedAt: now - 20 * 60_000
  }
]

setCliRunner(async (args) => {
  if (args[0] === 'host') {
    return JSON.stringify({
      ok: true,
      result: {
        hosts: [
          { kind: 'local', id: 'local', selector: '--host local', machineName: 'devbox', platform: 'linux' },
          { kind: 'environment', id: 'a00cbfe0-5cb3-49b0-b921-a666b067d8b9', name: '192.168.1.21', selector: '--environment 192.168.1.21' }
        ]
      }
    })
  }
  if (args[0] === 'environment') {
    return JSON.stringify({
      ok: true,
      result: { environments: [{ id: 'a00cbfe0-5cb3-49b0-b921-a666b067d8b9', name: '192.168.1.21' }] }
    })
  }
  if (args.includes('--environment') && args.includes('192.168.1.21')) {
    return JSON.stringify({ ok: true, result: { agents: remoteBusy, truncated: false } })
  }
  return JSON.stringify({
    ok: true,
    result: {
      agents: busy,
      truncated: false,
      hostScope: {
        hostIds: ['local'],
        omittedHostIds: [REMOTE],
        omittedHostSelectors: [{ hostId: REMOTE, selector: '--environment 192.168.1.21' }]
      }
    }
  })
})

export default defineCheck({
  '有会话在跑': {
    results: {
      'settings.get': { settings: {} }
    }
  }
})