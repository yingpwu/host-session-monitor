// `orca plugin check` 每个场景把面板渲染一次，worker 跑在同一台 mock 宿主上。
// 这里喂给 worker 的原始数据，让它自己算出要显示的内容。
import { defineCheck } from 'orca/testing'

const workspaces = [
  {
    id: 'local-1',
    kind: 'folder',
    name: 'orca维护',
    path: '/home/dev/.orca/bots/orca',
    branch: 'main',
    hostId: 'local',
    status: { state: 'working', unread: false, terminalCount: 2, lastActivityAt: 1 }
  },
  {
    id: 'remote-1',
    kind: 'worktree',
    name: '集群巡检',
    path: '/opt/inspect',
    branch: 'feature/check',
    hostId: 'runtime:a00cbfe0-5cb3-49b0-b921-a666b067d8b9',
    status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 1 }
  }
]

const now = Date.now()
const busy = [
  { terminalId: 'term-a', title: 'orca维护', agent: 'doubao', state: 'working', stateStartedAt: now - 12 * 60_000, sessionId: 's1', task: null },
  { terminalId: 'term-b', title: '回归测试', agent: 'claude', state: 'blocked', stateStartedAt: now - 3 * 60_000, sessionId: 's2', task: null },
  { terminalId: 'term-c', title: '写完的会话', agent: 'codex', state: 'done', stateStartedAt: now - 40 * 60_000, sessionId: 's3', task: null }
]

export default defineCheck({
  '有会话在跑': {
    results: {
      'workspace.list': { workspaces: [workspaces[0]], truncated: false },
      'agents.list': { agents: busy },
      'settings.get': { settings: {} }
    }
  },
  '空闲': {
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] },
      'settings.get': { settings: {} }
    }
  }
})