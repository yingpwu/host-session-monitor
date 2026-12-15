// 插件自己的 worker：统计各主机进行中的会话、刷新状态栏、给面板供数，并处理"跳到会话"。
// 无构建步骤：Orca 加载时直接转译本文件。保存会让 worker 重启、内存状态清空，所以只有
// 需要跨重启保留的东西才写 orca.storage。
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentState, HostGroup, SessionRow, Snapshot } from './protocol'

const PLUGIN_ID = 'host-session-monitor'
const PANEL_ID = 'host-session-monitor'
const FOCUS_KEY = 'focusHost'
const HOST_SLOTS = 7
const HOST_ITEM_IDS = Array.from({ length: HOST_SLOTS }, (_, i) => `host-${i + 1}`)
const FALLBACK_PLUGIN_KEY = `local.${PLUGIN_ID}`

// ---------------------------------------------------------------------------
// Orca 侧的数据形状（只列用到的字段）
// ---------------------------------------------------------------------------

type WorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  branch: string | null
  hostId: string | null
  status?: { state: string; unread: boolean; terminalCount: number; lastActivityAt: number | null }
}

type AgentRow = {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: AgentState
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

// ---------------------------------------------------------------------------
// 纯函数：把 Orca 的原始数据折叠成"按主机分组的进行中会话"
// ---------------------------------------------------------------------------

/** 进行中 = 不是在 done 上待着。blocked / waiting 也算，它们等的是人。 */
export function isActive(state: AgentState): boolean {
  return state === 'working' || state === 'blocked' || state === 'waiting'
}

/** 「ssh-1795065428504-5ldgbt」→「5ldgbt」，只当没有别名和环境名时的兜底。 */
function shortHost(hostId: string): string {
  const tail = hostId.split(/[-:]/).filter(Boolean).pop()
  return tail && tail.length <= 10 ? tail : hostId.slice(0, 8)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 主机 ID 的"核"：去掉 ssh: / ssh- / runtime: 这类前缀，方便写别名时少打几个字。 */
function hostCore(value: string): string {
  return value.trim().replace(/^(ssh|runtime|environment)[:\-]/i, '')
}

/**
 * 主机显示名：本机 → 本机；配对过的远程环境 → 环境名（orca-environments.json 里的 name）；
 * ssh 主机 → 别名，没有别名时用 id 尾巴。别名优先级最高。
 */
export function hostLabel(
  hostId: string | null,
  aliases: Map<string, string>,
  environmentNames: Map<string, string>
): string {
  if (!hostId || hostId === 'local') return '本机'
  const bare = hostId.replace(/^runtime:/, '').replace(/^environment:/, '')
  // 别名可以写成完整 hostId（local / ssh:xxx / runtime:uuid），也可以只写核。
  const alias = aliases.get(hostId) ?? aliases.get(bare) ?? aliases.get(hostCore(hostId))
  if (alias) return alias
  const environment = environmentNames.get(bare) ?? environmentNames.get(hostCore(hostId))
  if (environment) return environment
  if (hostId.startsWith('ssh:')) return shortHost(hostCore(hostId))
  return shortHost(bare)
}

export function parseAliases(raw: unknown): Map<string, string> {
  const aliases = new Map<string, string>()
  if (typeof raw !== 'string') return aliases
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    const key = trimmed.slice(0, at).trim()
    const value = trimmed.slice(at + 1).trim()
    if (!key || !value) continue
    aliases.set(key, value)
    aliases.set(hostCore(key), value)
  }
  return aliases
}

type BuildInput = {
  workspaces: WorkspaceRow[]
  agentsByWorkspace: Map<string, AgentRow[]>
  aliases: Map<string, string>
  environmentNames: Map<string, string>
  truncated: boolean
  /** 这台 Orca 连着的主机（哪怕当前没有会话，也要在状态栏占一格）。 */
  knownHostIds?: string[]
  now: number
}

const STATE_ORDER: Record<AgentState, number> = { blocked: 0, waiting: 1, working: 2, done: 3 }

export function buildSnapshot(input: BuildInput): Snapshot {
  const byHost = new Map<string, HostGroup>()

  for (const workspace of input.workspaces) {
    const agents = input.agentsByWorkspace.get(workspace.id)
    if (!agents || agents.length === 0) continue
    const hostId = workspace.hostId ?? 'local'

    for (const agent of agents) {
      if (!isActive(agent.state)) continue
      const group =
        byHost.get(hostId) ??
        (() => {
          const created: HostGroup = {
            hostId,
            label: hostLabel(hostId, input.aliases, input.environmentNames),
            sessions: [],
            working: 0,
            attention: 0
          }
          byHost.set(hostId, created)
          return created
        })()

      const row: SessionRow = {
        key: agent.terminalId ?? `${workspace.id}:${agent.sessionId ?? agent.stateStartedAt}`,
        terminalId: agent.terminalId,
        title: (agent.title || agent.task?.title || workspace.name || '(未命名会话)').trim(),
        agent: agent.agent,
        state: agent.state,
        stateStartedAt: agent.stateStartedAt,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        branch: workspace.branch,
        hostId,
        task: agent.task?.title ?? null
      }
      group.sessions.push(row)
      if (agent.state === 'working') group.working += 1
      else group.attention += 1
    }
  }

  for (const hostId of input.knownHostIds ?? []) {
    if (byHost.has(hostId)) continue
    byHost.set(hostId, {
      hostId,
      label: hostLabel(hostId, input.aliases, input.environmentNames),
      sessions: [],
      working: 0,
      attention: 0
    })
  }

  for (const group of byHost.values()) {
    group.sessions.sort((a, b) => {
      const order = STATE_ORDER[a.state] - STATE_ORDER[b.state]
      if (order !== 0) return order
      return b.stateStartedAt - a.stateStartedAt
    })
  }

  // 本机永远排第一，其余按会话数从多到少，数量相同按名字；零会话的主机排最后但不会被丢掉。
  const groups = [...byHost.values()].sort((a, b) => {
    if (a.hostId === 'local') return -1
    if (b.hostId === 'local') return 1
    if (b.sessions.length !== a.sessions.length) return b.sessions.length - a.sessions.length
    return a.label.localeCompare(b.label, 'zh-Hans-CN')
  })

  const total = groups.reduce((sum, group) => sum + group.sessions.length, 0)
  const attention = groups.reduce((sum, group) => sum + group.attention, 0)

  return { at: input.now, groups, total, attention, truncated: input.truncated }
}

// ---------------------------------------------------------------------------
// 本地文件：配对环境的名字（拿不到就算了，不影响统计）
// ---------------------------------------------------------------------------

function userDataDir(): string | null {
  const fromEnv = process.env.ORCA_USER_DATA_PATH
  if (fromEnv) return fromEnv
  const home = process.env.HOME || process.env.USERPROFILE
  if (!home) return null
  return path.join(home, '.config', 'orca')
}

export function readEnvironmentNames(): Map<string, string> {
  const names = new Map<string, string>()
  const dir = userDataDir()
  if (!dir) return names
  try {
    const file = path.join(dir, 'orca-environments.json')
    if (!existsSync(file)) return names
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      environments?: { id?: string; name?: string }[]
    }
    for (const environment of parsed.environments ?? []) {
      if (environment.id && environment.name) names.set(environment.id, environment.name)
    }
  } catch {
    // 读不到就用 hostId 兜底，不影响会话统计。
  }
  return names
}

// ---------------------------------------------------------------------------
// 打开面板：宿主没有给插件"打开自己面板"的接口，走 Orca 自带 CLI
// ---------------------------------------------------------------------------

type CliLocation = { bin: string; entry: string }

/** 从当前进程的可执行文件推 Orca 的 CLI 入口（Linux/macOS/Windows 三种装法都试）。 */
export function locateCli(execPath: string, exists: (file: string) => boolean = existsSync): CliLocation | null {
  const base = path.dirname(execPath)
  const roots = [
    path.join(base, 'resources'),
    path.join(base, '..', 'Resources'),
    path.join(base, '..', 'resources')
  ]
  for (const root of roots) {
    const entry = path.join(root, 'app.asar.unpacked', 'out', 'cli', 'index.js')
    if (exists(entry)) return { bin: execPath, entry }
  }
  return null
}

function runCli(args: string[], timeoutMs = 15000): Promise<string> {
  const cli = locateCli(process.execPath)
  if (!cli) return Promise.reject(new Error('没找到 Orca 自带的命令行入口'))
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.NODE_OPTIONS
  delete env.NODE_REPL_EXTERNAL_MODULE
  return new Promise((resolve, reject) => {
    execFile(
      cli.bin,
      [cli.entry, ...args],
      { env, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(String(stdout))
      }
    )
  })
}

// ---------------------------------------------------------------------------
// worker 主体
// ---------------------------------------------------------------------------

type SlotBindings = (string | null)[]

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/** 状态栏三档颜色：有人在跑、有人等人处理、空闲。 */
export type Tones = { running: Tone; attention: Tone; idle: Tone }

export const DEFAULT_TONES: Tones = { running: 'success', attention: 'warning', idle: 'neutral' }

const TONES: Tone[] = ['neutral', 'accent', 'success', 'warning', 'danger']

const TONE_WORDS: Record<string, Tone> = {
  亮白: 'accent',
  绿: 'success',
  橙色: 'warning',
  橙: 'warning',
  红: 'danger',
  灰: 'neutral',
  accent: 'accent',
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  neutral: 'neutral'
}

/** 每行一个 `主机=颜色`；主机可写显示名或 hostId，颜色可写中文或英文色名。 */
export function parseHostTones(text: unknown): Map<string, Tone> {
  const tones = new Map<string, Tone>()
  if (typeof text !== 'string') return tones
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const cut = line.lastIndexOf('=')
    if (cut <= 0) continue
    const key = line.slice(0, cut).trim()
    const word = line.slice(cut + 1).trim().toLowerCase()
    const tone = TONE_WORDS[word] ?? TONE_WORDS[line.slice(cut + 1).trim()]
    if (key && tone) tones.set(key.toLowerCase(), tone)
  }
  return tones
}

export function parseTone(value: unknown, fallback: Tone): Tone {
  return typeof value === 'string' && (TONES as string[]).includes(value) ? (value as Tone) : fallback
}

const STATE_TEXT: Record<AgentState, string> = {
  working: '在跑',
  blocked: '等人处理',
  waiting: '等确认',
  done: '已结束'
}

/** 会话跑了多久，按分钟取整，好让悬浮窗里的数字一分钟变一次。 */
export function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return '不到 1 分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`
}

export function sessionLine(row: SessionRow, now: number): string {
  return `${row.title} · ${STATE_TEXT[row.state]} ${formatElapsed(now - row.stateStartedAt)}`
}

/** 鼠标悬停时那几行：先按主机点名，再逐条列正在跑的会话。 */
export function buildTooltip(snapshot: Snapshot, onlyHostId: string | null = null, limit = 12): string {
  const groups = onlyHostId
    ? snapshot.groups.filter((group) => group.hostId === onlyHostId)
    : snapshot.groups
  const count = groups.reduce((sum, group) => sum + group.sessions.length, 0)
  if (count === 0) return onlyHostId ? '这台主机当前没有进行中的会话' : '当前没有进行中的会话'

  const lines: string[] = []
  if (onlyHostId) {
    lines.push(`${groups[0].label}: ${count} 个进行中`)
  } else {
    const attention = groups.reduce((sum, group) => sum + group.attention, 0)
    lines.push(`进行中 ${count} 个${attention > 0 ? `（${attention} 个等人处理）` : ''}`)
  }

  let shown = 0
  for (const group of groups) {
    if (!onlyHostId) lines.push(`${group.label}: ${group.sessions.length}`)
    for (const row of group.sessions) {
      if (shown >= limit) continue
      lines.push(`  · ${sessionLine(row, snapshot.at)}`)
      shown += 1
    }
  }
  const rest = count - shown
  if (rest > 0) lines.push(`  …另外 ${rest} 个没列出`)
  lines.push('点击打开会话列表')
  return lines.join('\n')
}

export type StatusItem = {
  id: string
  text?: string
  tone?: Tone
  tooltip?: string
  visible?: boolean
}

/** 状态栏要显示的条目：一个总数 + 每台主机一个 `名字: 数量`。 */
export function hostTone(tones: Map<string, Tone>, hostId: string, label: string): Tone | null {
  const byId = tones.get(hostId.toLowerCase())
  if (byId) return byId
  const byShort = hostId.startsWith('runtime:') ? tones.get(hostId.slice('runtime:'.length).toLowerCase()) : undefined
  if (byShort) return byShort
  return tones.get(label.toLowerCase()) ?? null
}

export function buildStatusItems(
  snapshot: Snapshot,
  tones: Tones,
  perHost: Map<string, Tone> = new Map()
): StatusItem[] {
  const items: StatusItem[] = [
    {
      id: 'total',
      text: `进行中: ${snapshot.total}`,
      tone: snapshot.attention > 0 ? tones.attention : snapshot.total > 0 ? tones.running : tones.idle,
      tooltip: buildTooltip(snapshot),
      visible: true
    }
  ]

  for (let index = 0; index < HOST_SLOTS; index += 1) {
    const group: HostGroup | undefined = snapshot.groups[index]
    if (!group) {
      items.push({ id: HOST_ITEM_IDS[index], text: '', visible: false })
      continue
    }
    const stateTone: Tone =
      group.attention > 0 ? tones.attention : group.working > 0 ? tones.running : tones.idle
    items.push({
      id: HOST_ITEM_IDS[index],
      text: `${group.label}: ${group.sessions.length}`,
      // 单独给这台主机指定的颜色优先于按状态取的那一档。
      tone: hostTone(perHost, group.hostId, group.label) ?? stateTone,
      tooltip: buildTooltip(snapshot, group.hostId),
      visible: true
    })
  }

  return items
}

function createRuntime(orca: OrcaWorkerApi) {
  let snapshot: Snapshot | null = null
  let focusHost = ''
  let slotHosts: SlotBindings = new Array(HOST_SLOTS).fill(null)
  let lastStatus = ''
  let environmentNames = new Map<string, string>()
  let environmentReadAt = 0
  let intervalSeconds = 5
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let scanning = false
  let again = false
  let debounce: ReturnType<typeof setTimeout> | null = null
  let aliases = new Map<string, string>()
  let tones: Tones = { ...DEFAULT_TONES }
  let hostTones = new Map<string, Tone>()
  /** 下一轮要问的工作区：有会话的，加上事件刚点过名的。 */
  let hot = new Set<string>()
  /** 事件点过名、下一轮必须再问一次的工作区。 */
  const dirty = new Set<string>()
  let scans = 0
  let fullScanDue = true
  let pluginKey: string | null = null

  const log = (message: string) => orca.log(`[host-session-monitor] ${message}`)

  async function loadSettings(): Promise<void> {
    try {
      const values = (await orca.host.call('settings.get')).settings ?? {}
      const seconds = Number(values.intervalSeconds)
      intervalSeconds = Number.isFinite(seconds) ? Math.min(120, Math.max(2, seconds)) : 5
      aliases = parseAliases(values.hostAliases)
      tones = {
        running: parseTone(values.toneRunning, DEFAULT_TONES.running),
        attention: parseTone(values.toneAttention, DEFAULT_TONES.attention),
        idle: parseTone(values.toneIdle, DEFAULT_TONES.idle)
      }
      hostTones = parseHostTones(values.hostTones)
      const configured = values.pluginKey
      if (typeof configured === 'string' && configured.trim()) pluginKey = configured.trim()
    } catch (error) {
      log(`读设置失败：${String(error)}`)
    }
  }

  async function scan(): Promise<Snapshot> {
    const listed = await orca.host.call('workspace.list', { includeStatus: true })
    const workspaces = listed.workspaces as WorkspaceRow[]
    // workspace.list 的 terminalCount 不数 agent 会话（常是 0），所以不能拿它筛。
    // 每次全量问一遍在几十个工作区时依然轻，但工作区一多就成了负担：
    // 默认只问上一轮有会话的工作区 + 事件点过名的，隔一阵再全量对齐一次。
    const full = fullScanDue || workspaces.length <= 25
    const candidates = full ? workspaces : workspaces.filter((workspace) => hot.has(workspace.id))

    const agentsByWorkspace = new Map<string, AgentRow[]>()
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < candidates.length) {
        const workspace = candidates[cursor++]
        try {
          const answer = await orca.host.call('agents.list', { workspaceId: workspace.id })
          agentsByWorkspace.set(workspace.id, answer.agents as AgentRow[])
        } catch {
          // 工作区可能刚被删掉，跳过它即可。
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker))

    // 下一轮要问谁：这一轮有会话的，加上事件刚点过名的。
    const nextHot = new Set<string>()
    for (const [workspaceId, agents] of agentsByWorkspace) {
      if (agents.some((agent) => isActive(agent.state))) nextHot.add(workspaceId)
    }
    for (const workspaceId of dirty) nextHot.add(workspaceId)
    hot = nextHot
    dirty.clear()
    fullScanDue = false
    scans += 1
    // 隔一阵全量对一次，防止漏掉没收到事件的工作区。
    if (scans % 12 === 0) fullScanDue = true

    if (Date.now() - environmentReadAt > 60_000) {
      environmentNames = readEnvironmentNames()
      environmentReadAt = Date.now()
    }

    const knownHostIds = [
      'local',
      ...[...environmentNames.keys()].map((id) => `runtime:${id}`),
      ...workspaces.map((workspace) => workspace.hostId).filter((hostId): hostId is string => Boolean(hostId))
    ]

    return buildSnapshot({
      workspaces,
      agentsByWorkspace,
      aliases,
      environmentNames,
      knownHostIds,
      truncated: Boolean(listed.truncated),
      now: Date.now()
    })
  }

  async function applyStatusBar(next: Snapshot): Promise<void> {
    const slots: SlotBindings = new Array(HOST_SLOTS).fill(null)
    next.groups.slice(0, HOST_SLOTS).forEach((group, index) => {
      slots[index] = group.hostId
    })
    slotHosts = slots

    // 文案、颜色、悬浮窗一起算指纹：只有真的会变样才发更新。
    const items = buildStatusItems(next, tones, hostTones)
    const fingerprint = JSON.stringify(items)
    if (fingerprint === lastStatus) return
    lastStatus = fingerprint

    for (const item of items) await safeUpdate(item)
  }

  async function safeUpdate(item: {
    id: string
    text?: string
    tone?: Tone
    tooltip?: string
    visible?: boolean
  }): Promise<void> {
    try {
      await orca.host.call('statusBar.update', item)
    } catch (error) {
      log(`更新状态栏 ${item.id} 失败：${String(error)}`)
    }
  }

  async function publish(): Promise<void> {
    if (!snapshot) return
    orca.panels.post('sessions.changed', { snapshot, focusHost })
  }

  async function refresh(reason: string): Promise<void> {
    if (stopped) return
    if (scanning) {
      again = true
      return
    }
    scanning = true
    try {
      await loadSettings()
      snapshot = await scan()
      await applyStatusBar(snapshot)
      await publish()
    } catch (error) {
      log(`统计失败（${reason}）：${String(error)}`)
    } finally {
      scanning = false
      if (again) {
        again = false
        void refresh('排队中的刷新')
      }
    }
  }

  function schedule(): void {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      void refresh('定时刷新').then(schedule)
    }, intervalSeconds * 1000)
  }

  function refreshSoon(): void {
    if (stopped) return
    if (debounce) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      void refresh('会话状态变化')
    }, 600)
  }

  async function resolvePluginKey(): Promise<string> {
    if (pluginKey) return pluginKey
    try {
      const output = await runCli(['plugin', 'list', '--json'])
      const parsed = JSON.parse(output) as { result?: { plugins?: { pluginKey?: string }[] } }
      const match = (parsed.result?.plugins ?? []).find((plugin) =>
        String(plugin.pluginKey ?? '').endsWith(`.${PLUGIN_ID}`)
      )
      if (match?.pluginKey) {
        pluginKey = match.pluginKey
        return pluginKey
      }
    } catch (error) {
      log(`识别插件标识失败：${String(error)}`)
    }
    pluginKey = FALLBACK_PLUGIN_KEY
    return pluginKey
  }

  async function openPanel(hostId: string | null): Promise<void> {
    focusHost = hostId ?? ''
    try {
      await orca.storage.set(FOCUS_KEY, focusHost)
    } catch (error) {
      log(`记录筛选主机失败：${String(error)}`)
    }
    // 面板已经开着时先让它切过去，再走 CLI 把侧栏露出来。
    await publish()
    try {
      const key = await resolvePluginKey()
      await runCli(['plugin', 'open', key, '--panel', PANEL_ID])
    } catch (error) {
      log(`打开面板失败：${String(error)}`)
      try {
        await orca.host.call('notifications.show', {
          title: '主机会话监控',
          body: '没能自动打开列表，点右侧栏的「主机会话」图标即可。'
        })
      } catch {
        // 通知也发不出去就算了，日志里已经有原因。
      }
    }
  }

  async function answer(): Promise<{ snapshot: Snapshot | null; focusHost: string }> {
    // 面板打开时可能是 worker 刚启动，先给一份数据。
    if (!snapshot) await refresh('面板请求')
    let stored = focusHost
    try {
      const value = await orca.storage.get(FOCUS_KEY)
      if (typeof value === 'string') stored = value
    } catch {
      // 用内存里的值。
    }
    focusHost = stored
    return { snapshot, focusHost }
  }

  // 注册必须同步完成：Orca 起完 worker 就会把面板的请求转过来，晚一步就是 unknown_method。
  orca.panels.handle('sessions.snapshot', async () => answer())
  orca.panels.handle('sessions.refresh', async () => {
    await refresh('面板手动刷新')
    return answer()
  })
  orca.panels.handle('session.focus', async ({ terminalId, workspaceId }) => {
    if (terminalId) {
      try {
        const result = await orca.host.call('terminal.focus', { terminalId })
        if (result.focused) return { focused: true, via: 'terminal' as const }
      } catch (error) {
        log(`聚焦终端失败：${String(error)}`)
      }
    }
    try {
      await orca.host.call('workspace.open', { workspaceId })
      return { focused: !terminalId, via: terminalId ? ('none' as const) : ('workspace' as const) }
    } catch (error) {
      log(`打开工作区失败：${String(error)}`)
      return { focused: false, via: 'none' as const }
    }
  })

  orca.commands.register('sessions.open', async () => {
    await openPanel(null)
  })
  for (let index = 0; index < HOST_SLOTS; index += 1) {
    orca.commands.register(`sessions.open.host${index + 1}`, async () => {
      await openPanel(slotHosts[index] ?? null)
    })
  }
  orca.commands.register('sessions.refresh', async () => {
    await refresh('命令刷新')
  })

  orca.events.on('agent.status.changed', (payload) => {
    const workspaceId = payload.workspaceListId ?? payload.workspaceId ?? null
    if (workspaceId) {
      dirty.add(workspaceId)
      hot.add(workspaceId)
    }
    refreshSoon()
  })

  orca.settings.onDidChange(({ key }) => {
    if (key === 'intervalSeconds' || key === 'hostAliases' || key === 'pluginKey' || key.startsWith('tone') || key === 'hostTones') {
      void loadSettings().then(schedule)
      if (key === 'hostAliases' || key === 'hostTones' || key.startsWith('tone')) {
        lastStatus = ''
        void refresh('显示设置变化')
      }
    }
  })

  async function begin(): Promise<void> {
    await loadSettings()
    await refresh('启动')
    schedule()
  }

  return {
    begin,
    stop(): void {
      stopped = true
      if (timer) clearTimeout(timer)
      if (debounce) clearTimeout(debounce)
      timer = null
      debounce = null
    }
  }
}

let runtime: ReturnType<typeof createRuntime> | null = null

export default function activate(orca: OrcaWorkerApi): void {
  runtime = createRuntime(orca)
  void runtime.begin()
}

export function deactivate(): void {
  runtime?.stop()
  runtime = null
}