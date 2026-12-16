# 维护者文档入口 / Maintainer docs

先区分两件事：**当前代码承诺什么**，以及**审计当时发现过什么**。
For installation and usage, start with the [English README](../README.md) or [简体中文指南](zh/README.md).

## 从哪里查

| 要确认的事 | 入口 |
|---|---|
| 当前运行路径、模块边界和职责 | [当前架构](architecture.md)、[贡献与验收指南](../CONTRIBUTING.md) |
| 宿主场景提及与选中查询 | [现行查询入口](宿主集成-接口契约-v2.3增补.md#现行接口)指向实现；[v2.3 推送设计与验收](宿主集成-接口契约-v2.3增补.md)仅是冻结快照 |
| 当前能力、工具和命令计数 | [生成的 capability lock](../tests/fixtures/capability.lock.json)；不要把历史数值抄成第二份现行口径 |
| 架构决策和原始测量 | [架构演进账本](../ARCHITECTURE.md)、[公理化设计审计](../AXIOMATIC-AUDIT.md)（含修复前基线） |
| 审计提出的候选工作 | [待办收益审计](待办收益审计-2026-11-30.md)、[Wave 3 决策备忘](Wave3-剩余三项-决策备忘.md)，以及下方复核示例 |
| 合并、发布与待办 | 合并 PR 查实现，[CHANGELOG](../CHANGELOG.md) 与 [Releases](https://github.com/Yscgreedy/dsh-blender-plugin/releases) 查发布，[GitHub Issues](https://github.com/Yscgreedy/dsh-blender-plugin/issues) 查剩余工作 |
| 已被取代的材料与暂缓计划 | [历史归档](archive/README.md)、[暂缓提案](../openspec/future/README.md)。两者都不是当前工作队列 |

## 从审计选下一项

1. 先写下审计指出的用户结果和失败场景，不沿用旧行号、计数或收益排序直接排期。
2. 在当前代码、合并 PR 和 Issue 中复核：已有等效实现就验证现有入口；仍有差距才记录可独立验证的范围。
3. 在相关 Issue/PR 中留下复现、验证证据和未覆盖的部分。归档保留原貌；合并和交付记录以对应 PR 与验证为准。

### 复核示例

以下例子在 `1730190` 上复核，不是审计全文的结项清单。

| 审计线索 | 复核结果与证据 |
|---|---|
| Wave 3 §1：收敛 Python 内核引导 | 已由 [PR #13](https://github.com/Yscgreedy/dsh-blender-plugin/pull/13) 落地：共用 [kernel bootstrap](../runtime/py/core/kernel_boot.py) 与显式依赖；复用 [bootstrap 单测](../tests/unit/python/test_kernel_boot.py)，不按旧备忘重新开工。 |
| Wave 3 §3：拆分 Web client | 已由 [PR #71](https://github.com/Yscgreedy/dsh-blender-plugin/pull/71) 落地：源文件分模块，仍由[构建脚本](../scripts/build-client.mjs)生成单文件；[bundle 契约测试](../tests/unit/js/contract/client-bundle.test.ts)校验产物。 |
| Wave 3 §2：统一场景只读入口 | 在此基线未见备忘中的 `scene_ctx.read()` 落地。若继续推进，先核对现有读接口与选择、模式、单位语义；不要把内核引导收敛当成这项完成。 |
| 收益审计：按文档拿到并装对插件 | 旧快照记录的是下载来源问题。当前 [Quick start](../README.md#quick-start) 已指向本 fork。上述基线另见仓库 ZIP 与同树重建包的成员内容不一致；这不是旧地址问题复现。用[打包脚本](../scripts/build-extension.mjs)在干净检出里重建，核对解压后的成员内容，再让 [Blender 安装验收](../tests/e2e/blender/test_addon_e2e.py)测试要交付的同一份包。 |
