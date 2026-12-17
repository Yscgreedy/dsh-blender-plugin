# Antigravity 与通用 MCP（本地 stdio）

DSH 仍是主入口，按[仓库安装说明](../README.md)使用即可，不用另起 MCP。
本目录供其他宿主从源码接入，不在 DSH 的 npm 打包清单里。它复用同一个 Gateway 和 Blender Bridge，
不是第二个 Blender 插件，也不把 Gateway 的 HTTP 端口当作 MCP 地址。

## 选择宿主

- **Antigravity CLI、IDE 或其他 stdio 客户端**：传 `--profile=generic`。只注册与 DSH 同源的 7 个工具，不加载面板代码、不提供面板资源或审批接口。客户端即使声明支持 UI，也不会切换配置。
- **受信任的 Antigravity App**：保留原无参数启动方式（也可显式传 `--profile=antigravity`）。此模式额外提供 `blender_panel`、面板 HTML 以及三个标为 app-only 的工具（状态、审批和策略）。只有能正确隔离 app-only 调用的客户端才应使用它；UI 可见性元数据不等于授权。
- **两个模式都不是只读模式**。7 个工具包含 `blender_py` 等写入能力，仅连接受信任的本机宿主。不要把审批权限交给模型，也不要并用其他 Blender 侧的 MCP 插件。

参见 Google 的 [MCP 配置](https://antigravity.google/docs/mcp/)和 [MCP Apps 支持范围](https://antigravity.google/docs/mcp-apps/)。

## 从仓库根目录构建

使用 Node.js 24.9 或更高版本。普通 GUI 建模仍需启用仓库自带的 Blender Bridge。

```sh
npm ci --legacy-peer-deps
npm run build
npm ci --prefix antigravity --ignore-scripts
npm run build --prefix antigravity
node --test antigravity/mcp-server.test.mjs
```

最后两步分别生成面板和测试两种配置。只运行通用模式时，不需要面板构建产物。
协议测试通过 SDK 启动真实 stdio 子进程，使用本地临时端口上的模拟 Gateway，不代表已在 Antigravity App 或 Blender GUI 中验收。

## 配置示例

把以下条目合入宿主的 MCP 配置，路径换成实际绝对路径。Antigravity 可使用受信任工作区的
`.agents/mcp_config.json`；其他宿主使用其自身的 stdio 配置位置。若宿主启动时找不到 Node，
将 `command` 改为 Node 可执行文件的绝对路径。

```json
{
  "mcpServers": {
    "dsh-blender": {
      "command": "node",
      "args": ["<repo>/antigravity/mcp-server.mjs", "--profile=generic"]
    }
  }
}
```

Antigravity App 需要面板时移除第二个参数，并先构建面板。只配置一次，不要同时加载两个模式。
连接后可先调用 `blender_inspect(topic="index")` 查看离线说明；GUI 连接需另用 `blender_session(action="doctor")`
确认 `kind=ok`，不能只看客户端已列出工具。

## 运行约定

每个 Gateway 只用一个宿主管理启停和自动重启。不要让 DSH 和 stdio 进程同时看管同一端口；并行运行时，请为各自的 Gateway 分配独立端口和工作区。

通过 `blender_session` 请求 `reload` 或 `shutdown` 会返回 `unsupported_host_action`，请在管理该 Gateway 的宿主中操作。

- 工具名、描述、参数和执行入口来自共享的 `listModelMcpTools` 和 `callModelMcpTool`，握手版本取自仓库 `PLUGIN_VERSION`。单次最多内联 6 张图，base64 累计不超过 750 KiB。
- 通用模式为每个 stdio 进程建立独立身份与会话，不读取 `ANTIGRAVITY_SESSION_ID`。原 App 模式仍可通过该变量指定会话，默认 `antigravity-mcp-<pid>`；`DSH_BLENDER_PANEL_HTML` 可指定替代面板文件。
- 复用共享的 `createGatewayLifecycle` 与 `resolveHttpPort()`（默认 `127.0.0.1:39877`，见[配置参考](../docs/配置参考.md)）。`DSH_BLENDER_TEST_NO_SPAWN=1` 仅供测试关闭自动启动和看门狗。
