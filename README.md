# 主机会话监控（Orca 插件）

底部状态栏按主机显示**进行中**的会话数；点状态栏或右侧栏的「主机会话」，列表按主机会列出会话标题；点标题就跳到那个会话。

## 长什么样

- 状态栏左侧：`进行中 3`，后面跟着每台主机一小块 `本机 2`、`10.10.11.101 1`（最多 7 台，多的主机只出现在汇总项的悬停提示里）。
- 灰色 = 只是有会话在跑；橙色 = 有会话卡在「等你处理 / 等确认」。
- 点汇总项打开列表；点某台主机的那一块，打开列表并只看这一台。
- 列表里按主机分组，每一行是 `标题` + 状态徽章 + `工作区 · agent · 已跑多久`；点一行就跳过去。

## 会话怎么算「进行中」

数据来自 Orca 自己的宿主接口：`workspace.list` 拿工作区和主机，`agents.list` 拿每个工作区里的 agent 会话，`state` 不是 `done` 的都算进行中（`working` 在跑，`blocked` / `waiting` 等人）。`agent.status.changed` 事件一到就立刻重算，平时按设置里的间隔兜底刷新。

为了不把每个工作区都问一遍：默认只问上一轮有会话的工作区，加上事件点过名的；工作区超过 25 个时每 12 轮再全量对一次。工作区少的时候直接全量。

## 点标题跳到会话

- 终端型会话：`terminal.focus`，直接定位到那个 pane。
- 聊天型会话：Orca 把聊天当 pane 而不是 terminal，插件接口（1.4.306，宿主 API 1.10）里没有「按会话聚焦」的方法，所以退到 `workspace.open`，切到它所在的工作区，面板上会写一句说明。这是接口边界，不是懒得做。

## 点状态栏怎么打开列表

插件接口没有「打开自己的面板」的方法，所以 worker 会调用 Orca 自带命令行：`<Orca>/resources/app.asar.unpacked/out/cli/index.js plugin open <插件标识> --panel host-session-monitor`。插件标识默认自动识别（`plugin list` 里以 `.host-session-monitor` 结尾的那个），识别不到就用 `local.host-session-monitor`；设置里可以手填。

命令行找不到或调用失败时，插件会发一条通知请你点右侧栏的图标，日志里有原因。

## 设置

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `intervalSeconds` | 5 | 兜底刷新间隔，2–120 秒。事件仍然会立刻触发刷新。 |
| `hostAliases` | 空 | 每行一个 `主机ID=显示名`，例如 `ssh-1795065428504-5ldgbt=debian12`。配对环境不写时显示环境名（如 `10.10.11.101`），本机显示「本机」。 |
| `pluginKey` | 空 | 一般留空，点状态栏打不开面板时才需要填。 |

## 需要的权限

`workspace:read`、`workspace:write`（聚焦终端 / 打开工作区）、`agent:read`、`storage:own`、`settings:own`、`notifications:show`。

## 代码结构

- `src/worker.ts`：统计、状态栏、命令、跳转、打开面板。纯逻辑（`buildSnapshot` / `hostLabel` / `parseAliases` / `locateCli`）都导出，方便测。
- `src/panel.tsx`：右侧栏面板（components UI），只负责画和发请求。
- `src/protocol.ts`：面板 ↔ worker 的请求/事件契约，两端共用。
- `src/panel.test.tsx`、`src/worker.test.ts`：`orca plugin test .`
- `src/panel.check.ts`：`orca plugin check .`

```sh
orca plugin validate .      # 清单校验
orca plugin test .          # 单测
orca plugin check .         # 每个场景渲染一次面板
orca plugin dev load .      # 加载到 Orca（改代码热重载）
orca plugin logs local.host-session-monitor
orca plugin shot local.host-session-monitor --status-bar
```

`npx tsc -p .` 需要联网装 `typescript` 与 `@types/node`（worker 用了 `node:child_process` / `node:fs` / `node:path`），本机没装，所以类型检查没跑；运行时和测试都不依赖它。