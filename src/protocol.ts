// 面板与 worker 共用的类型和契约：两边都从这里读，改一处两端同步。
export {}

/** Orca 给 agent 的四种状态。done 表示这个会话当前没有在跑。 */
export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

/** 列表里的一行：一个进行中的会话。 */
export type SessionRow = {
  /** 面板内唯一键，取 terminalId，没有时退到 paneKey。 */
  key: string
  terminalId: string | null
  title: string
  agent: string | null
  state: AgentState
  stateStartedAt: number
  workspaceId: string
  workspaceName: string
  branch: string | null
  hostId: string
  task: string | null
}

/** 一台主机下所有进行中的会话。 */
export type HostGroup = {
  hostId: string
  label: string
  sessions: SessionRow[]
  /** 真正在跑的（working）。 */
  working: number
  /** 卡住等人处理或等确认的（blocked / waiting）。 */
  attention: number
}

export type Snapshot = {
  at: number
  groups: HostGroup[]
  /** 进行中的会话总数（含等人处理的）。 */
  total: number
  attention: number
  /** Orca 自己截断了工作区列表，统计可能不全。 */
  truncated: boolean
}

export type SnapshotAnswer = {
  snapshot: Snapshot | null
  /** 从状态栏某台主机点进来时带着的主机；空串表示不限。 */
  focusHost: string
}

declare module 'orca' {
  interface PluginRequests {
    /** 面板打开时取一次当前统计。 */
    'sessions.snapshot': { output: SnapshotAnswer }
    /** 面板点刷新。 */
    'sessions.refresh': { output: SnapshotAnswer }
    /** 点会话标题：让 Orca 跳到那个会话。 */
    'session.focus': {
      input: { terminalId: string | null; workspaceId: string }
      output: { focused: boolean; via: 'terminal' | 'workspace' | 'none' }
    }
  }
  interface PluginPanelEvents {
    /** 每次统计完都推给打开着的面板。 */
    'sessions.changed': { snapshot: Snapshot | null; focusHost: string }
  }
}