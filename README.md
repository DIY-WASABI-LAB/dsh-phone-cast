# dsh-phone-cast（DSH 完整界面 / 会话信息同步，兼容旧界面投射）

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

> **0.6.0 起，Windows 同步端 1.3.6 与 Android DIY-GO 1.7.4 都使用原版完整 DeepSeek Harness 界面，通过 `op:"info"` 的 `webRpc/webFetch/webBundle/stream*` 与 DSH 的 HostTunnel 通信，只传 JSON 与事件流；Android 已删除本地预设内容页，只保留连接设置与隐藏 info 桥。** 同一台 PC 的 `18780` 接口可以同时供 Android 与 Windows 连接，不再只服务一个客户端。旧的 `op:"sync"` 屏幕投射协议仅保留给 1.4.x 及更早客户端。
>
> **官网：https://jiemoai.work/ — 模型装载器也在这个页面。**
>
> 模型装载器下载与说明：https://jiemoai.work/diyai-loader.html
>
> **本地优先（当前整改）：能提前放到客户端的全部本地预置/持久缓存（Harness 前端 JS/CSS/字体/图标、插件 UI 包、模型目录、默认配置、模板文案、已同步历史与会话骨架、已下载附件/文件快照、静态能力清单等），P2P 只传无法预知的实时关键增量（用户输入/指令、模型流式 token/新消息、任务进度/审批/错误/连接状态、小型控制回执、按需读取的单个文件增量）。插件侧默认开启 `localFirst`：`webBundle` 返 `local_asset_required`；可预置的全量/静态 RPC（如 `session/list`、`session/search`、`session/page`、`models/catalog`、插件/市场/设置目录等）返 `local_data_required`；`webFetch` 的导出/变更/diff/上传等重路线返 `local_data_required`；允许的 RPC 响应上限 128 KiB、webFetch 响应上限 128 KiB、单次 streamPoll 最多 200 条且批量字节预算 128 KiB，单条事件超预算返 `stream_event_too_large`（历史快照应本地化）。本机只读入口 `/v1/local/info` 仅回环+Bearer，禁用写入、上传、命令执行与事件回答。`hello.capabilities.deliveryPolicy` 返回完整策略与限额。原有 info 动作中 `list`/`models` 在 `localFirst` 下同样返回 `local_data_required`，`open`/`poll`/`web`/`manage` 等响应超过 128 KiB 返回 `response_too_large`。**
>
> 配套手机 App：**DIY-GO**（包名 `work.jiemoai.diygo`）；Windows 同步端与插件下载：https://jiemoai.work/diygo/

**本插件是 DSH 完整界面/会话同步桥，不是模型服务。** 它在「模型装载器」的槽位 4「API 转发（书库、P2P 同用）」后面提供本机 OpenAI 兼容入口，接口背后有两条通道：

- **完整 Harness / info 通道（当前默认）**：插件通过 DSH 的 HostTunnel 和认证 cookie 提供会话、工作区、插件、自动化任务、模型、附件上传、用户问题/审批、插件资源（`webRpc/webFetch/webBundle/stream*`）以及原有 `hello/list/open/poll/send/create/cancel/archive`。Windows 同步端和 Android 的完整 Harness 界面用这条通道；不需要启动无头浏览器，不传屏幕帧。
- **旧 `op:"sync"` 屏幕投射通道（仅 1.4.x 及更早客户端）**：首次请求页面时启动无头 Chromium 内核浏览器，登录 DSH 并把页面截成 JPEG、转发点击/滚动/输入。这条旧通道只为兼容保留，1.5.0/1.3.0 默认不请求。

手机 App 是独立工程 `dsh-phone-cast-app/`，当前产品名为 **DIY-GO**（包名 `work.jiemoai.diygo`），配套版本为 **1.7.4**；Windows 同步端配套版本为 **1.3.6**。当前范围包含 DSH 完整原版界面、附件上传与模型选择；Android 不再提供本地预设会话界面，不含其他 AI 平台的本地 UI。装载器 P2P 首次连接前，需要手机在 DIY-GO 的「设置 → P2P 信令 → 管理电脑授权」里输入电脑端显示的 8 位授权码；这是 PC 访问信令的授权门禁，不是 DSH 插件接口。授权后，PC 创建/加入 8 位字母+数字房间，手机用房间号 + Key 加入，同一房间内的已授权端点自动互联，不再做逐端配对/白名单/信任。

## 安装与仓库

- GitHub 仓库：https://github.com/DIY-WASABI-LAB/dsh-phone-cast
- Release 下载（含完整发布包）：https://github.com/DIY-WASABI-LAB/dsh-phone-cast/releases/tag/v0.6.3
- 从 GitHub 安装到 DSH profile：`dsh plugin --profile <profile> add github:DIY-WASABI-LAB/dsh-phone-cast`
- 从 Release zip 安装：先解压 `dsh-phone-cast-0.6.3.zip`，再执行 `dsh plugin --profile <profile> add ./dsh-phone-cast-0.6.3`

## 在 DSH 里的实际行为

- 插件启动时只监听 `127.0.0.1:18780`（可在插件 config 中改 `port`）。它不会把端口暴露到局域网。
- **本机控制接口默认强制认证（默认拒绝）**：`/health`、`/v1/*`、`/p2p/*` 全部要求 `Authorization: Bearer <token>`（`/p2p/page` 的一次性入口令牌会换取 HttpOnly + SameSite=Strict 的 `/p2p` 会话 Cookie，隐藏页脚本与信令代理也走认证）。不会出现未配置 `authToken` 时直接放行的情况。
- 未显式配置 `authToken` 时，插件首次启动会生成 32 字节随机令牌并保存到本用户目录的 `dsh-phone-cast.token`（Windows：`%LOCALAPPDATA%\DiyGoSync\dsh-phone-cast.token`；macOS：`~/Library/Application Support/DiyGoSync/dsh-phone-cast.token`；Linux：`~/.config/diygo-sync/dsh-phone-cast.token`，可用 `authTokenFile` 或环境变量 `DSH_PHONE_CAST_TOKEN_FILE` 覆盖路径）。令牌文件不会通过任何 HTTP 接口返回。
- 完整 Harness/info 通道懒查找 DSH 的 `webTunnel`/`connection` 服务，用 DSH 进程的启动令牌（`ctx.connection.authenticatedUrl(...)`）换取登录 cookie，再经 HostTunnel 转发请求；正常不需要无头浏览器。
- 旧 `op:"sync"` 屏幕投射路径第一次真正请求页面时才启动无头浏览器；Headless 使用独立配置，不打开可见窗口，也不读写你正在用的浏览器配置；插件卸载时会结束它。
- 插件激活不硬依赖 `webApp` / `connection` 服务：服务存在时按请求懒查找，缺失时激活仍能完成，投射请求会返回明确错误；也可用 config 的 `webUrl` 指定 DSH Web 地址。这样在 DSH 服务启动顺序不同、或暂时没有 Web 运行时的环境里不会把整个插件加载拖垮。
- 默认视口 `480×853`（竖屏手机布局）、`deviceScaleFactor: 2`，所以手机收到的帧是 `960×1706` 像素；JPEG 质量 70。手机 App 会在每次同步命令里带 `viewport`（当前手机的有效屏幕 CSS 尺寸和缩放），插件按请求调整 Headless 页面；DIY-GO 用这个把 DSH 页面铺满整屏。没有带 `viewport` 的旧客户端仍使用 config 默认值。窄屏下 DSH 会切换紧凑布局并折叠侧边栏；插件的窄屏样式把 DSH 左上角侧栏按钮呈现为 DeepSeek 手机端常见的两条横线，点开后就是 DSH 原生完整侧栏（插件不替换其内容）。同步响应返回 `sidebarOpen`，DIY-GO 1.3.1 据此在侧栏展开时自动隐藏自己的输入把手和设置圆点。
  - 帧的 `w`/`h` 是像素尺寸；输入坐标仍是 0–1 归一化坐标，所以 `deviceScaleFactor` 不影响手机端点击映射。
  - 每请求 `viewport` 的合法范围是 320–2560 CSS 像素宽/高、倍率 1–3；超出范围会被忽略。画面会在视口变化后先等待约 150ms 再截图。
- 提供两个 OpenAI 外观的路由：`GET /v1/models` 和 `POST /v1/chat/completions`（以及 `GET /health`、`/v1/loader*`、`/p2p/*`），全部要求 Bearer 认证或已认证的 P2P 页面 Cookie。模型 id 是 `dsh-screen`，它不是聊天模型：普通聊天请求会得到 400，必须是手机端的同步命令 JSON。
- 同一个 `18780` 接口可以同时服务多个客户端（Android + Windows，或直连 + P2P 转发）；插件不维护“唯一当前客户端”锁。并发请求共享一个 HostTunnel/WebTunnel，并按 streamId 多路复用；多个客户端可以同时保持 `$events` 与各类流。

## 配置

安装后默认配置由 bundle patch 写入（`phone-cast` 行）：

```yaml
- id: phone-cast
  name: '@local/dsh-phone-cast'
  config:
    port: 18780
    model: dsh-screen
    width: 480
    height: 853
    deviceScaleFactor: 2
    jpegQuality: 70
    desktopMark: true
```

可选项：

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | `18780` | 本机监听端口（只绑定 `127.0.0.1`） |
| `model` | `dsh-screen` | 暴露给装载器的模型 id；改后要在装载器重新「拉取」 |
| `width` / `height` | `480` / `853` | 默认无头浏览器视口（CSS 像素）；请求带 `viewport` 时以请求为准 |
| `deviceScaleFactor` | `2` | 默认帧设备像素倍率（1–3）；请求带 `viewport.deviceScaleFactor` 时以请求为准 |
| `jpegQuality` | `70` | JPEG 质量 25–95；越低越省 P2P 带宽 |
| `settleMs` | `100` | 输入后到截图前的等待时间 |
| `desktopMark` | `true` | 给 Headless 页面注入最小 DSH Desktop 预加载标记（`window.dshDesktop.protocolVersion=1`），使「用量统计」等只在桌面端挂载的客户端插件也出现在手机投射页；在 ≤900px 页面里会隐藏用量统计的首页概览覆盖层，让手机首页保持干净，完整用量统计页仍可打开。设为 `false` 可保持纯浏览器 Web UI（使用统计入口也会消失） |
| `browserPath` | 自动查找 | 指定 Chromium 内核浏览器可执行文件，或 PATH 中的命令名（如 `msedge`、`chrome`、`chromium`） |
| `webUrl` | 自动 | 手动指定 DSH Web 根地址时使用；仍会调用 `authenticatedUrl` 加启动令牌 |
| `authToken` | 空 | 留空时自动生成并复用本机令牌文件；显式填写则强制使用该值作为 `Authorization: Bearer <token>`，不再读写令牌文件。所有本机路由默认都需要认证 |
| `authTokenFile` | 空 | 自定义自动生成令牌文件的路径；留空使用 `%LOCALAPPDATA%\DiyGoSync\dsh-phone-cast.token`（受 `DSH_PHONE_CAST_TOKEN_FILE` 环境变量影响）。显式配置 `authToken` 时忽略 |
| `localFirst` | `true` | 本地优先：拦截可预置静态/全量数据经 P2P 搬运，只放行小体积实时增量；见上方「本地优先」说明 |
| `maxRpcResponseBytes` | `131072`（128 KiB） | `localFirst` 下允许的单个 `webRpc` 结果上限，超出返 `response_too_large` |
| `maxFetchRequestBytes` / `maxFetchResponseBytes` | `131072` / `131072` | `localFirst` 下 `webFetch` 请求体/响应体上限，超出返 `request_too_large` / `response_too_large` |
| `maxStreamPollEvents` / `maxStreamPollBytes` | `200` / `131072` | `localFirst` 下 `streamPoll` 单批条数/批量字节预算；单条事件超预算返 `stream_event_too_large`，历史快照需改本地读取 |

## 浏览器与环境兼容

- 自动查找 Windows / macOS / Linux 上常见的 Edge、Chrome、Chromium、Brave、Vivaldi、Opera 安装位置，也会查找 PATH、Playwright 缓存以及各平台的 Beta / Dev / Canary 路径；找到第一个可用的 Chromium 内核浏览器。
- 可选环境变量：`DSH_PHONE_CAST_BROWSER`、`CHROME_PATH`、`EDGE_PATH`、`CHROMIUM_PATH`；`BROWSER` 只在它指向 Chromium 内核浏览器时采用。`browserPath` 也可以直接写命令名。
- 统一使用通用 `--headless`，不依赖新版才有的 `--headless=new`；Linux 会加 `--disable-dev-shm-usage`，root 会话或设置 `DSH_PHONE_CAST_NO_SANDBOX=1` 时会加 `--no-sandbox`。
- Headless 启动参数带 `localhost`、`127.0.0.1`、`[::1]` 的代理绕过，避免系统代理劫持本机 DSH Web。
- 环境里必须有可用的 Chromium 内核浏览器；没有时接口返回 502，并提示安装浏览器或设置 `browserPath`。DSH 自带 Electron 不会作为独立浏览器被拉起，避免干扰正在运行的 DSH。

## 在模型装载器里配置

1. 打开「模型装载器」→ 模型4 的 API 转发面板（槽位4）。
2. 在三条线上 API 配置里选一条空位（或替换一条）：启用，Base URL 填
   `http://127.0.0.1:18780/v1`，Key 填插件令牌（默认从 `%LOCALAPPDATA%\DiyGoSync\dsh-phone-cast.token` 读取；若配置了 `authToken` 则填该值）。模型装载器同步更新后会自动读取该令牌文件，届时可不再手填；旧版装载器不会自动读取，必须手填，否则 `/health`、`/v1/models`、`/v1/chat/completions` 与 `/v1/loader/register` 会返回 401。
3. 点「拉取」，模型下拉里会出现 `dsh-screen`；选中它。
4. 需要时把该条设为默认，然后点「装载并切换」/启动槽位4。
5. 装载器远程互联页连上房间；PC 首次使用信令前由手机端在「管理电脑授权」输入电脑屏幕上的 8 位授权码；授权后手机端 App 用同一 8 位房间号 + Key 加入，同房间已授权端点自动互联，不再做逐端配对/白名单/信任。
6. 手机端用同一个装载器 P2P 网关调用模型 `s4:dsh-screen` 即可。手机 App 会自动从 `/api/models` 里寻找它。
7. 也可以不用 P2P：把槽位4的服务模式切到「局域网」或「IPv6 直连」，点「复制直连密钥」，手机端填地址和密钥；手机 App 会走槽位4 API Hub 的 `/v1/models` 和 `/v1/chat/completions`，模型 ID 为 `dsh-screen`。若手机端直接连 `18780`（例如模拟器 `10.0.2.2:18780` 或端口转发），在直连密钥中填插件令牌文件里的令牌（或显式配置的 `authToken`），否则会返回 401。

## 0.6.3 复查修复（当前）

- `localFirst` 和 `maxFetchRequestBytes` / `maxFetchResponseBytes` / `maxRpcResponseBytes` / `maxStreamPollEvents` / `maxStreamPollBytes` 现在会进入规范化配置并真正生效；`localFirst: false` 可关闭本地优先，自定义限额会传入 WebTunnel 与 InfoHostAdapter。
- 本机只读入口 `/v1/local/info` 补齐上行流门禁：`allowWrites: false` 时 `terminal/attach` 的 `streamOpen`、`streamSend`、`streamEnd` 均返回 `write_disabled`，不能再经只读入口向终端写入。
- `streamPoll` 对 `kind: "end"` / `"error"` 终止事件返回 `done: true`，避免客户端不清理流元数据。
- P2P 页面客户端只在真实 `connected` 时报告 `joined`；`waiting` / `negotiating` 报告 `reconnecting`，`negotiating` 超过 15 秒主动重入房，并忽略旧链路实例的迟到事件。
- 本版本随附 `dsh-phone-cast-0.6.3.zip`。

## 0.6.2 本地优先 P2P 限流与只读入口修复

- `localFirst` 默认开启（仍可通过配置关闭）：`webRpc` 中 42 项可本地预置的全量/静态方法（如 `session/list`、`session/search`、`session/page`、`models/catalog`、插件/市场/设置目录等）返回 `local_data_required`；`webBundle` 返回 `local_asset_required`；`webFetch` 的 `export`、`changes`、`present`、`upload` 等重路线返回 `local_data_required`。
- 原有 info 动作 `list`、`models` 在 `localFirst` 下同样返回 `local_data_required`，不再经 P2P 传会话/模型目录；`open`、`poll`、`web`、`manage` 等 legacy 动作结果超过 128 KiB 时返回 `response_too_large`。
- 放行的 RPC/webFetch 响应上限 128 KiB，单次 `streamPoll` 最多 200 条且批量字节预算 128 KiB，单条事件超预算返回 `stream_event_too_large`。
- 本机只读入口 `/v1/local/info` 严格禁用写入、上传、命令执行与事件回答（`allowEventAnswers` 不再被硬编码放行），`settings/mutate` 返回 `write_disabled`、`$events/result` 返回 `method_denied`。
- P2P 页面客户端区分 DataChannel 与链路关闭，离线 5 秒看门狗重连，`closed` 后重建实例。
- 本版本随附 `dsh-phone-cast-0.6.2.zip`。

## 0.6.1 本机接口默认强制认证

- 本机 `18780` 的 `/health`、`/v1/*`、`/p2p/*` 全部默认要求认证，不存在未配置 `authToken` 时直接放行的路径。
- 未显式配置 `authToken` 时自动生成 32 字节随机令牌并写入本用户令牌文件（默认 `%LOCALAPPDATA%\DiyGoSync\dsh-phone-cast.token`，不会通过 HTTP 返回）；显式 `authToken` 优先且不落盘。
- `POST /p2p/page?token=...` 先校验一次性页面令牌，再设置 HttpOnly + SameSite=Strict 的 `/p2p` 会话 Cookie 并跳转到不带令牌的地址；Cookie 请求继续校验同源。
- 新版 Windows 同步端与模型装载器会自动读取同一令牌文件并附带 `Authorization: Bearer`；直接连 `18780` 的客户端需填令牌文件内容或显式配置的 `authToken`，旧版客户端会收到 401。
- 本版本随附 `dsh-phone-cast-0.6.1.zip`。

## 0.6.0 多端与完整功能白名单

- 多客户端：已实测 Android 1.6.0（直连 `http://10.0.2.2:18780/v1`）与 Windows 1.3.1（直连 `http://127.0.0.1:18780/v1`）同时连接同一个 `dsh-phone-cast` 插件，两端均加载完整 Harness、工作区与真实会话列表；Android 插件页、设置页、自动化任务页同时可操作，没有客户端互斥。Windows 1.3.1 的本机检测顺序为插件 `18780` → 装载器 API Hub `1237`，Android 1.6.0 可直连或经装载器 P2P。
- 白名单补齐：0.6.0 在原有会话/工作区/插件/自动化/模型/附件/账户/审批问答基础白名单上，新增 `officeKit/generation`、`officeKit/render`（文档预览）、`subagents/prompt`、`subagents/interruptByUser`（子智能体交互）、`credentials/set`、`credentials/unset`（模型与网页搜索供应商密钥设置）、`account/reportNotificationEvent`、`account/startSignIn`、`account/cancelSignIn`、`account/signOut`（账号菜单与通知）。
- 同时完善 Android 端 1.6.0 的完整 Harness 内置快照：当前 boot manifest 的 83 个客户端插件 bundle 与 `index.json`；Android 启动完整 Harness 的 info 请求中不再有 `webBundle` 请求。
- 仍属装载器侧的限制：远程网关的 `/api/chat` 按槽位串行，P2P 下多请求需要客户端用自己的发送队列适配；不等于插件不能同时服务多个客户端。客户端直连 18780 不经过该队列。
- 本版本随附 `dsh-phone-cast-0.6.0.zip`。

## info 信息协议（0.6.0 起，当前）

传输路径与旧协议相同：直连为 `POST http://127.0.0.1:18780/v1/chat/completions`（经槽位4 API Hub 时使用 `http://127.0.0.1:1237/v1/chat/completions`，模型 `dsh-screen`），P2P 为装载器 `POST /api/chat`（模型 `s4:dsh-screen`）；`stream:false`，唯一 user 消息是下面这个 JSON 字符串：

```json
{ "v": 1, "op": "info", "action": "list" }
```

响应内容位于 `choices[0].message.content`（直连）或网关 `/api/chat` 的 `text`（P2P），内容本身仍是 JSON。所有成功响应都有 `"ok":true`、`"op":"info"` 和对应 `action`；失败时 `ok:false`，`error:{code,message}`。

| action | 参数 | 返回/行为 |
|---|---|---|
| `hello` | — | `v:1`、`actions[]`、`service`、`model`、`projection` |
| `list` | — | `workspaces[]`、`sessions[]`（id/title/workspaceId/workspaceTitle/updatedAt/running/agentAvailable/blank） |
| `open` | `sessionId`、可选 `limit`（默认 40，最大 120） | `session`、`state`、`cursor`、`messages[]`、`total`、`hasMore`、`limit` |
| `poll` | `sessionId`、`afterSeq`、可选 `limit` | 序号未变时 `changed:false`；变化时返回完整最近一页 `messages` 与新 `cursor`，并始终返回 `state` |
| `send` | `sessionId`、`text` | 解析 agent 后以 `mode:"queue"` 提交用户消息，返回 `accepted:true` |
| `create` | `workspaceId` 或 `cwd`（二选一；都不给则用默认工作区） | 创建会话并返回 `sessionId`、`workspaceId` |
| `cancel` | `sessionId` | 取消当前轮次，返回 `accepted` |
| `archive` | `sessionId` | 停止活动并归档会话，返回 `archived:true` |
| `models` | 可选 `sessionId` | 返回完整 `catalog`（提供商/模型/推理强度）及该会话当前 `selected` |
| `selectModel` | `sessionId`、`provider`、`model`、可选 `reasoningEffort` | 调用 `sessionController.selectModel` 切换当前会话模型，返回 `selected` |

消息由 `sessionQuery.inspectSession(...).deriveMessages()` 转换，保留 user/assistant/tool 的文本、思考、工具调用与工具结果、图片/文件元数据；系统/开发者提示和插件注入的内部提醒不会显示。长文本、思考、工具参数/结果有截断上限，完整历史与高级管理仍在电脑端 DSH 中查看。`state` 包含 `active/running/pendingInput/queue`；`pendingInput` 非空表示会话在等待电脑端回答或确认，预设端只展示状态。

`GET /health` 的 `info` 字段给出 `{protocol:1,actions:[...]}`，便于客户端确认插件能力。旧客户端的 `op:"sync"` 投射协议继续保留，但 DIY-GO 1.6.0 / 同步端 1.3.1 不再调用它，也不发送键鼠输入。

完整 Harness 的读写 RPC 与 event 流白名单集中在 `lib/info-host-adapter.js`：除会话/工作区/设置/自动化外，当前放行插件管理与插件市场、模型供应商与配置、账户/通知/余额、权限预设、Agent 预设、文件引用/URL 查找、技能 `skills/list`、会话反馈 `sessionFeedback/record`、`job/list` / `job/follow` 流、账户 watch、远端访问、session/terminal 观察流、子智能体、文档预览 `officeKit`，以及 credentials 和 account 的登录/通知写入方法；`/api/session.uploadFileBinary` 上传和 `/api/session.export` 导出由 `webFetch` 处理。修改白名单后需要重新启用 `include:phone-cast` 插件才能让运行中的宿主加载新代码。

## 手机端同步命令（旧屏幕投射协议，保留兼容）

以下是 0.4.x 及更早客户端使用的界面投射同步协议：传递界面帧、输入事件、控制指令和视口参数，不执行对话推理。新客户端请使用上面的 `op:"info"`。

P2P 路径是经装载器代理的 `POST /api/chat`，模型用 `s4:dsh-screen`；直连路径是槽位4 API Hub 的 `POST /v1/chat/completions`，模型用 `dsh-screen`。两者 `stream` 都设 `false`，唯一一条 user 消息内容是：

```json
{
  "v": 1,
  "op": "sync",
  "force": true,
  "viewport": {
    "width": 360,
    "height": 786,
    "deviceScaleFactor": 2
  },
  "inputs": [
    { "t": "tap", "x": 0.52, "y": 0.31 },
    { "t": "scroll", "x": 0.5, "y": 0.5, "dx": 0, "dy": 0.35 },
    { "t": "text", "text": "请检查工作区", "submit": true },
    { "t": "key", "key": "Escape" },
    { "t": "reload" },
    { "t": "control", "name": "plugins" }
  ]
}
```

`x`/`y` 都是 0–1 的归一化坐标。`force: true` 会强制返回当前帧（首次连接/重连时使用）。

`text` 的可选 `submit` 用于手机输入法的“发送”语义：

- 如果当前焦点在 DSH 的可编辑控件上，文字填入该控件；如果焦点不在可编辑控件上，先回落到 DSH 对话输入框（`contenteditable`、通常是底部的聊天输入框）。
- 只有 `submit: true` 且目标是对话输入框时，写入后才追加一次 Enter；目标是设置页字段、搜索框、插件配置框等时只填入文字，不自动回车。
- 没有 `submit` 或 `submit: false` 时只填入文字。即使目标是其他字段，也可以继续用 `{"t":"key","key":"Enter"}` 或 App 的「远程按键」单独发键。

响应里 `text` 是 JSON 字符串：

```json
{
  "v": 1, "ok": true, "w": 960, "h": 1706, "seq": 12,
  "changed": true, "frame": "<base64 jpeg>",
  "title": "DeepSeek Harness", "url": "http://127.0.0.1:.../",
  "sidebarOpen": false,
  "ts": 1790000000000
}
```

`changed` 为 false 时 `frame` 为 null，客户端保留上一帧。`sidebarOpen` 表示 DSH 左侧完整侧栏（或它在窄屏下的抽屉）是否处于展开状态，供手机端避让；它在 ≤900px 视口才可能为 true。注意：API Hub 会清洗 `<think>` 之类的思考标签，插件已经避免在帧字段里使用这类文本。

### 手机端 DSH 菜单控制

`t: "control"` 让手机直接打开 DSH 自带的侧栏页面，而不需要手机先精确点中很小的侧栏按钮：

| `name` | 打开的内容 |
|---|---|
| `sidebar` | DSH 侧栏（工作区与会话列表）；已展开时不重复点击 |
| `plugins` | 插件（安装、启用、配置插件） |
| `automation` | 自动化任务 |
| `more` | 侧栏「更多」菜单 |
| `usage` | 使用统计 / 用量统计（需要 `desktopMark` 和已启用的 usage-stats 客户端） |

- 控制逻辑会被动等侧栏展开；先按中文/英文可访问标签查找，侧栏按钮再用 `.panelRow` 结构兜底。打开的仍是 DSH 真实页面，之后手机端点击、滚动、文字输入都可以直接操作里面的字段和开关。
- 插件默认注入 `window.dshDesktop = { protocolVersion: 1 }` 的最小预加载标记。DSH 的 usage-stats 等客户端只在桌面端挂载；有了这个标记，它们也会出现在 Headless 投射页里。这个对象不是完整的 Electron preload，只提供协议版本字段；不需要桌面专有面板时可在 config 设 `desktopMark: false`。
- 在 ≤900px 的投射视口里，插件会额外隐藏 usage-stats 的首页概览覆盖层（`.dshus-home-overlay`），让手机上的新建会话首页保持普通聊天首页；完整用量统计页不受影响，仍可从侧栏或 DSH 菜单打开。宽屏保留首页概览。
- 插件同时在 ≤900px 视口里把 DSH 自身的左上角侧栏按钮（`button[data-sidebar-opener]`）显示成两条横线；点击它展开的是 DSH 的原生侧栏，不需要 `control` 指令。DIY-GO 1.3.1 的左上角双横线入口就是这个原生侧栏，展开后显示完整电脑端侧栏；侧栏展开时 App 靠 `sidebarOpen` 隐藏自己的浮动入口。
- 例：`{"t":"control","name":"plugins"}` 会打开真实 DSH 插件页；DIY-GO 底部「输入 / DSH 菜单」的快捷按钮就是发送这些指令。

## 限制与安全

- 这个通道只把**渲染后的页面**投过去；手机不能在本地选择文本或操作浏览器地址栏，所有页面交互都以 PC 上的页面为准。
- 投射画面里的输入框是远程页面的一部分，Android 手机输入法无法直接挂到这张“图片”上。DIY-GO 提供一个原生输入框，把手机输入法文字转发给当前聚焦的 DSH 输入控件或 DSH 对话输入框；`submit` 的回车规则见上。
- 插件只监听回环；远程 P2P 访问依赖装载器现有 P2P 网关、8 位房间号 + Key 和手机对 PC 的信令授权；局域网/IPv6 直连由装载器槽位4 API Hub 和直连密钥负责，不暴露插件端口。
- 无头浏览器以 DSH 的 owner 身份运行，能看到 owner 看到的页面内容。只给可信手机授权；不要把装载器房间码给不可信设备。
- 如果装载器没有运行、P2P 未连接、API 转发槽位未启动，或 PC 尚未被手机授权，手机端只会看到连接/投射错误，不会看到页面内容。
- 需要本机有 Chromium 内核浏览器；自动查找失败时用 `browserPath` 或环境变量指定。无头浏览器不可用时接口返回 502。
- 每次启动浏览器需要几秒；后续轮询是增量/按需抓帧。

## 当前验证

- 0.6.0 与 Android 1.6.0 / Windows 1.3.1 多端验证：同一台 PC 的 1237 未运行，Windows 同步端自动直连 `127.0.0.1:18780`，Android 模拟器直连 `10.0.2.2:18780`，两端同时进入完整 Harness 并加载真实工作区/会话列表；Android 端完整 Harness 的插件页、设置页、自动化任务页和模型页均无错误，blob/data 与 2,097,473 B 大文件下载哈希校验通过。完整 Harness 启动 info trace 未见 `webBundle`，`/plugins/` 全部命中 APK 内缓存。
- 白名单新增的 `officeKit`、`subagents`、`credentials`、账号登录/通知相关方法已随插件 0.6.0 加载；实际审批/提问事件本轮未单独触发，事件应答白名单（`$events/result`、`userQuestions/attachWait`、`userQuestions/answer`）保持开启。
- 0.6.0 之前的本机验证：本机（Windows / Edge 148）已用新的无硬注入代码验证：插件激活不再要求启动时已有 `webApp` / `connection`，首次请求时通过 `ctx.get` 懒查找这两个服务，DSH 登录地址正常生成；`POST /v1/chat/completions` 返回 `720×1572` 帧。
- 同一次验证确认浏览器自动发现选中 Edge，启动参数为通用 `--headless`（不再是 `--headless=new`），并带有本机地址代理绕过；`viewport: 360×786@2x` 得到 `720×1572` 帧。
- 手机 App 在一次屏幕旋转后分别传入 `786×360@2x`、`360×786@2x`，插件都返回对应帧；大 CSS 视口时 App 会主动降到 1x，插件使用请求值。
- 已通过临时 API Hub（绑定 0.0.0.0、`/v1` 路由、上游指向本机插件）验证直连路径：`GET /v1/models` 返回 `dsh-screen`，`POST /v1/chat/completions` 返回帧。
- 已在本机 DSH 0.2.2-rc.5 中验证 `control`：`sidebar` 打开工作区/会话侧栏，`plugins` 打开插件管理，`automation` 打开自动化任务，`more` 打开侧栏更多菜单，`usage` 在注入桌面标记后打开用量统计；这些页面都以 360×786 帧正常返回，手机继续用原有 tap/scroll/text 操作。DIY-GO 1.2.0 的底部 DSH 菜单按钮逐项验证过；1.3.0 在 Android 13 模拟器上以真实触摸复测了键盘打开时点“自动化任务”工具格、并通过 HTTP 验证完整用量统计页仍可打开。
- 插件 0.4.0 的输入语义已在本机验证：`text` 在 DSH 对话输入框聚焦时插入成功；焦点在 `BODY` 时插件自动聚焦 DSH 对话输入框并插入；`submit: true` 的 Enter 路径用隔离 `contenteditable` 验证收到一次 Enter。为避免污染真实会话，本轮没有把测试文字发送到真实 DSH 对话。
- 1.3.0 的 `desktopMark` 窄屏样式在 360×786 和 786×360 上验证：用量统计首页覆盖层 computed display 为 `none`，完整用量统计页不受影响；宽屏（>900px）仍保留概览。
- 已实际打开 DSH 插件管理页确认插件显示介绍以「官网：https://jiemoai.work/（模型装载器也在这个页面）」开头；图标/标题和 README 详情文件也由插件资源提供。插件图标已换成与 DIY-GO 1.3.2 一致的原创图标（浅灰圆角底、深蓝 G、青色立方体）。
- 0.4.1 相对 0.4.0 把插件标题/介绍/协议措辞改为「界面投射 / 界面投射工具」，新增 ≤900px 下 DSH 左上角双横线侧栏按钮样式、`sidebarOpen` 响应字段，并更新了插件图标。与 DIY-GO 1.3.1/1.3.2 搭配验证：左上角双横线打开 DSH 原生完整侧栏；侧栏展开时 App 隐藏把手和设置圆点；`sidebarOpen` 在 360×786 侧栏展开/收起时分别为 true/false。功能代码（输入/控制/帧）没有改动。
- DIY-GO 1.3.2 补齐装载器 P2P 首次配对的手机端授权（真实信令 + 临时 PC 身份验证了取码、approve、PC 入房、列表和 revoke）；装载器端已有 8 位码与 `/link/pair/*` 接口，插件端无改动。测试 PC 授权已撤销。
- 已通过 P2P 测试 PC 网关验证 `/api/models`、`/api/chat` 非流式帧传输；P2P 真实装载器界面仍需要在目标环境配置后验证。
- Linux / macOS 浏览器路径和旧版 Chromium 只做了代码兼容，没有在对应系统上实跑；英文/其他语言 DSH 侧栏标签没有实跑（中文标签实测，另有英文标签和结构兜底）。与真实模型装载器槽位4/远程互联页的 UI 整链路，以及真实手机，仍需要在目标环境配置后验证。手机端验证状态见 `dsh-phone-cast-app/README.md`。
