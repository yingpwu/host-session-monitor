# 主机会话监控（Orca 插件）

底部状态栏**右侧**按主机显示**会话数**（括号里是其中在跑的）；鼠标停上去浮出进行中的会话清单；点状态栏或右侧栏的「主机会话」，列表按主机列出**这台机器上真正有的全部会话**；点标题就跳到那个会话。

「会话」= Orca 自己 `agent list` 报出来的条目（聊天窗、终端里的 agent 都算），包括已经跑完但还留在 Orca 里的。数字对的是 Orca 里真有的东西，不是"猜一个可能在跑的数量"。

## 长什么样

- 状态栏右侧：`会话 56 (1)`，后面跟着**每一台连着的主机**一小块 `本机: 33 (1)`、`192.168.1.21: 16`、`192.168.1.31: 7`（最多 7 台，多的主机只出现在汇总项的悬停提示里）。括号里的数字是其中在跑 / 等人处理的。位置是 Orca 的默认右对齐，也就是系统托盘图标左侧那一串。
- 主机清单 = 本机 + 这台 Orca 连着的每一台远程 Orca（由 `host list` 报出来）。**没有会话的主机也占一格，显示 `名称: 0` 并转灰**，这样一眼能看出哪几台连上了、哪台在干活；某台连不上时写 `名称: 连不上`，数字保留上一轮。
- 鼠标停在汇总项上：浮出全部正在运行的会话（按主机分组，每行 `标题 · 状态 · 多久没动`）；停在某一台主机上只浮出这一台的。
- 颜色随状态走，默认：绿色 = 有会话在跑，橙色 = 有会话在「等你处理 / 等确认」，灰色 = 空闲；三档都能在设置里改（见下）。
- 点汇总项打开列表；点某台主机的那一块，打开列表并只看这一台。
- **给主机改名**：面板里每台主机标题右边有个铅笔按钮，写个自己认得的名字（如 `构建机`、`我的 Windows`），状态栏、筛选按钮、悬浮提示一起换；名字留空就恢复默认。名字存在插件自己的存储里，重启后还在，和 Orca 里配对时的名字互不影响。
- 列表里按主机分组，每一行是 `标题` + 状态徽章 + `工作区 · agent · 多久没动`；点一行就跳过去。进行中的排最前，已结束的按最后动过的时间往下排；顶部有「只看进行中」把跑完的收起来。

## 悬停浮窗的边界

插件接口里状态栏项只有 `text / icon / tone / tooltip / visible / command` 这几个字段，**没有 hover 事件，也不能在被点之前弹出自己画的窗口**。所以悬停浮出来的是 Orca 原生的提示框（把多行文本塞进 `tooltip`，换行符照样生效）：内容是按主机分好的会话清单，但样式跟随系统、没有按钮、延迟由 Orca 决定。真要点选跳转，还是点一下打开右侧栏列表。

## 会话从哪来

只用 Orca 自己的接口，不读它的配置文件、不猜：

```sh
orca host list --json                        # 这台 Orca 认得哪些机器，每台带现成选择器
orca agent list --json                       # 本机的会话
orca agent list --environment <名字> --json   # 每台已配对的远程 Orca 各跑一次
```

- `host list` 给出 `kind: local / ssh / environment` 三类机器：本机、SSH 主机、已配对的远程 Orca。插件只问本机 + `environment`（SSH 主机只是终端跑在哪儿，会话仍记在这台 Orca 名下，会出现在本机那一段里）。
- `agent list` 列的是 Orca 里的会话：聊天面板和终端里的 agent 都算，带 `state / title / workspace / worktreeId / orcaSessionId / updatedAt`。加 `--environment` 才看得到别的机器——CLI 的 `--help` 明写「Agents on other hosts are not listed here」。
- 主机显示名优先用 `host list` 里的 `name`（就是配对时起的名字），其次 `environment list`，再次别名设置。

`state` 不是 `done` 的都算进行中（`working` 在跑，`blocked` / `waiting` 等人）。`agent.status.changed` 事件一到就立刻重算，平时按设置里的间隔兜底刷新（默认 5 秒，每台一条命令并行跑，一次约 0.5 秒）。

两件事都踩过坑，别再走回头路：

- 宿主 API 的 `agents.list` 只看**本机**、只认 worktree 工作区，folder 工作区（Windows 上基本都是）直接报错——0.2.x 就是这样，Windows 连本机都是 0、远程永远 0。
- 光数 `state !== 'done'` 也不够：Windows 上一堆聊天跑完就是 `done`，全按"进行中"数会显示 0，看着像"没显示本机的会话"。所以状态栏给总数、括号里给进行中，面板里全都列。

## 点标题跳到会话

- 本机会话：先按会话 id 用 `agents.list` 找到它的终端，`terminal.focus` 直接定位到那个 pane。
- 聊天会话和所有远程会话：插件接口（1.4.306，宿主 API 1.10）里没有「按会话 / 按远程终端聚焦」的方法，退到 `workspace.open` 切到它所在的工作区（远程工作区也是同一条路，Orca 会让那台机器打开它），面板上会写一句说明。这是接口边界，不是懒得做。

## 点状态栏怎么打开列表

插件接口没有「打开自己的面板」的方法，所以 worker 会调用 Orca 自带命令行：`<Orca>/resources/app.asar.unpacked/out/cli/index.js plugin open <插件标识> --panel host-session-monitor`。插件标识默认自动识别（`plugin list` 里以 `.host-session-monitor` 结尾的那个），识别不到就用 `local.host-session-monitor`；设置里可以手填。

命令行找不到或调用失败时，插件会发一条通知请你点右侧栏的图标，日志里有原因。

## 设置

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `toneRunning` | 绿色 | 有会话在跑时状态栏文字的颜色。 |
| `toneAttention` | 橙色 | 有会话等你处理时的颜色，优先于「在跑」。 |
| `toneIdle` | 灰色 | 全部空闲时的颜色。 |
| `hostTones` | 空 | 单台主机指定颜色，每行一个 `主机=颜色`，如 `本机=橙`、`192.168.1.31=绿`。主机写状态栏显示的名字或主机 ID（`local`、`runtime:<id>`、`ssh:…`），颜色写 亮白/绿/橙/红/灰 或 accent/success/warning/danger/neutral。写了的主机固定用这个颜色，不再随会话状态变。 |
| `intervalSeconds` | 5 | 兜底刷新间隔，2–120 秒。事件仍然会立刻触发刷新。 |
| `hostAliases` | 空 | 每行一个 `主机ID=显示名`，例如 `ssh-1795065428504-5ldgbt=debian12`。配对环境不写时显示环境名（如 `192.168.1.31`），本机显示「本机」。面板里改的名字优先于这里。 |
| `pluginKey` | 空 | 一般留空，点状态栏打不开面板时才需要填。 |

优先级：单台主机指定的颜色 > 按状态取的颜色（在跑 / 等人 / 空闲三档）。

颜色只能从 Orca 主题自带的五档里选（亮白 / 绿 / 橙 / 红 / 灰），插件接口不接受任意 HEX 色值——这是宿主 API 的限制，不是没做。实测当前 dark 主题下「亮白」那档就是正文亮色（看起来像白字），所以默认给了绿色。

## 需要的权限

`workspace:read`（`agents.list` 要读工作区）、`workspace:write`（聚焦终端 / 打开工作区）、`agent:read`、`storage:own`、`settings:own`、`notifications:show`。

插件还会跑 Orca 自带的 CLI（`agent list` / `environment list` / `plugin open`），那是同一个应用自己的命令行，不需要额外权限。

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

## 换版本时注意

0.2.x 只看得见本机的 worktree 工作区；0.3.0 换成 `agent list` 覆盖了远程主机、folder 工作区和聊天会话；0.4.0 改成「全量会话 + 进行中标注」，主机清单改用 `host list`；0.5.0 加了面板里给主机改名。装到别的机器时权限、命令、状态栏项都没变，但代码变了，指纹会变，要重新 `--approve`。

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

装完在 `设置 → 插件` 里确认是 running；状态栏右下角会多出 `会话 N (M 进行中)` 和每台主机一格。
