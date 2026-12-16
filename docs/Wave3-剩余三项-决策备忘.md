# Wave 3 剩余三项：决策备忘（2026-11-30）

> **历史快照**：下文的「还没动」只描述当时的三个提案。Python 内核引导和 Web client 拆分后来已合并；场景只读入口需分别复核。见 [复核示例](README.md#复核示例)。

> 来源：[待办收益审计-2026-11-30](待办收益审计-2026-11-30.md) 的 Wave 3。已落地的三项（布尔/拓扑/硬表面配方、config 第一刀、`shell_ops` 端口）见同批提交；本文件只记录**还没动**的三项为什么需要先做决策。

## 1. `_kernel()` 收敛（21 份 → 1 份 + `DEPS` / `kit.require()`）

**现状**：`grep 'def _kernel' runtime/py` = 21 份，每份都是「取 `K = sys.modules["dsh_rt_kernel"]` → `getattr(K, "dsh_kit")`」的复制；`kit.py` 1027 行（已登记 file-budget 例外）。

**为什么不能直接删**：`worker.py`（`blender -b --python` 入口）与 addon 注入路径的引导顺序不同；有的模块在 kernel 未注入时要能独立跑（selftest），删早了会在无宿主场景 NameError。

**建议切法**：先在 `kit` 里加 `require()`（返回 kit 或抛结构化错误）+ 由 `modules.json` 生成 `DEPS` 表，再把 21 份按「有宿主/无宿主」两类逐批替换；每批保持 `tests/unit/python` 全绿。预计 3 人日，风险中等（失败面在 import 期，容易抓）。

## 2. `core/scene_ctx` 单一场景 DP

**现状**：`select_set` 41 处 / 14 文件、`mode_set` 14 处、`scale_length` 76 处散落在 5 个域；单位换算在 kit 有 `units()/mm()/scene_units()`，但"选择/模式/坐标系"没有单一入口。

**为什么需要决策**：这是**语义收敛**，不是纯移动——一旦集中，某处依赖"临时改选择再还原"的写法必须改成显式上下文；跨域调用（assembly 的选择隔离、render 的相机构图）会互相影响，必须先冻结选择/模式语义（`blender-workflow` 技能的通道语义页是同一批事实）。

**建议切法**：先只做**读**（`scene_ctx.read()` 统一返回 mode/选择/单位，替换 20 处只读用法），再考虑写；写路径留到语义冻结后。预计 5 人日，风险高。

## 3. client bundle 拆分（3057 行 / 197 函数 / 13 端点）

**现状**：`src/client/index.js` 3057 行，不在任何 typecheck 内（`tsconfig.json` 无 `allowJs`），只有 `check-client-budget` 的 ratchet 3058 兜底；`scripts/build-client.mjs` **原样拷贝**，没有打包器——这是有意设计（产物要能被 DSH web 直接 `<script>` 加载）。

**为什么需要决策**：拆模块必须先决定产物形态：① 保持无打包器 → 手写 IIFE 拼接或用 `esbuild --bundle` 生成单文件；② 引入打包器 → 新增构建依赖（构建链变重，但可拆 + 可类型检查）。两条路的 CI 与安装包影响不同。

**建议切法**：先做 ①（`esbuild` 作为 devDependency，产物仍是单文件、字节可复现、`check-client-budget` 改成对产物），把 `allowJs`/JSDoc 类型检查接上，再拆 3–4 个模块。预计 5 人日 + 一次构建决策评审。

## 结论

三项都**不要**与其它切片同批：`_kernel` 与 `scene_ctx` 都会动 `runtime/py` 的 import/语义地基，client 要先定构建形态。建议顺序：`_kernel`（低风险先做）→ `scene_ctx` 读路径 → client 构建决策。
