# Bot 链路监控（Orca 插件）

*Bot Monitor is a read-only Orca plugin that shows who your Orca bots are messaging, the chain each bot request travels, and the tasks in progress, with optional alerts for message directions you do not want. The interface and this README are in Chinese. Tested on macOS only.*

在 Orca 的右侧栏里看：

- **关系图**：只画 bot，以及 bot 之间的提问、转交和状态。名字下面是它派了多少个 worker。点一个 bot 展开它的 worker（一格一个，颜色是状态，悬停看名字），点连线看那些消息。最近 90 秒有消息的线会动。没有消息往来、也没派 worker 的 bot 单独排在图下面。
- **谁问谁**：表格，行是发出方，列是接收方，格子里是条数，可以只看提问、转交或状态。有违反沟通规则的消息的格子标红。点格子看消息。
- **链路**：一次 bot 请求从发起到转交、回复的每一跳（按 `bot_requests.root_key` 串起来，回复按 `messages.thread_id` 接上）。默认收起，点开看每一条。worker 的 Run 邮件默认不显示，底部按钮可以打开。
- **Tasks**：处理中、阻塞、等待、最近失败和完成的 task，包括 worker 正在做的，带谁派的、开始多久、心跳和进度备注。
- **消息**：最新消息流，默认只有 bot 之间的和违反沟通规则的，按钮可以加上 worker 和系统消息。
- **状态栏**：`N 个处理中 · M 条/10分钟`。最近 10 分钟有违反沟通规则的消息时，多一段 `K 条越界` 并变红。
- **越界提醒**：出现违反沟通规则的新消息时弹桌面通知（约 15 秒内），面板顶部也会提示最近 1 小时的越界消息。

## 隐私

插件会显示本机数据库里的消息标题和正文（task 的说明和进度备注也会显示）；只有一条越界消息时，桌面通知里带它的标题。这些内容只留在这台电脑上，插件不联网，也不上传任何东西。

插件**只读**：它以只读方式打开 `orchestration.db`，只调用 `orca bot list` 和 `orca bot chats` 两个列表命令来取 bot 名字和 chat，不发消息、不改任何东西。如果你配对了其他 Orca 电脑，`orca bot list` 这个命令本身会让 Orca 去询问它们；插件会丢掉返回的远程 bot。

## 安装

需要 Orca 1.4.280 或更新的版本。目前只在 macOS 上测试过，Windows 和 Linux 没有实际运行过。

先在 Orca → Settings → Plugins 点 **Turn on plugins**（第一次需要），然后在终端运行：

```sh
orca plugin install erow/orca-bot-monitor
# 第一次会停在 approval_required，并列出权限和一个 fingerprint，看过后再运行：
orca plugin install erow/orca-bot-monitor --approve <fingerprint>
```

Linux 上 Orca 的命令叫 `orca-ide`（`orca` 是 GNOME 的屏幕朗读器），上面和下面的命令都要换成它。

这是在本机运行代码的插件（trusted-worker），申请两项权限：`settings:own`（读写插件自己的设置）和 `notifications:show`（显示桌面通知，用于越界提醒）。装好后在右侧栏找到「Bot 链路监控」。

- 插件 key：`erow.bot-monitor`
- 出问题时看日志：`orca plugin logs erow.bot-monitor`
- 卸载：`orca plugin uninstall erow.bot-monitor`

## 设置（Settings → Plugins → Bot 链路监控）

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 面板刷新间隔 | 3 秒 | 面板多久向 worker 要一次新数据（1–60） |
| 默认时间窗口 | 24 小时 | 1–720 小时；面板上也能临时切换 1 小时到 7 天 |
| 显示 heartbeat 消息 | 关 | worker 的心跳消息很多，默认不画 |
| 沟通规则 | 空 | 每行写一条**不允许**的方向，`A -> B` 或 `A -> B : question,handoff`。命中的消息标红并提醒，不拦截 |
| 出现越界消息时弹桌面通知 | 开 | 只提醒新消息，插件启动前和改规则前的不补发 |
| orca 命令路径 | 空 | 留空时用 Orca 自带的命令；找不到时 Linux 用 `orca-ide`，其他系统用 `orca`。还是读不到就填完整路径。填了就原样使用（Linux 上旧默认值 `orca` 按留空处理） |
| orchestration.db 路径 | 空 | 留空时用 Orca 自己的配置目录（`ORCA_USER_DATA_PATH`），那里没有时用系统默认的 Orca 数据目录 |

规则里写 bot 的名字。`*` 是任意 bot，不含 worker、Orca 的系统通知和 bot 自己的 chat 之间的消息；`worker` 是任意 worker。不写类型就包括回复。看不懂的行和不存在的名字会在面板底部提示。

要真的**禁止** A 问 B，仍需要改 Orca 源码里的 `botRequestRefusal`，插件接口没有拦截 bot 消息的钩子。

## 它从哪里读

| 画面 | 表 |
| --- | --- |
| 连线、消息流 | `messages`（`from_handle → to_handle`、`type`、`read`） |
| bot 之间的请求和链路 | `bot_requests`（`purpose`、`depth`、`root_key`、`record` 里的 bot 名字） |
| Tasks | `tasks` + 每个 task 最新的 `dispatch_contexts`（`progress_note`、`last_heartbeat_at`、`depth`） |
| Run 和 coordinator | `runs` |

地址怎么认成节点：`orca_session_id:<id>` 按 `orca bot chats --all`（包括已关闭的 chat）认成 bot；`run:<id>` 认成这个 Run 的 coordinator（coordinator 是 bot 的 chat 时就是这个 bot）；`dispatch:<id>` 和 worker 的终端句柄认成 worker；`@all` 这类认成群组地址。

## 看不到的东西

- Subagent（比如 Claude Code 的 Task 工具）不经过 Orca 邮箱，数据库里没有记录。
- 配对的其他电脑或远程 runtime 上的 bot 不显示；它们的 Run 存在那台机器的数据库里，这里只看本机。
- 一直读不到 `orca` 命令时，只有 bot 请求本身还能认出 bot；回复、worker 归属和沟通规则会漏掉。面板底部会显示错误，请在设置里填写命令的完整路径。偶尔一次读取失败时沿用上次读到的名字，至少隔 5 秒后在下一次刷新时重试。

## 开发：从文件夹加载

改代码时可以直接加载源码文件夹，这样装的插件 key 是 `local.bot-monitor`：

```sh
orca plugin dev load <文件夹>
# 看过权限后：
orca plugin dev load <文件夹> --approve <fingerprint>
orca plugin logs local.bot-monitor
```

也可以在 Settings → Plugins 点 **Development folders…** 加入文件夹，再启用。

改用公开版时，先卸下开发文件夹（`orca plugin dev unload <文件夹>`），再安装，否则两份会同时运行、通知发两遍。设置是按 key 保存的，沟通规则等需要重新填一遍。

## 自测

```sh
node test/smoke.mjs
```

需要带 `node:sqlite` 的 Node（22.13 或更新）。它在临时目录里建和 Orca 同名同列的小数据库，用一个假的命令行脚本代替 `orca`，检查图、链路、task、worker 归属、规则、提醒和读取失败时的表现，并确认插件的连接写不进数据库。不会碰你真实的 Orca 数据。Windows 上跳过需要假脚本的检查。

## 许可

MIT，见 [LICENSE](LICENSE)。
