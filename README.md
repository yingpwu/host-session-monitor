# 主机会话监控（Orca 插件）

底部状态栏**右侧**按主机显示**进行中**的会话数；鼠标停上去会浮出正在运行的会话清单；点状态栏或右侧栏的「主机会话」，列表按主机会列出会话标题；点标题就跳到那个会话。

## 长什么样

- 状态栏右侧：`进行中: 3`，后面跟着**每一台连着的主机**一小块 `本机: 2`、`10.10.10.33: 0`、`10.10.11.101: 0`（最多 7 台，多的主机只出现在汇总项的悬停提示里）。位置是 Orca 的默认右对齐，也就是系统托盘图标左侧那一串。
- 主机清单 = 本机 + `orca-environments.json` 里每个已配对的远程 Orca 服务器 + 工作区里出现过的 hostId。**没有会话的主机也占一格，显示 `名称: 0` 并转灰**，这样一眼能看出哪几台连上了、哪台在干活。
- 鼠标停在汇总项上：浮出全部正在运行的会话（按主机分组，每行 `标题 · 状态 已跑多久`）；停在某一台主机上只浮出这一台的。
- 颜色随状态走，默认：绿色 = 有会话在跑，橙色 = 有会话在「等你处理 / 等确认」，灰色 = 空闲；三档都能在设置里改（见下）。
- 点汇总项打开列表；点某台主机的那一块，打开列表并只看这一台。
- 列表里按主机分组，每一行是 `标题` + 状态徽章 + `工作区 · agent · 已跑多久`；点一行就跳过去。

## 悬停浮窗的边界

插件接口里状态栏项只有 `text / icon / tone / tooltip / visible / command` 这几个字段，**没有 hover 事件，也不能在被点之前弹出自己画的窗口**。所以悬停浮出来的是 Orca 原生的提示框（把多行文本塞进 `tooltip`，换行符照样生效）：内容是按主机分好的会话清单，但样式跟随系统、没有按钮、延迟由 Orca 决定。真要点选跳转，还是点一下打开右侧栏列表。

## 会话怎么算「进行中」

数据来自 Orca 自己的宿主接口：`workspace.list` 拿工作区和主机，`agents.list` 拿每个工作区里的 agent 会话；远程主机名字读 `orca-environments.json`（宿主 API 没有「列出主机」的方法），`state` 不是 `done` 的都算进行中（`working` 在跑，`blocked` / `waiting` 等人）。`agent.status.changed` 事件一到就立刻重算，平时按设置里的间隔兜底刷新。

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
| `toneRunning` | 绿色 | 有会话在跑时状态栏文字的颜色。 |
| `toneAttention` | 橙色 | 有会话等你处理时的颜色，优先于「在跑」。 |
| `toneIdle` | 灰色 | 全部空闲时的颜色。 |
| `hostTones` | 空 | 单台主机指定颜色，每行一个 `主机=颜色`，如 `本机=橙`、`10.10.11.101=绿`。主机写状态栏显示的名字或主机 ID（`local`、`runtime:<id>`、`ssh:…`），颜色写 亮白/绿/橙/红/灰 或 accent/success/warning/danger/neutral。写了的主机固定用这个颜色，不再随会话状态变。 |
| `intervalSeconds` | 5 | 兜底刷新间隔，2–120 秒。事件仍然会立刻触发刷新。 |
| `hostAliases` | 空 | 每行一个 `主机ID=显示名`，例如 `ssh-1795065428504-5ldgbt=debian12`。配对环境不写时显示环境名（如 `10.10.11.101`），本机显示「本机」。 |
| `pluginKey` | 空 | 一般留空，点状态栏打不开面板时才需要填。 |

优先级：单台主机指定的颜色 > 按状态取的颜色（在跑 / 等人 / 空闲三档）。

颜色只能从 Orca 主题自带的五档里选（亮白 / 绿 / 橙 / 红 / 灰），插件接口不接受任意 HEX 色值——这是宿主 API 的限制，不是没做。实测当前 dark 主题下「亮白」那档就是正文亮色（看起来像白字），所以默认给了绿色。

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
## 安装到别的机器

仓库：https://github.com/yingpwu/host-session-monitor（每条主机的 Orca 各自装一份）

```sh
# 从仓库装（装成 <仓库owner>.host-session-monitor），首次会打印指纹，带 --approve 再跑一次
orca plugin install git@github.com:yingpwu/host-session-monitor.git
orca plugin install git@github.com:yingpwu/host-session-monitor.git --approve <指纹>

# 或者从本地文件夹装（装成 local.host-session-monitor），开发时用这个
orca plugin install /path/to/host-session-monitor --approve <指纹>
```

装完在 `设置 → 插件` 里确认是 running；状态栏右下角会多出 `进行中: N` 和每台主机一格。
