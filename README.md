# agy-remote-wecom

[![npm](https://img.shields.io/npm/v/agy-remote-wecom)](https://www.npmjs.com/package/agy-remote-wecom)
[![license](https://img.shields.io/npm/l/agy-remote-wecom)](LICENSE)

![agy-remote-wecom](assets/hero.png)

> Control local Antigravity (`agy`) CLI and background ACP sessions from WeCom (企业微信) on your phone: switch or resume sessions, send prompts and attachments, approve tool calls, switch models, and receive results. Docs and commands are in Chinese.

在手机企业微信里遥控本机 Antigravity (`agy`)——通过企微智能机器人长连接直连，无需公网服务器，凭证与数据全部留在本地。

- **随时续聊 / 远程开工**：切换终端或后台会话、恢复历史会话，支持文字、图片与文件
- **卡片审批与产物回传**：需要授权的工具调用推送企微卡片确认，完成后回传结果与产物
- **多任务不串线**：引用推送回复即自动路由到对应会话，并行任务互不干扰
- **开箱即用**：交互式终端向导一键完成配置、插件注册与绑定

## 准备条件

- **macOS 或 Linux**（Linux 通过 systemd 用户实例管理后台服务；容器等无 systemd 的环境可用 `agy-remote run` 前台常驻）、**Node.js ≥ 22**、**Antigravity CLI (`agy`)**（已验证 1.5.9+）
- 一个专用的**企业微信智能机器人**：工作台 → 智能机器人 → 创建机器人 → **API 模式 → 使用长连接**，获取 `BotID` 与 `Secret`（同一机器人仅允许一条长连接，请勿共用）

## 快速开始

```sh
npm install -g agy-remote-wecom
agy-remote
```

1. 按终端向导填入 `BotID` 与 `Secret`（本地 `0600` 权限保存），自动注册 `agy` 插件并启动后台服务。
2. 终端会显示 **6 位绑定码**，在手机企微单聊机器人发送该绑定码即完成绑定。
3. 之后仅接受主人单聊消息；随时可再运行 `agy-remote` 配置常用目录别名、默认终端与偏好。

<details>
<summary>安装细节与常见问题（<code>command not found</code> / 跳过自动初始化）</summary>

- **自动初始化**：安装时 `postinstall` 会生成 `~/.config/agy-remote-wecom/config.json`、注册 `agy` 插件，并在检测到 `~/.local/bin` 存在且无同名冲突时写入轻量启动器（兼容 `nvm` 懒加载等场景，卸载时自动清理）。如需跳过，可设 `AGY_REMOTE_SKIP_POSTINSTALL=1` 或加 `--ignore-scripts`，之后运行 `agy-remote` / `agy-remote setup` 同样会完成初始化。
- **`agy-remote: command not found`**：可直接用 `npx agy-remote-wecom` 启动，或将 npm 全局目录加入 `~/.zshrc`：
  ```sh
  echo 'export PATH="$(npm prefix -g)/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
  ```

</details>

## 手机上用

选中会话后直接发送文字、图片或文件即可对话（图片/文件可先发，5 分钟内补发文字合并投递，单批最多 10 件、单件 ≤ 100 MiB）。未选会话时消息会暂存并弹卡片让你选择或新建，无需重发；引用某条推送回复会自动路由到对应会话。

| 命令 | 中文 | 作用 |
|---|---|---|
| `ls` | `活跃会话` | 查看并切换正在运行的终端或后台会话 |
| `n` | `创建会话 [目录] [消息]` | 打开新终端标签页启动 `agy` |
| `nb` | `创建后台会话 [目录] [消息]` | 不开终端，在后台（`agy acp`）启动会话 |
| `h` | `历史会话 [关键词]` | 检索并恢复 `agy` 历史会话 |
| `model` / `think` | `模型 [关键词]` / `思考强度` | 切换模型或思考强度（`low`/`medium`/`high`） |
| `status` / `stop` | `状态` / `停止` | 查看状态与上下文占用 / 中断当前任务 |
| `help` / `help all` | `帮助` / `更多帮助` | 查看常用命令与全部进阶命令 |

> 中文命令与参数间需保留空格：例如 `思考强度 high`、`模型 flash` 是命令，`模型flash` 会作为普通消息发出。

<details>
<summary>更多手机端命令（权限模式、目录、命名、插话、产物、用量等）</summary>

| 命令 | 中文 | 作用 |
|---|---|---|
| `mode` | `模式 [default/accept-edits/auto/plan]` | 切换后台会话权限模式（终端在电脑按 `Shift+Tab`） |
| `cd` | `目录 [别名或路径]` | 切换新建会话的默认工作目录 |
| `name` | `命名 [名称 \| auto \| off \| model <id>]` | 手动改名、重新生成标题、切换命名模型或关闭自动命名 |
| `steer` | `插话 <内容>` / `纠偏 <内容>` | 终端运行中插入纠偏指令，无需中断重来 |
| `art` | `产物` / `查看产物` | 查看或下载当前会话生成的文档/图片产物 |
| `recap` | `回顾` | 推送当前会话上一轮完整提问与最终回复 |
| `compact` | `压缩 [说明]` | 压缩后台会话上下文（需当前后台会话支持） |
| `remote` / `mute` | `关注` / `取关` | 开启全部终端任务完成推送 / 静音电脑端发起的任务推送 |
| `usage` / `quota` | `用量` / `额度` | 按模型分组查看剩余额度与重置时间（`用量 刷新` 强制刷新） |
| `restart idle` / `restart cancel` | `重启 空闲` / `重启 取消` | 预约或取消空闲切换 |
| `restart` | `重启 [force]` | 重启本地服务 |

</details>

## 电脑端配置与 CLI

运行 `agy-remote` 可在终端交互菜单完成全部配置；在 `agy` 对话框输入 `/remote` 也可随时唤出状态提示与常用命令（0 Token）。配置文件位于 `~/.config/agy-remote-wecom/config.json`（支持 `//` 注释，保存即热生效；完整字段见 [config.example.json](config.example.json)）。

| 命令 | 作用 |
|---|---|
| `agy-remote` | 打开终端交互式配置菜单 |
| `agy-remote setup` / `bind` | 引导初始化 / 重新生成 6 位绑定码并更换主人 |
| `agy-remote config` / `edit` | 查看生效配置 / 用系统编辑器打开并自动校验 |
| `agy-remote status` / `usage` | 查看守护进程与活跃会话 / 查询模型剩余额度 |
| `agy-remote alias [别名] [目录 \| rm 别名]` | 管理目录别名，供手机「创建会话」「目录」使用 |
| `agy-remote name [名称 \| auto \| off \| model]` | 管理会话自动命名与终端标签标题 |
| `agy-remote start \| stop \| restart [force]` | 管理后台服务（`run` 可在前台运行） |
| `agy-remote install-plugin` / `uninstall` | 安装或更新 `agy` 插件 / 停止服务并卸载插件 |

<details>
<summary>进阶说明：会话自动命名、权限审批与边界</summary>

- **会话自动命名**：默认按首条输入生成短标题并同步到终端标签页（`⠋` 运行中 / `·` 完成 / `×` 失败）。未配置 API Key 时自动使用零延迟本地提取；如需 AI 中文短标题，可在 `config.json` 的 `tabTitle` 中填入任意 OpenAI 兼容接口地址与 `$环境变量` API Key（纯 HTTP 请求，不建临时会话）。
- **权限审批与交互**：自动遵循 `~/.gemini/antigravity-cli/settings.json` 中的 `toolPermission: "always-proceed"` 与 `permissions.allow`；其余需要确认的工具调用按 `remoteConfirm`（默认 `ask-then-allow`，超时 10 分钟）推卡片到手机。终端会话中手机发起的轮次触发提问时，会推送单选/多选卡片到手机作答并回传继续执行。
- **平台与安全边界**：支持 **macOS（launchd）与 Linux（systemd --user）** 的后台服务；容器或没有 systemd 用户会话的环境可通过 `agy-remote run` 前台运行；电脑休眠或断网期间离线；后台会话继承本机 `agy` 环境，具备读写文件与执行命令能力。
- **卸载**：先运行 `agy-remote uninstall` 停止服务并移除插件，再卸载 npm 包；`~/.config/agy-remote-wecom/` 下的配置与日志按需手动清理。

</details>

## Linux 支持

Linux 下后台服务由 **systemd 用户实例**管理（macOS 用 launchd），命令与 macOS 完全一致：

```sh
npm install -g agy-remote-wecom
agy-remote config edit    # 填 botId / secret
agy-remote start          # 写 unit 并 enable --now
agy-remote status         # 健康检查
agy-remote stop | restart | uninstall
```

- unit 文件：`~/.config/systemd/user/agy-remote-wecom.service`（遵循 `XDG_CONFIG_HOME`），`Restart=always` + `RestartSec=10`，日志仍写到 `~/.config/agy-remote-wecom/service.log`
- 未登录也要常驻：`loginctl enable-linger $USER`
- **容器 / 没有 systemd 用户总线**：`agy-remote start` 会直接报错并提示，改用 `agy-remote run` 前台运行（可放在 tmux/screen 里）
- 终端联动：Linux 上可用 `tmux` / `wezterm` / `kitty`；Ghostty、iTerm2、Terminal.app 的适配依赖 macOS AppleScript，`auto` 会自动跳过，无可用终端时新建会话降级为后台 `agy acp` 会话

## 支持的终端

支持 **Ghostty、cmux、iTerm2、WezTerm、kitty、tmux、Terminal.app**（其中 Ghostty / iTerm2 / Terminal.app 仅 macOS）。默认 `auto` 自动探测当前运行中的终端；屏幕锁定或无可用终端时可改为创建后台会话。

<details>
<summary>终端配置与投递支持</summary>

在 `config.json` 中设置 `terminal`，保存即生效：

| 终端 | `terminal` | 要求 | 空闲终端无焦点投递 |
|---|---|---|---|
| Ghostty | `ghostty` | macOS；≥ 1.3，允许自动化控制 | 支持（≥ 1.4） |
| cmux | `cmux` | `cmux ping` 可用 | 支持 |
| iTerm2 | `iterm` | macOS；允许自动化控制 | 支持 |
| WezTerm | `wezterm` | 跨平台，`wezterm cli list` 可用 | 支持 |
| kitty | `kitty` | 跨平台，开启远控并填写 `kittySocket` | 支持 |
| tmux | `tmux` | ≥ 3.0（跨平台），可用 `tmuxSession` 指定会话 | 支持 |
| Terminal.app | `terminal` | macOS 自带 | 仅运行中续跑，空闲时提示未投递 |

`auto` 自动选择，`none` 仅使用后台会话。

</details>

重启时只自动恢复 5 分钟内、目标未变、尚未开始投递且没有附件或引用歧义的单条普通文字。命令和审批不自动重放。若收到投递状态不确定的提示，请先查看会话再决定是否重发。待补充说明的附件可跨重启保留 5 分钟。运行目录中的 `inbound-*.json` 按机器人和主人隔离，可能包含待处理的文字和附件路径，处理完即清除。

## 源码运行与开发

```sh
git clone https://github.com/lukeinx/agy-remote-wecom.git
cd agy-remote-wecom
npm ci --ignore-scripts
./bin/remote.mjs          # 直接运行
```

```sh
npm run check             # 语法检查与单测
npm run check:public      # 公开发布安全检查
npm run check:linux       # Linux 环境自检
agy plugin validate ./plugin
```

## 许可

MIT，见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。


## 空闲升级与链路指标

更新本机代码后，企微发送 `重启 空闲`，发送 `重启 取消` 可撤销。首次从不支持预约的旧版本升级，需要先在空闲时按原方式加载一次。预约只在本次进程内有效。等待期间继续接收消息，任务、审批、待补说明的附件和待发队列清空后再切换。也可以用 `agy-remote upgrade` 和 `agy-remote upgrade cancel`，需由系统服务托管。

运行 `agy-remote metrics` 查看最近 24 小时内保留样本的 P50、P95、重试和断连统计。每次成功回包单独计数，接收到企微确认包含排队、处理及发件箱等待，终点是 SDK 发送成功。手机展示耗时不在统计范围。分段耗时可能重叠。运行目录中的 `metrics.jsonl` 最多保留两份，每份 256 KiB，只有随机关联号、事件、时间和结果标记，无消息内容、身份和密钥。写入失败时丢弃指标，继续处理消息。
