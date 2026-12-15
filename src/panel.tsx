// 右侧栏面板：按主机列出全部会话（进行中的排前面），点标题直接跳过去。
// 无构建步骤：Orca 加载时把类型剥掉、把 JSX 编译掉。
import {
  atom,
  Badge,
  Button,
  EmptyState,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Skeleton,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { AgentState, SessionRow, Snapshot } from './protocol'

/** worker 最近一次统计；null 表示还没拿到。 */
const snapshot = atom<Snapshot | null>(null)
/** 从状态栏某台主机点进来时的筛选；空串 = 全部。 */
const focusHost = atom('')
/** 正在跳转的那一行。 */
const busyKey = atom<string | null>(null)
/** 出错时的提示。 */
const errorText = atom<string | null>(null)
/** 正在改名的主机与输入框里的字。 */
const renameHostId = atom<string | null>(null)
const renameText = atom('')
/** 只看进行中的（已结束的收起来）。 */
const onlyActive = atom(false)
/** 不是错误、但值得说一句的提示。 */
const noticeText = atom<string | null>(null)

const STATE_LABEL: Record<AgentState, string> = {
  working: '在跑',
  blocked: '等你处理',
  waiting: '等确认',
  done: '已结束'
}

function stateTone(state: AgentState): 'accent' | 'warning' | 'success' | 'neutral' {
  if (state === 'working') return 'accent'
  if (state === 'blocked' || state === 'waiting') return 'warning'
  return 'neutral'
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function refresh(): Promise<void> {
  set(errorText, null)
  try {
    const answer = await plugin.request('sessions.refresh')
    set(snapshot, answer.snapshot)
    set(focusHost, answer.focusHost || '')
  } catch (error) {
    set(errorText, `刷新失败：${reason(error)}`)
  }
}

async function jump(row: SessionRow): Promise<void> {
  set(busyKey, row.key)
  set(errorText, null)
  set(noticeText, null)
  try {
    const result = await plugin.request('session.focus', {
      hostId: row.hostId,
      workspaceId: row.workspaceId,
      orcaSessionId: row.orcaSessionId
    })
    if (!result.focused) set(errorText, '没跳过去：这个会话可能已经关掉了，或者窗口不在工作区页面。')
    // 聊天会话在 Orca 里不是终端，插件接口只到工作区一级，这里说清楚，免得以为点错了。
    else if (result.via === 'workspace') set(noticeText, '已切到它所在的工作区，聊天窗在右侧。')
  } catch (error) {
    set(errorText, `跳转失败：${reason(error)}`)
  } finally {
    set(busyKey, null)
  }
}

async function saveName(hostId: string): Promise<void> {
  set(errorText, null)
  try {
    const answer = await plugin.request('host.rename', { hostId, label: read(renameText) })
    if (answer.snapshot) set(snapshot, answer.snapshot)
    set(renameHostId, null)
    set(renameText, '')
  } catch (error) {
    set(errorText, `改名失败：${reason(error)}`)
  }
}

/** 打开面板时跑一次；订阅到 ctx.subscriptions 的东西随面板关闭一起结束。 */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('sessions.changed', (payload) => {
      set(snapshot, payload.snapshot)
      set(focusHost, payload.focusHost || '')
    })
  )
  void plugin
    .request('sessions.snapshot')
    .then((answer) => {
      set(snapshot, answer.snapshot)
      set(focusHost, answer.focusHost || '')
    })
    .catch((error) => set(errorText, `取数据失败：${reason(error)}`))
}

export default function Panel() {
  const current = read(snapshot)
  const focus = read(focusHost)
  const busy = read(busyKey)
  const activeOnly = read(onlyActive)
  const renaming = read(renameHostId)
  const renameValue = read(renameText)
  const error = read(errorText)
  const notice = read(noticeText)

  if (!current) {
    return (
      <Stack gap="md">
        <Heading level={2}>主机会话</Heading>
        {error ? (
          <Text tone="danger" size="xs">
            {error}
          </Text>
        ) : null}
        <Skeleton shape="text" lines={4} label="正在统计会话" />
      </Stack>
    )
  }

  const scoped = focus ? current.groups.filter((group) => group.hostId === focus) : current.groups
  const groups = activeOnly
    ? scoped.map((group) => ({ ...group, sessions: group.sessions.filter((row) => row.state !== 'done') }))
    : scoped
  const shown = groups.reduce((sum, group) => sum + group.sessions.length, 0)
  const activeShown = groups.reduce((sum, group) => sum + group.working + group.attention, 0)
  const hidden = activeOnly ? scoped.reduce((sum, group) => sum + group.sessions.length, 0) - activeShown : 0
  const offline = current.groups.filter((group) => !group.online)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>主机会话</Heading>
          <Badge tone="neutral">{current.total} 个会话</Badge>
          <Badge tone={current.active > 0 ? 'accent' : 'neutral'}>{current.active} 进行中</Badge>
          {current.attention > 0 ? <Badge tone="warning">{current.attention} 等人</Badge> : null}
        </Row>
        <IconButton icon="refresh" label="刷新" tooltip="重新统计" onPress={() => void refresh()} />
      </Row>

      {current.groups.length > 0 ? (
        <Row gap="xs" wrap align="center">
          <Button variant={focus ? 'ghost' : 'solid'} size="xs" onPress={() => set(focusHost, '')}>
            全部: {current.total}
          </Button>
          <Button
            variant={activeOnly ? 'solid' : 'ghost'}
            size="xs"
            tooltip="把已经跑完的会话收起来"
            onPress={() => set(onlyActive, !activeOnly)}
          >
            只看进行中
          </Button>
          {current.groups.map((group) => (
            <Button
              key={group.hostId}
              size="xs"
              variant={focus === group.hostId ? 'solid' : 'ghost'}
              tone={group.attention > 0 ? 'warning' : 'neutral'}
              tooltip={`只看 ${group.label}`}
              onPress={() => set(focusHost, focus === group.hostId ? '' : group.hostId)}
            >
              {group.label}: {group.online ? group.sessions.length : '连不上'}
            </Button>
          ))}
        </Row>
      ) : null}

      {error ? (
        <Text tone="danger" size="xs">
          {error}
        </Text>
      ) : null}
      {notice ? (
        <Text muted size="xs">
          {notice}
        </Text>
      ) : null}

      {shown === 0 ? (
        <EmptyState
          icon="check"
          title="这台 Orca 上还没有会话"
          description={
            focus
              ? '这台主机上没有会话，切到「全部」看看别的主机。'
              : '在 Orca 里开一个聊天或终端 agent，这里马上就会出现。'
          }
        />
      ) : null}

      {groups.map((group) => (
        <Stack key={group.hostId} gap="xs">
          <Row justify="between" align="center">
            <Row gap="xs" align="center">
              <Text weight="semibold" size="sm">
                {group.label}
              </Text>
              <IconButton
                icon="edit"
                label="给这台主机改名"
                size="xs"
                tooltip="改个名字，只影响这里和状态栏"
                onPress={() => {
                  set(renameHostId, group.hostId)
                  set(renameText, group.label)
                }}
              />
            </Row>
            <Text muted size="xs">
              {group.online
                ? `${group.sessions.length} 个${group.working + group.attention > 0 ? ` · ${group.working + group.attention} 进行中` : ''}`
                : '连不上'}
            </Text>
          </Row>

          {renaming === group.hostId ? (
            <Row gap="xs" align="end">
              <Input
                label="主机名称"
                labelHidden
                value={renameValue}
                placeholder={group.label}
                maxLength={24}
                onChange={(value) => set(renameText, value)}
                onSubmit={() => void saveName(group.hostId)}
              />
              <Button size="xs" onPress={() => void saveName(group.hostId)}>
                保存
              </Button>
              <Button size="xs" variant="ghost" onPress={() => set(renameHostId, null)}>
                取消
              </Button>
            </Row>
          ) : null}

          {group.sessions.length > 0 ? (
            <List>
              {group.sessions.map((row) => (
                <ListItem
                  key={row.key}
                  icon="agent"
                  title={row.title}
                  current={busy === row.key}
                  onPress={() => void jump(row)}
                >
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={stateTone(row.state)}>{STATE_LABEL[row.state]}</Badge>
                    <Text muted size="xs" truncate>
                      {row.workspaceName}
                      {row.agent ? ` · ${row.agent}` : ''}
                    </Text>
                    <Text muted size="xs">
                      <RelativeTime at={row.updatedAt} /> 动过
                    </Text>
                    {busy === row.key ? <Text size="xs">跳转中…</Text> : null}
                  </Row>
                </ListItem>
              ))}
            </List>
          ) : (
            <Text muted size="xs">
              {group.online ? '这台机器上还没有会话。' : '连不上，先看不到它的会话。'}
            </Text>
          )}
          <Separator />
        </Stack>
      ))}

      {offline.length > 0 ? (
        <Text muted size="xs">
          {offline.map((group) => group.label).join('、')} 连不上，显示的是上一轮的数字。
        </Text>
      ) : null}

      {activeOnly && hidden > 0 ? (
        <Text muted size="xs">
          收起了 {hidden} 个已经跑完的会话。
        </Text>
      ) : null}

      {!activeOnly && activeShown === 0 && shown > 0 ? (
        <Text muted size="xs">
          现在没有进行中的会话，列出来的是已经跑完的。
        </Text>
      ) : null}

      <Text muted size="xs">
        更新于 <RelativeTime at={current.at} /> · 会话由 Orca 自己的 host list / agent list 提供
      </Text>
    </Stack>
  )
}