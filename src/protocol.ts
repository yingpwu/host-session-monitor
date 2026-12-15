// 面板与 worker 共用的类型和契约：两边都从这里读，改一处两端同步。
export {}

/** Orca 给 agent 的四种状态。done 表示这个会话当前没有在跑。 */
export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

/** 列表里的一行：一个会话（在跑或已结束），来源是 Orca 自己的 `agent list`。 */
export type SessionRow = {
  /** 面板内唯一键：hostId + 会话 id。 */
  key: string
  /** Orca 的会话 id，跳转和排重都用它。 */
  orcaSessionId: string
  title: string
  agent: string | null
  /** chat（Orca 面板里的聊天）或 terminal（终端里跑的 agent）。 */
  kind: string
  state: AgentState
  /** 打开工作区用的 id：worktree 是 `id:<repo>::<path>`，folder 原样。 */
  workspaceId: string
  workspaceName: string
  hostId: string
  /** 最后一次活动时间；Orca 不给「状态开始时间」，所以用它算「多久没动」。 */
  updatedAt: number
}

/** 一台主机上的全部会话。 */
export type HostGroup = {
  hostId: string
  label: string
  /** 这台主机这一轮问到了没有；连不上时保留 0，并在面板里标出来。 */
  online: boolean
  /** 这台主机上的所有会话，进行中的排在前面。 */
  sessions: SessionRow[]
  /** 真正在跑的（working）。 */
  working: number
  /** 卡住等人处理或等确认的（blocked / waiting）。 */
  attention: number
}

export type Snapshot = {
  at: number
  groups: HostGroup[]
  /** 会话总数，含已经跑完但还留在 Orca 里的。 */
  total: number
  /** 进行中的会话数（working + blocked + waiting）。 */
  active: number
  attention: number
  /** 有主机这一轮没问成，数字可能偏小。 */
  partial: boolean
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
    /** 给一台主机改名（空名字恢复默认）。 */
    'host.rename': {
      input: { hostId: string; label: string }
      output: { snapshot: Snapshot | null }
    }
    /** 点会话标题：让 Orca 跳到那个会话。 */
    'session.focus': {
      input: { hostId: string; workspaceId: string; orcaSessionId: string }
      output: { focused: boolean; via: 'terminal' | 'workspace' | 'none' }
    }
  }
  interface PluginPanelEvents {
    /** 每次统计完都推给打开着的面板。 */
    'sessions.changed': { snapshot: Snapshot | null; focusHost: string }
  }
}