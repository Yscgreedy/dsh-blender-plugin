# Antigravity 与通用 MCP（本地 stdio）

DSH 仍是主入口，按[仓库安装说明](../README.md)使用即可，不用另起 MCP。
本目录供其他宿主从源码接入，不在 DSH 的 npm 打包清单里。它复用同一个 Gateway 和 Blender Bridge，
不是第二个 Blender 插件，也不把 Gateway 的 HTTP 端口当作 MCP 地址。

## 选择宿主

- **Antigravity CLI、IDE 或其他 stdio 客户端**：传 `--profile=generic`。只注册与 DSH 同源的 7 个工具，不加载面板代码、不提供面板资源或审批接口。客户端即使声明支持 UI，也不会切换配置。
- **受信任的 Antigravity App**：保留原无参数启动方式（也可显式传 `--profile=antigravity`）。此模式额外提供 `blender_panel`（打开面板）、面板 HTML 和 `blender_panel_state`（只读状态）。面板只提供作业统计，不展示单个作业详情或全局视口预览。需要查看场景时，对已获授权的目标会话使用 `blender_see`。
- **建模工具不是只读的**。7 个工具包含 `blender_py` 等写入能力，仅连接受信任的本机宿主。不要把审批权限交给模型，也不要并用其他 Blender 侧的 MCP 插件。

**面板不能代替人工授权。** 审批、启动策略（manual/auto/deny）和协作锁仍由本人在连接同一 Gateway 的原生 DSH 会话面板或已有本地人工流程中处理。旧版的 `blender_panel_decide` 和 `blender_panel_policy` 不可用。

参见 Google 的 [MCP 配置](https://antigravity.google/docs/mcp/)和 [MCP Apps 支持范围](https://antigravity.google/docs/mcp-apps/)。

## 从完整源码构建

在与本说明同一版本的完整源码目录中运行以下命令。可以用 Git checkout，也可以解压对应提交或标签的 GitHub 源码归档（Release 页上的「Source code」）。不要用发行附件中 DSH 宿主的 `.tgz` 或 Blender Bridge 的 `.zip` 代替；两者都不包含通用 MCP 适配器。

需要 Node.js 24.9 或更高版本及 npm；`npm ci` 按锁文件安装构建和运行依赖。只跑通用模式，不用安装 DSH、构建面板或安装 Blender 插件。无头作业需要 Blender 可执行文件；普通 GUI 建模另需启用仓库自带的 Blender Bridge。

```sh
npm ci --legacy-peer-deps
npm run build
npm ci --prefix antigravity --ignore-scripts --omit=dev
```

需要 Antigravity 面板或完整协议测试时，再运行：

```sh
npm ci --prefix antigravity --ignore-scripts
npm run build --prefix antigravity
node --test antigravity/mcp-server.test.mjs
```

协议测试使用模拟 Gateway；它不代表已在 Antigravity App 或 Blender GUI 中验收。

## 核验通用无头链路

构建通用模式后，在仓库根目录运行：

```sh
node --test antigravity/mcp-headless.test.mjs
```

这是独立的冒烟测试，不依赖已运行的 DSH 或其他宿主。它在临时工作区启动真实 Gateway 和通用 stdio 进程，提交一条读取 Blender 版本的作业，再等待并收集结果；机器上没找到 Blender 时测试失败，可通过环境变量 `DSH_BLENDER_EXE` 指向实际的可执行文件。通过仅代表无头链路可用，不是 GUI 或整个项目的验收结论。

在自己的 MCP 客户端中复现时，使用同一个连接，按顺序调用 `blender_job`：

| 步骤 | 参数 | 看什么 |
| --- | --- | --- |
| 提交 | `{"action":"submit","kind":"headless","script":"import bpy; print(bpy.app.version_string)"}` | 第一条 JSON 文本回执的 `jobId`（同值字段 `job_id`）是句柄，不是成功结论。 |
| 等待 | `{"action":"wait","id":"<jobId>","timeout_ms":15000}` | 回执 `state` 到 `completed` 后再当作完成；仍在排队或运行就继续等同一个句柄。仅等待超时不取消作业，不用重新提交。 |
| 收集 | `{"action":"collect","id":"<jobId>"}` | 看 `state` 和输出文本中的版本或错误。无头作业的目录观察 `observed_outputs` 不证明产物归属。 |

这里的回执在 MCP `content` 首个 `type: "text"` 块内，是 JSON 字符串，不依赖客户端渲染后的文本。提交回执的 `next` 已带有 `wait` 和 `collect` 所需的 `id`；别把入参也写成 `jobId`。

## 配置示例

把以下条目合入宿主的 MCP 配置，路径换成实际绝对路径。Antigravity 可使用受信任工作区的
`.agents/mcp_config.json`；其他宿主使用其自身的 stdio 配置位置。若宿主启动时找不到 Node，
将 `command` 改为 Node 可执行文件的绝对路径。

```json
{
  "mcpServers": {
    "dsh-blender": {
      "command": "node",
      "args": ["<repo>/antigravity/mcp-server.mjs", "--profile=generic"],
      "env": { "DSH_BLENDER_WORKSPACE": "<absolute-workspace-path>" }
    }
  }
}
```

Antigravity App 需要面板时移除第二个参数，并先构建面板。只配置一次，不要同时加载两个模式。
连接后可先调用 `blender_inspect(topic="index")` 查看离线说明；GUI 连接需另用 `blender_session(action="doctor")`
确认 `kind=ok`，不能只看客户端已列出工具。

## Antigravity Desktop 的 Trace 配置（显式开启）

默认面板仍然只读。仅在已确认会将 `visibility: ["app"]` 工具与模型工具隔开的 Antigravity Desktop 中，把启动参数换成 `--profile=antigravity-desktop-config`。用 Desktop 专用的本机 MCP 配置，不要将这个参数放进 CLI 或 CLI 和 Desktop 共用的配置；CLI 使用 `--profile=generic`。目前未为其他宿主开启这项能力。

此模式需要 Desktop 在 MCP 握手时声明标准 Apps 扩展和 Antigravity 面板入口。握手和 app-only 标记都不是人类点击证明；信任的是你选定的本机 Desktop 及其工具隔离。确认当前 Desktop 版本不会把编辑工具显示给模型后再启用。

为该连接设置单独的 `DSH_BLENDER_GATEWAY_PORT`，让 Desktop 的 stdio 进程启动并管理对应 Gateway。用现成的其他 Gateway 时仍显示只读，不必为此让 DSH 停机。配置区支持全局、本会话和已配置工作区的 Trace 级别及仅异常过滤，更改在当前 Gateway 立即生效，并写入按 Desktop Gateway 端口分开的 Trace 配置
（`~/.dsh/dsh-blender.trace.antigravity-<port>.json`）；不会改写 DSH 的默认 Trace 配置。此 MCP 面板不编辑日志目录。改启动参数或更新插件后，重启 Desktop 的该 MCP 连接并重新打开面板。

## 会话与工作区

一个 stdio 进程只代表一个主代理会话。不要让需要隔离授权或日志的对话和子代理共用进程；分别启动进程，使用独立的工作区和端口。App 模式若显式设置 `ANTIGRAVITY_SESSION_ID`，不同会话必须使用不同的值。每次工具调用生成独立的 `X-DSH-Call-Id`，同一次调用的模型工具请求共用该 ID。

上例的 `env` 可选。服务启动时依次从 `DSH_BLENDER_WORKSPACE`、`DSH_WORKSPACE`、`DSH_PROJECT_DIR` 选择第一个已存在的绝对目录，作为相对路径基准、`X-DSH-Workspace` 和面板的 Trace 查询范围。切换项目后请重启进程。未配置有效目录时，不把进程 cwd 当作归属上报；相对文件路径仍可能回落到进程 cwd，建议使用绝对路径。

不要把工作区当作沙箱。MCP roots、请求 `_meta` 和工具参数不会改变调用身份或工作区归属。当前不推断对话轮次、父子代理关系或根会话，也不支持在同一进程里按子代理拆分 Trace。

## 运行约定

每个 Gateway 只用一个宿主管理启停和自动重启。不要让 DSH 和 stdio 进程同时看管同一端口；并行运行时，请为各自的 Gateway 分配独立端口和工作区。

通过 `blender_session` 请求 `reload` 或 `shutdown` 会返回 `unsupported_host_action`，请在管理该 Gateway 的宿主中操作。

- 工具名、描述、参数和执行入口来自共享的 `listModelMcpTools` 和 `callModelMcpTool`，握手版本取自仓库 `PLUGIN_VERSION`。单次最多内联 6 张图，base64 累计不超过 750 KiB。
- 通用模式为每个 stdio 进程建立独立身份与会话，不读取 `ANTIGRAVITY_SESSION_ID`。原 App 模式仍可通过该变量指定会话，默认 `antigravity-mcp-<pid>`；`DSH_BLENDER_PANEL_HTML` 可指定替代面板文件。
- 复用共享的 `createGatewayLifecycle` 与 `resolveHttpPort()`（默认 `127.0.0.1:39877`，见[配置参考](../docs/配置参考.md)）。`DSH_BLENDER_TEST_NO_SPAWN=1` 仅供测试关闭自动启动和看门狗。
