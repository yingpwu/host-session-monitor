// 插件自己的 worker：统计各主机的会话、刷新状态栏、给面板供数，并处理"跳到会话"。
//
// 数据来源全是 Orca 自带的 CLI，两条命令：
// - `host list --json`：这台 Orca 认得哪些机器（本机、已配对的远程 Orca、SSH 主机），
//   每台都带现成的选择器（`--environment 10.10.11.101`）。主机清单就照它来。
// - `agent list --json [--environment <名字>]`：某台机器上的会话，聊天窗和终端 agent 都算，
//   带状态、标题、所在工作区、会话 id；不带 --environment 就是本机。
// 逐台问一遍，跨主机、folder 工作区、聊天会话都能覆盖（宿主 API 的 agents.list 只看本机、且只认 worktree）。
// `host list` 万一失败，退回 `agent list` 输出里的 hostScope（它同样点名远程主机与选择器）。
//
// 无构建步骤：Orca 加载时直接转译本文件。保存会让 worker 重启、内存状态清空，所以只有
// 需要跨重启保留的东西才写 orca.storage。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentState, HostGroup, SessionRow, Snapshot } from './protocol'

const PLUGIN_ID = 'host-session-monitor'
const PANEL_ID = 'host-session-monitor'
const FOCUS_KEY = 'focusHost'
const RENAMES_KEY = 'hostNames'
const HOST_SLOTS = 7
const HOST_ITEM_IDS = Array.from({ length: HOST_SLOTS }, (_, i) => `host-${i + 1}`)
const FALLBACK_PLUGIN_KEY = `local.${PLUGIN_ID}`
const CLI_TIMEOUT_MS = 20_000

// ---------------------------------------------------------------------------
// Orca CLI 的数据形状（只列用到的字段）
// ---------------------------------------------------------------------------

type CliAgent = {
  orcaSessionId: string
  kind: string
  agent: string | null
  state: AgentState
  worktreeId: string
  workspace: string
  repo?: string
  title: string
  updatedAt: number
}

type HostScope = {
  hostIds?: string[]
  omittedHostIds?: string[]
  omittedHostSelectors?: { hostId: string; selector: string }[]
}

type CliAnswer = {
  ok?: boolean
  result?: { agents?: CliAgent[]; hostScope?: HostScope; truncated?: boolean }
  error?: { code?: string; message?: string }
}

type EnvironmentRow = { id: string; name: string }

/** `host list --json` 里的一台机器。 */
type CliHost = {
  kind?: string
  name?: string
  id?: string
  selector?: string
  connected?: boolean
  machineName?: string
  platform?: string
}

type CliHostList = { ok?: boolean; result?: { hosts?: CliHost[] } }

/** 这一轮问到的一台主机。 */
type HostFetch = {
  hostId: string
  selector: string | null
  agents: CliAgent[]
  online: boolean
}

/** 要去问会话的一台机器。 */
export type HostTarget = { hostId: string; selector: string | null; name: string }

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

/** 进行中 = 不是在 done 上待着。blocked / waiting 也算，它们等的是人。 */
export function isActive(state: AgentState): boolean {
  return state === 'working' || state === 'blocked' || state === 'waiting'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 主机 ID 的"核"：去掉 ssh: / runtime: 这类前缀，方便写别名时少打几个字。 */
function hostCore(value: string): string {
  return value.trim().replace(/^(ssh|runtime|environment)[:\-]/i, '')
}

/** 「ssh-1795065428504-5ldgbt」→「5ldgbt」，只当没有别名、环境名、地址时的兜底。 */
function shortHost(hostId: string): string {
  const tail = hostId.split(/[-:]/).filter(Boolean).pop()
  return tail && tail.length <= 10 ? tail : hostId.slice(0, 8)
}

/**
 * 主机显示名：本机 → 本机；远程 → 别名 > 环境名（`environment list` 里的 name）> 连地址 > id 尾巴。
 * 别名优先级最高，可以写完整 hostId，也可以只写 `runtime:` 后面的那段。
 */
export function hostLabel(
  hostId: string,
  aliases: Map<string, string>,
  environmentNames: Map<string, string>,
  selector: string | null = null,
  renames: Map<string, string> = new Map()
): string {
  // 面板里改过的名字最优先，其次设置里的别名，再次 Orca 自己给的名字。
  const renamed = renames.get(hostId)
  if (renamed) return renamed
  if (hostId === 'local') return renames.get('local') || '本机'
  const bare = hostId.replace(/^runtime:/, '').replace(/^environment:/, '')
  const alias = aliases.get(hostId) ?? aliases.get(bare) ?? aliases.get(hostCore(hostId))
  if (alias) return alias
  const environment = environmentNames.get(bare) ?? environmentNames.get(hostCore(hostId))
  if (environment) return environment
  if (selector) return selector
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

/** `--environment 10.10.11.101` → `10.10.11.101`；拿不到就用环境 uuid 兜底（选择器认 id）。 */
export function parseHostScope(answer: CliAnswer): { hostId: string; selector: string }[] {
  const scope = answer.result?.hostScope
  if (!scope) return []
  const byHost = new Map<string, string>()
  for (const entry of scope.omittedHostSelectors ?? []) {
    const value = String(entry.selector ?? '').trim().replace(/^--environment\s+/, '').trim()
    if (entry.hostId && value) byHost.set(entry.hostId, value)
  }
  return (scope.omittedHostIds ?? []).map((hostId) => ({
    hostId,
    selector: byHost.get(hostId) ?? hostId.replace(/^runtime:/, '')
  }))
}

/** Orca CLI 的 worktreeId → 宿主接口 workspace.open 认的 workspaceId。 */
export function workspaceIdOf(worktreeId: string): string {
  if (!worktreeId) return ''
  if (worktreeId.startsWith('folder:') || worktreeId.startsWith('id:') || worktreeId.startsWith('identity:')) {
    return worktreeId
  }
  return `id:${worktreeId}`
}

/**
 * `host list` 的结果 → 要去问会话的机器：本机 + 每个已配对的远程 Orca。
 * SSH 主机不算——它们是终端跑在哪儿的机器，会话本身仍记在这台 Orca 名下。
 */
export function hostsFromList(rows: CliHost[]): HostTarget[] {
  const targets: HostTarget[] = []
  for (const row of rows) {
    const kind = String(row.kind ?? '')
    const id = String(row.id ?? '').trim()
    if (kind === 'local' || id === 'local') {
      targets.push({ hostId: 'local', selector: null, name: String(row.machineName ?? row.name ?? '本机') })
      continue
    }
    if (kind !== 'environment' || !id) continue
    const selector =
      String(row.selector ?? '')
        .replace(/^--environment\s+/, '')
        .trim() ||
      String(row.name ?? '').trim() ||
      id
    targets.push({ hostId: `runtime:${id}`, selector, name: String(row.name ?? '') || selector })
  }
  return targets
}

const STATE_ORDER: Record<AgentState, number> = { blocked: 0, waiting: 1, working: 2, done: 3 }

type BuildInput = {
  hosts: HostFetch[]
  aliases: Map<string, string>
  environmentNames: Map<string, string>
  /** 面板里给主机改的名字，优先级最高。 */
  renames?: Map<string, string>
  now: number
}

export function buildSnapshot(input: BuildInput): Snapshot {
  const groups: HostGroup[] = []
  let partial = false

  for (const host of input.hosts) {
    if (!host.online) partial = true
    const group: HostGroup = {
      hostId: host.hostId,
      label: hostLabel(host.hostId, input.aliases, input.environmentNames, host.selector, input.renames),
      online: host.online,
      sessions: [],
      working: 0,
      attention: 0
    }

    for (const agent of host.agents) {
      const state: AgentState = agent.state ?? 'done'
      const title = (agent.title || agent.workspace || '(未命名会话)').trim()
      group.sessions.push({
        key: `${host.hostId}:${agent.orcaSessionId}`,
        orcaSessionId: agent.orcaSessionId,
        title,
        agent: agent.agent ?? null,
        kind: agent.kind ?? 'chat',
        state,
        workspaceId: workspaceIdOf(agent.worktreeId),
        workspaceName: agent.workspace || title,
        hostId: host.hostId,
        updatedAt: Number(agent.updatedAt) || input.now
      })
      if (state === 'working') group.working += 1
      else if (state === 'blocked' || state === 'waiting') group.attention += 1
    }

    // 要人处理的排最前，其次在跑的，已结束的按最后动过的时间往下排。
    group.sessions.sort((a, b) => {
      const order = STATE_ORDER[a.state] - STATE_ORDER[b.state]
      if (order !== 0) return order
      return b.updatedAt - a.updatedAt
    })
    groups.push(group)
  }

  // 本机永远排第一，其余按会话数从多到少，数量相同按名字；零会话的主机排最后但不会被丢掉。
  groups.sort((a, b) => {
    if (a.hostId === 'local') return -1
    if (b.hostId === 'local') return 1
    if (b.sessions.length !== a.sessions.length) return b.sessions.length - a.sessions.length
    return a.label.localeCompare(b.label, 'zh-Hans-CN')
  })

  const total = groups.reduce((sum, group) => sum + group.sessions.length, 0)
  const active = groups.reduce((sum, group) => sum + group.working + group.attention, 0)
  const attention = groups.reduce((sum, group) => sum + group.attention, 0)

  return { at: input.now, groups, total, active, attention, partial }
}

// ---------------------------------------------------------------------------
// Orca CLI：唯一的数据来源，也是"打开面板"的通道（宿主没给插件打开自己面板的接口）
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

/** 测试用：换掉真正跑 CLI 的那一层。生产里一直是 runCli。 */
let cliRunner: ((args: string[]) => Promise<string>) | null = null

export function setCliRunner(runner: ((args: string[]) => Promise<string>) | null): void {
  cliRunner = runner
}

function runCli(args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<string> {
  if (cliRunner) return cliRunner(args)
  const cli = locateCli(process.execPath)
  if (!cli) return Promise.reject(new Error('没找到 Orca 自带的命令行入口'))
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.NODE_OPTIONS
  delete env.NODE_REPL_EXTERNAL_MODULE
  return new Promise((resolve, reject) => {
    execFile(
      cli.bin,
      [cli.entry, ...args],
      { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(String(stdout))
      }
    )
  })
}

function parseJson(text: string): CliAnswer {
  const trimmed = text.trim()
  const at = trimmed.indexOf('{')
  if (at < 0) throw new Error('CLI 没有返回 JSON')
  return JSON.parse(trimmed.slice(at)) as CliAnswer
}

async function agentList(selector: string | null): Promise<CliAnswer> {
  const args = ['agent', 'list', '--json']
  if (selector) args.push('--environment', selector)
  const answer = parseJson(await runCli(args))
  if (answer.ok === false) {
    throw new Error(answer.error?.message || answer.error?.code || 'agent list 失败')
  }
  return answer
}

/** `environment list` 里的名字：用户给远程机器起的名字，比地址好认。 */
async function environmentNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  try {
    const parsed = parseJson(await runCli(['environment', 'list', '--json'])) as CliAnswer & {
      result?: { environments?: EnvironmentRow[] }
    }
    for (const environment of parsed.result?.environments ?? []) {
      if (environment.id && environment.name) names.set(environment.id, environment.name)
    }
  } catch {
    // 没有配对环境就什么都没有，不影响统计。
  }
  return names
}

// ---------------------------------------------------------------------------
// 状态栏文案
// ---------------------------------------------------------------------------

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

/** 多久没动，按分钟取整，好让悬浮窗里的数字一分钟变一次。 */
export function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return '不到 1 分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`
}

export function sessionLine(row: SessionRow, now: number): string {
  return `${row.title} · ${STATE_TEXT[row.state]} · ${formatElapsed(now - row.updatedAt)}没动`
}

/**
 * 鼠标悬停时那几行：先给总数，再一台主机一行，最后列出正在跑的会话。
 * 已结束的会话不往悬浮窗里塞，悬浮窗放不下，去面板看。
 */
export function buildTooltip(snapshot: Snapshot, onlyHostId: string | null = null, limit = 12): string {
  const groups = onlyHostId
    ? snapshot.groups.filter((group) => group.hostId === onlyHostId)
    : snapshot.groups
  const total = groups.reduce((sum, group) => sum + group.sessions.length, 0)
  const active = groups.reduce((sum, group) => sum + group.working + group.attention, 0)

  const lines: string[] = []
  if (onlyHostId) {
    const group = groups[0]
    if (!group) return '这台主机还没问到'
    if (!group.online) return `${group.label} 现在连不上，数字是上一轮的`
    lines.push(`${group.label}: ${total} 个会话，${active} 个进行中`)
  } else {
    lines.push(
      `共 ${total} 个会话，${active} 个进行中${snapshot.attention > 0 ? `（${snapshot.attention} 个等人处理）` : ''}`
    )
    for (const group of groups) {
      const count = group.online
        ? `${group.sessions.length}${group.working + group.attention > 0 ? `（${group.working + group.attention} 进行中）` : ''}`
        : '连不上'
      lines.push(`${group.label}: ${count}`)
    }
  }

  let shown = 0
  for (const group of groups) {
    for (const row of group.sessions) {
      if (row.state === 'done') continue
      if (shown >= limit) break
      lines.push(`  · ${onlyHostId ? '' : `${group.label} `}${sessionLine(row, snapshot.at)}`)
      shown += 1
    }
  }
  if (active === 0) lines.push('现在没有进行中的会话')
  else if (active > shown) lines.push(`  …另外 ${active - shown} 个进行中没列出`)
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

/** 单台主机自己指定的颜色，优先于按状态取的那一档。 */
export function hostTone(tones: Map<string, Tone>, hostId: string, label: string): Tone | null {
  const byId = tones.get(hostId.toLowerCase())
  if (byId) return byId
  const byShort = hostId.startsWith('runtime:') ? tones.get(hostId.slice('runtime:'.length).toLowerCase()) : undefined
  if (byShort) return byShort
  return tones.get(label.toLowerCase()) ?? null
}

/** 状态栏要显示的条目：一个总数 + 每台主机一个 `名字: 数量`。 */
export function buildStatusItems(
  snapshot: Snapshot,
  tones: Tones,
  perHost: Map<string, Tone> = new Map()
): StatusItem[] {
  const items: StatusItem[] = [
    {
      id: 'total',
      text: `会话 ${snapshot.total}${snapshot.active > 0 ? ` (${snapshot.active})` : ''}`,
      tone: snapshot.attention > 0 ? tones.attention : snapshot.active > 0 ? tones.running : tones.idle,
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
    const active = group.working + group.attention
    const stateTone: Tone = !group.online
      ? tones.idle
      : group.attention > 0
        ? tones.attention
        : group.working > 0
          ? tones.running
          : tones.idle
    items.push({
      id: HOST_ITEM_IDS[index],
      text: group.online
        ? `${group.label}: ${group.sessions.length}${active > 0 ? ` (${active})` : ''}`
        : `${group.label}: 连不上`,
      tone: hostTone(perHost, group.hostId, group.label) ?? stateTone,
      tooltip: group.online ? buildTooltip(snapshot, group.hostId) : `${group.label} 现在连不上，数字是上一轮的`,
      visible: true
    })
  }

  return items
}

// ---------------------------------------------------------------------------
// worker 主体
// ---------------------------------------------------------------------------

type SlotBindings = (string | null)[]

function createRuntime(orca: OrcaWorkerApi) {
  let snapshot: Snapshot | null = null
  let focusHost = ''
  let slotHosts: SlotBindings = new Array(HOST_SLOTS).fill(null)
  let lastStatus = ''
  let names = new Map<string, string>()
  let namesReadAt = 0
  let intervalSeconds = 5
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let scanning = false
  let again = false
  let debounce: ReturnType<typeof setTimeout> | null = null
  let aliases = new Map<string, string>()
  /** 面板里改过的主机名（hostId → 名字），存在插件自己的 storage 里。 */
  let renames = new Map<string, string>()
  let tones: Tones = { ...DEFAULT_TONES }
  let hostTones = new Map<string, Tone>()
  let pluginKey: string | null = null
  /** 上一轮各主机的结果；某台这一轮问不到时先拿它顶着。 */
  const lastByHost = new Map<string, HostFetch>()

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

  /** 这台 Orca 认得哪些机器：先问 `host list`，问不到就退回 `agent list` 自带的 hostScope。 */
  async function resolveTargets(): Promise<HostTarget[]> {
    try {
      const parsed = parseJson(await runCli(['host', 'list', '--json'])) as CliHostList
      const list = hostsFromList(parsed.result?.hosts ?? [])
      if (list.length > 0) return list
    } catch (error) {
      log(`问主机清单失败：${String(error)}`)
    }

    try {
      const local = await agentList(null)
      const fallback: HostTarget[] = [{ hostId: 'local', selector: null, name: '本机' }]
      for (const host of parseHostScope(local)) {
        fallback.push({ hostId: host.hostId, selector: host.selector, name: host.hostId })
      }
      for (const host of lastByHost.values()) {
        if (!fallback.some((target) => target.hostId === host.hostId)) {
          fallback.push({ hostId: host.hostId, selector: host.selector, name: host.hostId })
        }
      }
      return fallback
    } catch (error) {
      log(`问本机会话失败：${String(error)}`)
      const cached = [...lastByHost.values()].map((host) => ({
        hostId: host.hostId,
        selector: host.selector,
        name: host.hostId
      }))
      return cached.length > 0 ? cached : [{ hostId: 'local', selector: null, name: '本机' }]
    }
  }

  async function loadRenames(): Promise<void> {
    try {
      const raw = await orca.storage.get(RENAMES_KEY)
      const next = new Map<string, string>()
      if (raw && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof value === 'string' && value.trim()) next.set(key, value.trim())
        }
      }
      renames = next
    } catch (error) {
      log(`读自定义主机名失败：${String(error)}`)
    }
  }

  /** 面板里给主机改名；名字为空就恢复默认。 */
  async function renameHost(input: { hostId: string; label: string }): Promise<{ snapshot: Snapshot | null }> {
    const hostId = String(input?.hostId ?? '')
    if (!hostId) return { snapshot }
    const label = String(input?.label ?? '')
      .trim()
      .slice(0, 24)
    const next = new Map(renames)
    if (label) next.set(hostId, label)
    else next.delete(hostId)
    renames = next
    try {
      const record: Record<string, string> = {}
      for (const [key, value] of next) record[key] = value
      await orca.storage.set(RENAMES_KEY, record)
    } catch (error) {
      log(`保存自定义主机名失败：${String(error)}`)
    }
    lastStatus = ''
    await refresh('重命名主机')
    return { snapshot }
  }

  async function scan(): Promise<Snapshot> {
    if (Date.now() - namesReadAt > 300_000) {
      names = await environmentNames()
      namesReadAt = Date.now()
    }

    const targets = await resolveTargets()
    const hosts: HostFetch[] = await Promise.all(
      targets.map(async (target) => {
        try {
          const answer = await agentList(target.selector)
          return {
            hostId: target.hostId,
            selector: target.selector,
            agents: answer.result?.agents ?? [],
            online: true
          }
        } catch (error) {
          log(`问 ${target.selector ?? '本机'} 的会话失败：${String(error)}`)
          return {
            hostId: target.hostId,
            selector: target.selector,
            // 连不上时保留上一轮的数据，状态栏不闪回 0。
            agents: lastByHost.get(target.hostId)?.agents ?? [],
            online: false
          }
        }
      })
    )

    lastByHost.clear()
    for (const host of hosts) lastByHost.set(host.hostId, host)

    return buildSnapshot({ hosts, aliases, environmentNames: names, renames, now: Date.now() })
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
    }, 500)
  }

  async function resolvePluginKey(): Promise<string> {
    if (pluginKey) return pluginKey
    try {
      const parsed = JSON.parse(await runCli(['plugin', 'list', '--json'])) as CliAnswer & {
        result?: { plugins?: { pluginKey?: string }[] }
      }
      const match = (parsed.result?.plugins ?? []).find((entry) =>
        String(entry.pluginKey ?? '').endsWith(`.${PLUGIN_ID}`)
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

  /**
   * 跳到会话：本机先按会话 id 找到终端并聚焦（精准落到那个 pane）；
   * 都不成或者远程，就打开它所在的工作区——远程工作区也是同一条路。
   */
  async function focusSession(input: {
    hostId: string
    workspaceId: string
    orcaSessionId: string
  }): Promise<{ focused: boolean; via: 'terminal' | 'workspace' | 'none' }> {
    const workspaceId = input.workspaceId || ''
    if (input.hostId === 'local' && input.orcaSessionId) {
      try {
        const answer = (await orca.host.call('agents.list', { workspaceId })) as {
          agents: { terminalId: string | null; sessionId?: string | null }[]
        }
        const hit = answer.agents.find(
          (agent) => agent.terminalId && agent.sessionId && agent.sessionId === input.orcaSessionId
        )
        if (hit?.terminalId) {
          const result = await orca.host.call('terminal.focus', { terminalId: hit.terminalId })
          if (result.focused) return { focused: true, via: 'terminal' }
        }
      } catch (error) {
        log(`按会话找终端失败：${String(error)}`)
      }
    }
    if (!workspaceId) return { focused: false, via: 'none' }
    try {
      await orca.host.call('workspace.open', { workspaceId })
      return { focused: true, via: 'workspace' }
    } catch (error) {
      log(`打开工作区失败：${String(error)}`)
      return { focused: false, via: 'none' }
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
  orca.panels.handle('session.focus', async (input) => focusSession(input))
  orca.panels.handle('host.rename', async (input) => renameHost(input))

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

  orca.events.on('agent.status.changed', () => {
    refreshSoon()
  })

  orca.settings.onDidChange(({ key }) => {
    if (
      key === 'intervalSeconds' ||
      key === 'hostAliases' ||
      key === 'pluginKey' ||
      key.startsWith('tone') ||
      key === 'hostTones'
    ) {
      void loadSettings().then(schedule)
      if (key === 'hostAliases' || key === 'hostTones' || key.startsWith('tone')) {
        lastStatus = ''
        void refresh('显示设置变化')
      }
    }
  })

  async function begin(): Promise<void> {
    await loadSettings()
    await loadRenames()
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