# AXIOMATIC-AUDIT.md — 第二版公理化设计审计：解耦是否反噬

> **读法**：正文是冻结审计，页首的时效性校正也是当时的补注。查现行架构、生成的能力计数或后续工作，先看 [维护者文档入口](docs/README.md)。

> **状态**：本报告的 P0 反噬已落地**五批**（[CHANGELOG](CHANGELOG.md) 的 `2026-11-30 公理化审计修复第一～五批`；前两批 7 个提交：`8d076be` / `052d580` / `f6c74a2` / `45eb2bc` / `9fe1180` / `13d9924` + 薄路由 port，另见 [ARCHITECTURE §7.12–7.13](ARCHITECTURE.md)）。**D1 值级最深 18 → 14（宿主 15 → 12）；同一张图把 `import type` 也算成边（raw 口径）则是 18 → 21 跳——链上 6 跳是 type-only 边，撑深的那跳是 `runtime/gateway/lifecycle.ts` 第 4 行的 `import type { GatewayApp }`（从该文件起算为 20 跳）。D2 路由平均类型闭包 169 → 18.3（-89%）、D3 barrel 32 → 25、D4 注入宽度 40 → 6**。报告正文保留**修复前**的度量作为基线。
>
> **对象**：dsh-blender-plugin @ `67a2c95`（2026-11-30）。上一版审计见 [ARCHITECTURE.md](ARCHITECTURE.md)（基线 `5476cb3`，2026-11-28），本报告**不复述**它，只做三件事：复算它、反驳它、补它没问的那个问题。
> **方法**：Nam P. Suh 公理化设计（Axiomatic Design）——FR–DP 映射、独立公理（耦合矩阵 + 三角化）、信息公理（I 最小）、之字形分解。
> **本报告独有视角**：**解耦反噬（decoupling backfire）**——为了消除耦合而引入的间接层，是否把"耦合"换成了"链条"。
> **证据等级**：✅ = 本报告脚本/命令复算；◐ = 子审计报告（`.audit/ad-audit/*.md`）；⚠ = 静态推断未实测。
> **复现**：`node .audit/ad-audit/metrics.mjs`（TS 全图）、`metrics2.mjs`（值级/类型级分离）、`metrics3.mjs`（Python 图）。
>
> **时效性校正（2026-12 文档审计）**：本报告是 `67a2c95` 的冻结快照，其中"当前计数"已被后续提交改写，读 §0/§2/§3 时按下面这组现值替换：**7 个模型工具**（新增 `blender_tx`）/ **39 family / 283 op** / **23 条注册 addon 命令（+ping=24 wire）** / **26 条 HTTP 路由** / **51 个 Python 模块**（`runtime/py/modules.json` 现 51 键）/ `capability.lock.json` 已改为 `scripts/gen-capability-lock.mjs` 生成物。§0 的"文档计数副本未收敛"随之收口：`ARCHITECTURE.md` 的计数已改回 lock 口径，其 §2 改为指向 [docs/architecture.md](docs/architecture.md)、§7 标注为历史账本。报告正文其余度量（跳数、闭包、barrel、能力税）**保留修复前基线**，不要当当前值。

**团队构成（本次审计由 4 名子审计 + 主审计独立复算，互不通气，结论冲突处由主审计裁决）**：

| 角色 | 范围 | 报告 | 独立评级 |
|---|---|---|---|
| 主审计（本报告） | 全仓度量、FR–DP 重算、裁决 | 本文 | Coupled（FR 级）/ Decoupled（包级）|
| host-audit | `src/**` 89 文件 12.3k 行 | `.audit/ad-audit/host-audit.md` | Decoupled（主脊）/ Coupled（3 对局部）|
| runtime-ts-audit | `runtime/**/*.ts` 217 文件 34k 行 | `.audit/ad-audit/runtime-ts-audit.md` | Decoupled / Coupled（2 类局部：包级环 + 双引擎）|
| py-domain-audit | `runtime/py/**` + `extension/**` 254 文件 61k 行 | `.audit/ad-audit/py-domain-audit.md` | **Coupled**（五域 1 SCC）|
| contracts-audit | `config/**`、`scripts/gen-*`、`tests/**` 307 文件 | `.audit/ad-audit/contracts-audit.md` | Coupled（计数/文档轴）/ Decoupled（生成物轴）|


---

## 0 结论

**一句话**：包级解耦是真的（值级 0 环、Python 0 跨域、execution→core 0），但**"解耦"的手法已经系统性退化为"加一层"**——入口到叶子 18 跳、一条路由的类型闭包 169/306 文件、加 1 个 family 要改 29 个文件、加 1 个 op 要动 4 个文件并往门脚本里加白名单。**耦合没有消失，它被换成了"依赖链长度"和"知识副本数"，而这两项正是信息公理要压的东西。**

| 维度 | 上一版结论 | 本版复算 | 判定 |
|---|---|---|---|
| TS 值级环 | 0 | **0** ✅ | 成立 |
| TS 含类型环 | 6（全 barrel） | **6**（全 barrel）✅ | 成立，但后果被低估（见 §4.2）|
| 值级最深链 | 未度量 | **18 跳** ✅ | **新增缺陷** |
| 调用级最深链 | 未度量 | **18 跳（本地无头车道：host 12 + runtime 6），到 bpy 21 跳**；reload **14 跳**（跨 2 代际）；`blender_py` **12 跳 + 4 次 HTTP** | **新增缺陷** |
| 类型级最深链 | 未度量 | **30 跳** ✅ | **新增缺陷** |
| 单路由类型闭包 | 未度量 | **平均 169 / 306 文件 = 55%** ✅ | **新增缺陷** |
| Python 跨域 import | 0 | **0（语法）/ 34 处跨域耦合点（语义），五域 = 1 SCC** ✅⚠ | 口径被窄化，见 §4.4 |
| Python 最深 import 链 / 语义链 | 未度量 | **6 跳（import 图）/ 22 跳（gate_deliver：TS 11 + 跨进程 1 + Python 10，含 5 次字符串查表）** | 语义链不短，见 §4.4 |
| 注入对象宽度 | `PlanCallDeps` 40 字段 | **40 字段（35 个 ensureXxx）** ✅ + `HttpRouteDeps` **23 具名 + 索引签名（实传 29）** ✅ | 恶化 |
| 新增 1 family 的文件税 | 未度量 | **29 文件**（13 生产 + 16 契约/测试）✅ | **新增缺陷** |
| 新增 1 op 的文件税 | 未度量 | **4 文件 + 门脚本 49 行白名单** ✅ | **新增缺陷** |
| 文档计数 | 45 模块 / 46 GUI 路由行 / 29 HTTP 路由 | 文档内自相矛盾（`:26` 45 模块正确，`:117/:179/:279` 写 44；`:134` 写 45 路由行；`routing.json` 实测 46、`CONTRACT_ROUTES` 实测 29）| 副本未收敛（2026-12 审计已收口，现值见顶部校正） |

**本版三个新增发现（上一版完全没有）**：

1. **同一 FR 双权威**：`POST /job` 上并存 `JobQueue`（有归属校验）与 `engine.job → execution/jobs`（**0 处归属校验**），两套词表、两个 caller 解析器（§4.7）。同一个作业，两条创建路径，授权语义不同。
2. **包级双向邻接**：`foundation/**` 有 12 条边指向 `config.ts`/`paths.ts`，`config.ts` 又有 2 条边指回 `foundation/json`。文件粒度 0 环是真的，**包粒度下三角不成立**，而文档 §4.5 的维护顺序恰好是反的（§4.6）。
3. **Python 的"5 个单点"是口径产物**：计入 `api("name")` 12 处字符串调用 + 4 条端口后，五域是 **1 个 SCC / 34 处跨域点**，只有 12% 走带测试的通道（§4.4）。

**评级（Suh 口径）**：
- **独立公理**：**Coupled（FR 级）/ Decoupled（包级）**。包间单向，但 **FR1/FR3/FR4/FR5 每一条都由 4–6 个 DP 共同实现**，设计矩阵非对角；且 `HttpRouteDeps` 把 5 个子系统的引用同时交给**每一个**路由——这是"用参数注入代替全局变量"，耦合矩阵没变，知识面变大。
- **信息公理**：**FAIL**。同一事实的平均副本数 ≥ 3（catalog / lock / docs / 门白名单 / 测试断言），且副本数随每次功能提交**单调增长**（`check-parity.mjs` 的 7 个 `DECLARED_*` 白名单就是增长账本）。

**四条"解耦反噬"定案**（§6 展开）：

1. **barrel 链**：32 个 `index.ts` 把"一职责一文件"串成"一职责一跳"。最深的 18 跳里 **13 跳是 `index.ts` 或纯转发**。
2. **注入大对象**：`HttpRouteDeps`（23 具名 + 索引签名，实传 29）+ `PlanCallDeps`（40 字段，35 个 `ensureXxx`）把"模块间 import"换成"字段透传"，每个消费者拿到全系统句柄。
3. **能力税**：新增能力的固定成本 13 个生产文件；`ensureXxx` 与 family 数**线性同步增长**（39 family / 35 ensure）。
4. **门变第三真源**：`scripts/check-parity.mjs` 里 7 个 `DECLARED_*` 白名单，把每次契约变更登记成"历史档案"——门不再只验证不变量，它在**存储变更史**。

**"必需间接"保留**（§6.8）：Python `K.dsh_ports` 端口（4 个名字、5 个注册点，**只覆盖 34 处跨域点中的 4 处 = 12%**，判"半必需"）、`foundation` 分层（`execution→core` 0 是硬收益），生成物（routes/local-lane/availability 把 N 手写收成 1 生成）。

---

## 1 方法与判定规则

### 1.1 相对上一版收紧的三条

| 项 | 上一版 | 本版 | 理由 |
|---|---|---|---|
| 耦合度量 | 只算**值级**相对 import（`import type` 排除） | 值级 / 类型级**双图分别报** | 值级 0 环只证明"运行时无循环"，不证明"读者无循环"。改一个类型的爆炸半径由**类型图**决定。 |
| 依赖链 | 未度量 | **最长跳数 + 传递闭包大小**，按入口逐条给 | "减少耦合"若换来链条变长，是净亏；必须可数。 |
| 间接层 | 未度量 | **纯转发 / barrel / 注入对象宽度 / 能力税** 四项计数 | 这四项才能区分"必要抽象"与"为解耦而解耦"。 |

### 1.2 A_ij 判据（沿用，但要求给出"同步修改"的证据）

`A_ij = X` 当且仅当：(a) 改 DP_j 会改 FR_i 的契约或回执格式；(b) 二者共享可变状态；(c) 必须同步改 FR_i 的实现才能保持行为。
**本版新增 (d)**：改 DP_j 会让 FR_i 的**类型闭包**变化 ≥ 20% 文件 —— 记为 `x`（弱耦合）。理由：那意味着 FR_i 的实现者和 DP_j 的实现者必须协商，属信息公理意义上的耦合。

### 1.3 解耦反噬指数（DBI）

| # | 指标 | 定义 | 本次实测 | 建议阈值 |
|---|---|---|---|---|
| D1 | 值级最大跳数 | 入口 → 最深叶子的相对 import 跳数 | **18** | ≤ 8 |
| D2 | 类型级闭包占比 | 单入口传递 import 的文件数 / 全仓 .ts | **169/306 = 55%** | ≤ 25% |
| D3 | barrel 占比 | `index.ts` 且仅有 re-export/聚合的文件 / 全部 .ts | **32/306 = 10.5%** | ≤ 5% |
| D4 | 注入宽度 | 最大 DI 参数对象与"全系统句柄"的字段数 | **40**（`PlanCallDeps`：SESSION_NAME + addon + **35 个 ensureXxx** + 3 函数）· **23 具名 + 索引签名**（`HttpRouteDeps`，`[k:string]:unknown`，实传 **29** 项） | ≤ 12 |
| D5 | 能力税 | 新增 1 个 family 需同步修改的文件数 | **29**（13 生产） | ≤ 8（3 生产） |
| D6 | 事实副本数 | 单一契约事实（如 op 数）出现的独立硬编码处 | **≥ 4**（catalog / lock / docs / 门白名单） | 1（生成） |

D1–D6 全部可脚本复算，命令见 §9。**六项里五项越线。**

---

## 2 复算结果：结构事实

| 事实 | 实测 | 命令 | 与上一版文档 |
|---|---|---|---|
| TS 源文件（src+runtime，非 .d.ts） | **306** | `metrics.mjs` | 文档 303（基线 `427a02f`），已增长 |
| 相对 import 边 | **1039** | 同上 | 文档 1094 |
| 值级 SCC | **0** ✅ | `metrics2.mjs` | 一致 |
| 含类型 SCC | **6**（全 barrel 三角） | 同上 | 一致 |
| `index.ts` 数量 | **32**（全部有出边） | 同上 | 未度量 |
| ≤60 行文件数 | **88 / 306 = 28.8%** | 同上 | 未度量 |
| 值级最深链 | **18 跳** | 同上 | 未度量 |
| 类型级最深链 | **30 跳** | `metrics.mjs` | 未度量 |
| 14 条 HTTP 路由平均值闭包 / 类型闭包 | **17.2 / 169.1** | 同上 | 未度量 |
| fan-in top | config 57 / foundation/json 55 / src/contracts/dynamic 49 / paths 32 / sessions/types 31 | 同上 | config 57 一致；json 53→55 |
| Python 文件 / 边 / SCC / 跨域边 | **181 / 266 / 0 / 0** ✅ | `metrics3.mjs` | 跨域 0 一致 |
| Python 最深 import 链 | **6 跳** | 同上 | 未度量 |
| Python `__init__.py` | **24 个，全部 0 出边** | 同上 | 未度量（**无 barrel，对照健康**）|
| Python >700 行文件 | **17 个**；`worker.py` **1607** 行 | 同上 | 文档称 1452 行 |
| `as unknown as` | **38** | `grep` | 文档 29 |
| 提交爆炸半径 | 近 183 提交**平均 17.9 文件/次**，最大 324 | `git log --numstat` | 未度量 |
| HEAD | `67a2c95` | `git log -1` | 文档基线 `5476cb3` |

**读法**：Python 一侧（import 6 跳、0 barrel、import 图 0 SCC）与 TS 一侧（18 跳、32 barrel、6 类型环）看似对照实验，**但 Python 的链只是换了介质**——计入 `api("name")` 字符串通道后，五域是 **1 个 SCC、34 处跨域耦合点**（◐ py-domain-audit §0/§3）。真实对照是：**TS 用文件与对象表达耦合，Python 用字符串表达耦合**。

---

## 3 FR–DP 矩阵（重算）

### 3.1 FR（9 条，沿用上一版编号以便对比；措辞按 Suh 要求改成可测）

| ID | FR | 观测面 |
|---|---|---|
| FR1 | 取得/授权/维持一个 Blender 会话，并在人类批准下启动 virtual-gui | `blender_session` |
| FR2 | 把 `op` 名解析为一次可执行调用（39 family / 283 op，GUI 或本地无头） | `blender_op` |
| FR3 | 在 GUI 内执行 Python、取帧、事务、热内核 | `blender_py`/`blender_see` |
| FR4 | 提交/排队/执行/恢复/回收 render 与 headless 作业 | `blender_job` |
| FR5 | 每次返回带 provenance + 三态 verdict + `receipt.v2` | 所有返回值 |
| FR6 | 装载/启停/热重载/doctor 的自证 | `blender_session action=doctor` |
| FR7 | 契约稳定：7/39/283/23/26/12 单源且变更受门 | `test:contract` |
| FR8 | 人类可见面：面板/TUI/chip，可批准同意 | 侧栏 |
| FR9 | 23 条注册扩展命令在 bpy 内执行并回传 | `blender_inspect` |

### 3.2 DP（12 个，沿用上一版；括号内为本版实测规模）

A 宿主工具面（src/** 89 文件 / 12.3k 行）· B HTTP（runtime/http 18 文件）· C 会话（sessions **24 文件 / 5252 行**）· D 规划/目录（core/{dispatcher,catalog,plan}）· E 队列（core/queue）· F 执行（execution）· G 传输/Gateway · H 内核/证据（foundation + core/local-evidence）· I Python 五域（181 文件 / 53k 行）· J 扩展（73 文件 / 8.5k 行）· K 配置/路径（config.ts 584 行）· L 契约表与生成物

### 3.3 对上一版矩阵的两点反驳

上一版 9×12 矩阵里，FR1 有 5 个 X、FR3 有 6 个、FR4 有 5 个、FR5 有 6 个，然后作者用一句"A 列 9 格是'最后一公里'表面层，**不是耦合源**"把整列解释掉了。本版不接受这个解释，理由不是修辞而是度量：

1. **A 列不能豁免**：`src/tools/*` 46 个文件 / 7317 行，且 `src/tools/op/execute.ts` 值闭包 28 文件、深度 9 跳；它不是薄壳，它是**第二个编排层**（先在后端 dispatcher 里编排一次，再在宿主 execute 里编排一次）。
2. **FR 级非对角才是要害**：独立公理要求"每个 FR 有一个主 DP，且 DP 之间不共享"。实测是：
   - FR1 的实现横跨 C（24 文件 5252 行）+ B（路由）+ A（工具）+ G；
   - FR5 的实现横跨 H + A + I + L；
   - FR7 的实现横跨 L + J + I + D + 测试。
   一个 FR 的实现分布在 4 个 DP 上**不是错**（物理分解必须如此），但**共享可变状态**在哪：`SessionRegistry` 被 FR1/FR3/FR4/FR6 同时写；`engine` 对象被 B 全部路由持有；`catalog` 被 FR2/FR5/FR7 读并作为回执内容。这三处是真耦合，上一版用"表面层"一词放过了。

### 3.4 DP 侧共享度（本版新增视角）

| DP | 被几个 FR 依赖 | 是否被"注入"给不该知道的消费者 |
|---|---|---|
| A 工具面 | 9/9（必然） | — |
| B HTTP | 8/9 | `HttpRouteDeps` 把 engine/registry/jobQueue/lease 同时交给 14 条路由 |
| C 会话 | 4 (FR1/3/4/6) | `registry` 被 7 个 host 接口反向要求实现（§6.5） |
| H 内核/证据 | 6 | `PlanCallDeps` 把 35 个 `ensureXxx` 塞进 dispatcher |
| I Python | 4 | 端口 3 个（好）；但 `common.py` fan-in 16（坏） |
| L 契约 | 3 | 7 个门白名单反向存储契约史 |

**判定**：设计矩阵 **非对角**；"非对角"本身不是罪，**非对角 + 共享可变状态 + 注入全系统句柄**才是。上一版只证明了前两者的包级版本。

---

## 4 独立公理判定

### 4.1 值级 0 环：成立

Tarjan 复算 `src/**` + `runtime/**`，排除 `import type` 后 **0 个 SCC**。✅ 这项是上一版最硬的成绩，本版确认。

### 4.2 类型级 6 环：成立，但后果被低估

```
plan-call.ts ⇄ dispatcher/index.ts ⇄ ext-routing.ts
execution/jobs/start/{spawn,args,index}.ts
core/engine-api/{host,view,frame,loop,act,doctor,metrics,index}.ts
core/plan/shape-search/{rank,search,index}.ts
core/engine/{lifecycle,index,assemble}.ts
http/host/{scene-items,routes,index}.ts
```

每个环都是"业务文件 import 目录 barrel，barrel re-export 业务文件"。后果不是运行时死循环，而是：
- **改动传播**：改 `plan-call.ts` 的任一导出形状，`dispatcher/index.ts` 与 `ext-routing.ts` 同时进类型闭包；实测 `dispatcher/index.ts` 被 `plan-call.ts`、`ext-routing.ts`、`engine*` 三向引用。
- **删除困难**：barrel 让"这个符号还被谁用"永远有假阳性（barrel 自己就是消费者）。
- **上一版把它记为"6 个 barrel 环，可接受"**，但没有度量其闭包成本；本版 D2=55% 就是这个成本的量化。

### 4.3 新发现的横向耦合（值级，不在 import 环里）

1. **路由之间横穿**：`runtime/http/routes/session/close.ts` → `./control.js` → `../health.js` → `../deps.js`。路由层本该是"薄适配器、互不知道"，实测 `close` 依赖 `control` 的重载报告与 `health` 的层探针。这是**功能耦合**（不是 import 环），独立公理上属 X。
2. **`HttpRouteDeps` 是全系统句柄**：`gateway/app.ts:164-201` 的 `E` 字面量 29 字段，包含 `engine`、`sessionRegistry`、`jobQueue`、`leaseAcquire`、`isReadOnly`、`gatewayControl`。任何一条路由都可以绕过写门直接调 `leaseAcquire` 或 `sessionRegistry`——**写门"单一入口"（R2）在类型上没有被强制**，只靠 code review。
3. **`deps.ts` 自证是迁移中间层**：文件头注释"路由公共依赖类型（迁移）：类型声明集中于此，运行时行为零变化。"——迁移已完成，中间层留下且成了中心（fan-in 21）。

### 4.4 Python 侧：import 图成立，语义层不成立
- 跨域 **import** 语法 **0**（脚本复算 + 测试守卫）——但守卫只查 `ast.ImportFrom`（`tests/unit/python/test_runtime_layout.py:129-146`），不查 `import a.b`、`importlib`、`api("name")`、`_facade.load_impl`。✅ 但口径窄。
- **计入三条通道后不成立**：跨域耦合点 **34 处** = 18 处 `K.dsh_<x>_api` 字面 + 12 处 `api("name")` 字符串调用 + 4 条端口；只有 4 处（12%）走带测试的端口（◐ py-domain-audit §0）。五域在"字面+字符串+端口"图上构成 **1 个 SCC**——上一版"5 个单点"只对"只算字面"这个口径成立，而该口径从未在文档里声明。
- 无 barrel（24 个 `__init__.py` 全空），import 最深 6 跳 ✅；但**语义链不短**：`gate_deliver` 全链 **22 跳**（TS 11 + 跨进程 1 + Python 10，含 5 次字符串查表）。
- **端口契约被"伪装成拼接"**：`test_ports_inversion.py:408` 断言"必须运行时构造 API 名"——这等于把"耦合不可见"写成了契约（◐ py §7b）。这是本仓最纯粹的解耦反噬样本。
- 域内集中：`render/imgtools_impl/common.py` fan-in 16、`assembly_impl/common.py` 15、`worker.py` **1606** 行、17 个 >700 行文件。
### 4.5 三角化检查

| 层 | 应处位置 | 实测 | 违反 |
|---|---|---|---|
| foundation | 左下 | 无出边到 core/execution ✅ | — |
| contracts | foundation 之上 | ✅ | — |
| execution | 中 | `execution→core` 0 ✅ | — |
| core | 中上 | `core→execution` 16（正向，允许） | — |
| http/gateway | 右上 | 只依赖 core ✅ | `routes/session/close→control→health` 层内横穿 |
| **catalog** | 左下（纯数据） | 被 `evidence.ts` 依赖（`foundation/evidence → catalog/index`）⚠ | **基础层依赖数据表成了证据链的叶子**，导致 18 跳链的末端是 `catalog/data.ts` |
| **src/tools** | 右上 | 依赖 `lib/runtime` 产物 ✅ | 但 `op/execute.ts` 自身闭包 28 文件，形成第二编排层 |

| **`src/ui`** | 右上（界面） | `ui/cards.ts` 被 `contracts/tool.ts:9,25` import（界面被基础层依赖） | **违反：界面 DP 被压到基础 DP 下方**（◐ host-audit §4） |

**三角化结论**：包级下三角成立；**catalog 的位置是唯一明确违反**——纯数据表被放在"基础"位置（foundation 依赖它），于是任何"证据/回执"路径都必须穿过它。这是 18 跳链的成因之一。

### 4.6 文档未记的包级双向邻接：`foundation ⇄ config`

文件粒度无环（§4.1），但**包粒度有闭合回路**（◐ runtime-ts-audit §0/§2，本报告复核）：

| 方向 | 边 | 数量 |
|---|---|---|
| 正向（基础 → 根） | `foundation/errors.ts:3-4`、`evidence.ts:4,7`、`evidence-host.ts:4`、`scripts.ts:3`、`output/index.ts`、`output/parse.ts`、`kernel/api.ts:4,49`、`kernel/bootstrap.ts:2` → `config.ts` / `paths.ts` | **12** |
| 反向（根 → 基础） | `config.ts:18-19` → `foundation/json.js`（全包域 9 条，另含 `engine.ts`/`staging.ts` → foundation） | **2 处直连 / 9 条含旁支** |

**后果**：`ARCHITECTURE.md §4.5` 给的维护顺序是"1. `config.ts`/`paths.ts` → 2. `foundation/*`"，实际依赖方向**是反的**——改 `foundation/errors.ts` 波及 `config.ts`，改 `config.ts` 波及 `foundation/json`。**下三角在包粒度不成立**，而文档的三角化只做了文件粒度。

### 4.7 同一 FR 双权威：`POST /job` 上跑着两套作业引擎

| 面 | 实现 | 归属校验 | caller 解析 | args/spawn |
|---|---|---|---|---|
| `surface:"queue"`（`routes/job.ts:52`） | `JobQueue`（`core/queue/manager.ts`） | **有**（`manager.ts:266`） | `callerFromRequest`（缺头 → `null`，fail-closed） | `queue/job-args.ts`（435 行） |
| legacy `op:"start"`（`routes/job.ts:78`） | `engine.job` → `execution/jobs` | **0 处**（`kill.ts:6`） | `handler.ts:20-33` 的 `callerFromHeaders`（缺头 → `"unknown-*"`，永不 null） | `start/args.ts` + `script/args.ts`（287 行） |

**这是本仓对独立公理最严重的一次违反**：同一 FR（"提交并管理作业"）两个 DP，**授权语义不同**（一套可绕过归属校验）、**词表不同**、**回执构造不同**。它不在任何 import 环里，所以上一版的环清单看不见它。净增 **I ≈ 14**（◐ TS-audit B1）。

### 4.8 写门的 6 模块链

`write-skip.ts:33` → `lease.ts:184/182` → `session-gate.ts:86` → `SessionRegistry` → `write-authority.ts:37` → `write-gate.ts`：**6 个模块回答 1 个布尔**；只读表 **2 份**（`lease.ts:159` 与 `catalog/data.ts:644`），scope **4 种写法**。上一版称 R2 已"单入口 + fail-closed"——入口确实是 1 个，但**判定知识分布在 6 个文件**。入口单一 ≠ 信息量低。


---

## 5 信息公理

I 的代理量：隐含前置条件、未声明顺序、同一事实副本数、配置自由度、跨进程握手点、必须同时改的文件数。

| # | 坏味道 | 实测 | 可省掉什么 |
|---|---|---|---|
| I1 | **能力税**：新增 family 固定 13 个生产文件 + 16 个契约/测试文件（`f285912`：anim+toon） | 29 文件 / 2 模块 | 把 catalog/routing/modules 三源合一 + 生成 → 降到 ~5 文件 |
| I2 | **1 个 op 也要改门脚本**：`34b9c9f` 为 `contract.fingerprint` 改 4 文件，并新增 `DECLARED_CATALOG_OP_ADDITIONS` | 4 文件 / 49 行白名单 | 门读取 catalog 真源直接算，不存"变更史" |
| I3 | **注入宽度**：`PlanCallDeps` **40** 字段（35 个 `ensureXxx: () => Promise<unknown>`，`plan-call.ts` 用 `E[route.ensure]` **字符串下标**取用）；`HttpRouteDeps` **23 具名 + `[k:string]:unknown`**（任意字段合法，实传 29 项） | 63 个字段经手 | `ensure` 收成 1 个 `Record<EnsureName, …>`；路由各拿 3–5 个能力而不是 E |
| I4 | **副本数**：op 数出现于 catalog / `capability.lock.json` / 5 处文档 / 门白名单 / 多个测试断言 | ≥ 4 处独立硬编码 | 文档计数改为生成标记，测试读 lock |
| I5 | **文档即副本且已漂移**：`ARCHITECTURE.md:26` 写"46 路由行 / 45 Python 模块"（**实测正确**）；`:134` 写"45 行"、`:279` 写"10/45 路由 / 13/44 模块"、`:117/:179` 写"44 模块"（**实测 45**）| 同一事实 5 处、3 种值 | 计数只留 lock，文档引用宏 |
| I6 | **配置即全局常量**：`config.ts` **583 行**、fan-in **58**、`DSH_*` 唯一 **88 个 / 出现 312 次**（config.ts 内 30 次）；文档写的"46 个"已无法复现 | — | 声明式配置 + 一次性只读快照 |
| I7 | **链条**：值级 18 跳 / 类型级 30 跳 / 单路由闭包 169 | — | 收 barrel（§8 P0-A） |
| I8 | **同形不同源**：`src/contracts/local-lane.ts` 与 `runtime/contracts/local-lane.ts` 两份；`availability-schema` 三份生成 | 2 + 3 | 一份生成两处消费（或跨端共享） |
| I9 | **强转**：`as unknown as` **38 处（生产）/ 85 处（含测试与扩展）**，48 个文件 | — | 边界类型收窄；每处都是"我们知道类型对不上"的欠条 |
| I10 | **三副本状态**：作业内存 + `queue.json` + `index.jsonl`（含 389 行对账） | 3 | 单一日志 + 内存索引（可省对账） |
| I11 | **`globalThis` 代际探针**：HMR 唯一判据，不可替代（合理） | 1 | — 保留 |
| I13 | **变更跨层度**：近 60 提交平均触达 **5.08 个顶层目录**（最大 15）；一次功能提交（`6e61514`）横跨 `config/docs/runtime/src/tests` 5 层 | 5.08 | 能力变更按"一份 capability.json + 生成"落点，可降到 2 |
| I14 | **同一守卫 11 份手写且已漂移**：Gateway 不可达判定散在 11 处，错误码分成 `gateway_unreachable`(7) 与 `backend_unreachable`(4) 两族；`session/txn.ts:13` 还把"Gateway 没起"配了"先打开 Blender"的错修法 | 11 份 / 2 个码 | 收成 1 个 `backendUnreachable()` 构造器（同 `queue-job.ts` 的做法） |
| I15 | **参数面双向漂移**：`run/index.ts` schema 声明 42 项，`run/execute.ts:149-153` 额外接受 `shots/expect/hard_exit/gpu/run_id` **5 个未声明键** | 47 vs 42 | schema 与 execute 共用一份 args 形状（zod/valibot 或生成的类型） |
| I12 | **SCCP 端口是字符串键**：`call_port('gate_deliver')` 重命名不报错 | 3 端口 | 已有端口名常量 + 启动自检（◐） |

**I 最高的三项**：I1（能力税）、I3（注入宽度）、I5（副本漂移）。三者都在"每加一个能力就要多记 N 件事"这一条主线上——**这正是解耦反噬的经济学表现**。

---

## 6 核心视角：解耦反噬与依赖链爆炸

### 6.1 生成机制（为什么"拆"会变成"链"）

| 机制 | 动作 | 直接后果 | 在本仓的实例 |
|---|---|---|---|
| M1 barrel | 目录加 `index.ts` 转出全部兄弟 | 任何跨目录引用都变成"进 barrel 再出来"，跳数 +1 | 32 个 `index.ts`；**真纯转发只有 4 个 / 68 行**（◐ host-audit §8.1），所以病症不在"转发文件多"，而在 **barrel 的图效应** |
| M2 注入大对象 | 把"import 一个单例"换成"参数传一个含全部依赖的对象" | 全局变量改名叫 `E`，耦合矩阵不变，类型闭包变大 | `HttpRouteDeps`(29)、`PlanCallDeps`(41) |
| M3 能力一字段 | 每加一个模块就加一个 `ensureXxx` | 接口与能力数线性增长，所有构造点同步改 | 35 个 `ensureXxx` |
| M4 拆类不拆状态 | 把大类的 5 个职责搬到 5 个文件，各自要一个 Host 接口 | 行数增加、文件增加、接口增加；状态仍在一处 | sessions **24 文件 5252 行 / 7 个 Host 接口** |
| M5 门记史 | 为让不变量门放行新变更，在门里登记白名单 | 门变成第三真源，且随时间单调增长 | `check-parity.mjs` **7 个 `DECLARED_*`** |

### 6.2 证据 1：值级最深 18 跳（逐跳）

```
 1 runtime/gateway.ts                     (纯 re-export 入口)
 2 runtime/gateway/app.ts                 (组装 E 29 字段)
 3 runtime/engine.ts                      (纯 re-export)
 4 runtime/core/engine/index.ts           (barrel)
 5 runtime/core/engine/assemble.ts        (5 次 Object.assign 突变袋)
 6 runtime/execution/jobs/index.ts        (barrel)
 7 runtime/execution/jobs/api.ts
 8 runtime/execution/jobs/start/index.ts  (短转发)
 9 runtime/execution/jobs/script/index.ts (barrel)
10 runtime/execution/jobs/script/preload.ts
11 runtime/foundation/kernel/index.ts     (barrel)
12 runtime/foundation/kernel/api.ts       (986 行，35 个 ensureXxx)
13 runtime/foundation/output/index.ts     (barrel)
14 runtime/foundation/output/render.ts
15 runtime/foundation/evidence.ts
16 runtime/catalog/index.ts               (barrel)
17 runtime/catalog/logic.ts
18 runtime/catalog/tools.ts
19 runtime/catalog/data.ts                (叶子：纯数据表)
```

**读法**：18 跳里 13 跳是 barrel / 纯转发 / 短转发（第 1、3、4、6、8、9、11、13、16 跳 + 2、5 的组装性质）。**排除转发行，真实语义深度约 6 跳**，与 Python 侧持平。也就是说：**解耦成本 = 12 跳纯中介**。这不是"分层"，这是"层间转运"。

**全仓分布（◐ contracts-audit §调用级）**：**101/304 模块（33%）到最深叶 >5 跳**，中位深度 4、最大 18。长链不是个别现象，是分布的中段偏右。对照：宿主侧 `src/index.ts` 到最深叶也有 **15 跳**（index → plugin → plugin-surfaces → tools/index → session/execute → session/reload → host/reload → backend/drain → host/http → backend/index → spawn → host-manifest → constants → host-api-baseline → contracts/dynamic）。

**调用级更差**：一次 GUI op ≈ **20 跳**（含 `E[route.ensure]()` 动态派发 + Python `_facade.load_impl` 的运行时扫盘）。静态图**低估**了 DI 型耦合——`frame/headless/view` 静态 1 跳，真实工作经 `E.engine.*` 走 3–4 层。

**宿主侧调用级（◐ host-audit §8.3）**：`blender_op` 本地无头车道 **18 跳**（host 12 + runtime 6）到 `spawn`，**21 跳**才到 bpy；其中**前 5 跳是会话探针**（`requireReadySession → resolveSession → listSessions → sessionAction → backendPost`），而**同一个 `/lease list` 在 4 个工具里各走一遍**——这一条可砍 2 跳（探针结果在 `exec` 生命周期内可复用）。`reload` **14 跳**且跨 2 个代际 + 1 个构建边界；`blender_py` **12 跳 + 4 次 HTTP 往返**。

### 6.3 证据 2：单路由的类型闭包 = 55% 仓库

14 条业务路由（`runtime/http/routes/*.ts`）：

| 路由 | 值级深度 | 类型级深度 | 值级闭包 | 类型级闭包 |
|---|---|---|---|---|
| health.ts | **7** | 24 | 35 | **171** |
| job.ts | 6 | 24 | 26 | 170 |
| act/loop/opt/perf/plan/preset/txn/worker | 6 | 24 | 20–22 | 169–170 |
| commands.ts | 5 | 24 | 9 | 169 |
| frame/headless/view | 1 | 24 | **1–2** | 168 |

**两个结论**：(1) `frame/headless/view` 证明"薄路由"是可达的（值闭包 1–2）；(2) 其余路由的类型闭包都是 169+，**因为它们都 import `deps.ts`，而 `deps.ts` 的 `HttpRouteDeps` 直接引用 `EngineSurface` / `SessionRegistry` / `JobQueue` / `SelectionStoreView`——四个大类型各自拖入整个子系统**。这就是 M2 的量化：**接口不是最小面，是全景窗**。

**宿主侧同构**（◐ host-audit §8.5）：`tools/op/index.ts` 的传递闭包 **35 文件 / 4415 行（占 src 39%）**，`session` 29、`py` 29、`run` 28、`see` 28、`inspect` 21；`plugin.ts` 88 文件 = **99% of src**。**读一条工具路径平均要打开 28 个文件**——这不是"一个职责一个文件"，而是"一条路径没有归属"。

### 6.4 证据 3：能力税（新增 1 family / 1 op）

```
`34b9c9f` 加 1 个 op（contract.fingerprint）：
  config/exceptions.json · scripts/check-parity.mjs(+49 行白名单) · scripts/sync_counts.mjs · MIGRATIONS.md
```

```
`f285912` 加 2 个 family（anim / toon，约 30 op）29 文件：
 生产 13：config/contracts.json · config/routing.json · runtime/catalog/data.ts · runtime/classes.ts
          runtime/core/dispatcher/index.ts(+2) · runtime/core/dispatcher/routes.generated.ts · runtime/core/kernel/api.ts
          runtime/paths.ts · runtime/py/modules.json · runtime/py/core/__init__.py · runtime/py/core/anim.py
          runtime/py/render/__init__.py · runtime/py/render/toon.py
 契约/测试 16：BEHAVIOR_MATRIX.{json,md} · capability.lock.json · plan_readonly.baseline.json
          · 6 个 js contract 测试 · 5 个 python 测试
```

**这是一次能力扩展的全部"知识"**：op 名、family、路由、模块路径、catalog 元数据、只读清单、计数、行为矩阵——**7 类事实、13 个生产落点**。Suh 的信息公理要求"实现同一 FR 的信息量最小"，此处每次都要求操作者记住 7 类事实。

### 6.5 证据 4：会话域的"拆分税"

**附**：新增 1 个**本地车道 op** 要改 **9 处**，其中 `src/tools/op/execute.ts:29` 与 `runtime/execution/local-op/driver.ts:101` 是**纯文案副本**（真源在 `config/local-ops.json`），且门不覆盖（◐ host-audit §8.6）。这是 D5 在同一能力上的第二次收费。

| 项 | 拆分前 | 现在 |
|---|---|---|
| `registry.ts` | 1193 行 | **538 行**（-655） |
| sessions 目录合计 | — | **24 文件 / 5252 行** |
| 协作者 | 1 类 | 5 个类 + **7 个 `*Host` 接口**（WriteAuthority / ConsentBook / SessionViews / InstanceBook / SessionLifecycle / VirtualGui / GrantOps） |
| registry 仍做的方法转发 | — | `prune: () => this.prune()`、`findForCaller: (caller) => ...`（`registry.ts:387-388` 一带） |

**判定：收益真、成本也真。**收益是"单文件可读"（1193→538）；成本是 FR1 的实现分布到 24 文件 5252 行、7 个接口，且每个协作者都通过 host 接口回调 registry —— **耦合从"类内私有字段"变成"接口方法表"**，Suh 意义上仍然是 X（共享可变状态），只是形状更文明。**要继续拆，必须先把 `sessions` 的状态外置成显式记录存储**，否则第 6 刀只会再造 1 个接口。

### 6.6 证据 5：注入宽度 40 + 23 字段

| 对象 | 字段 | 其中 | 消费者 |
|---|---|---|---|
| `PlanCallDeps`（`runtime/core/dispatcher/index.ts:2-43`） | **41** | 35 个 `ensureXxx: () => Promise<unknown>`（39 family 几乎一对一） | `plan-call.ts` 里 **13 个函数**都收 `E: PlanCallDeps` |
| `HttpRouteDeps`（`runtime/http/routes/deps.ts`） | **29** | engine / sessionRegistry / jobQueue / leaseAcquire / isReadOnly / gatewayControl … | 14 条路由 + sessions 子路由 |

`ensureXxx` 的两个可删理由：
1. 全部是 `() => Promise<unknown>`，**零类型约束**——注入 35 个"任意异步函数"等于注入 35 个 `any`；
2. 实现处是 `runtime/foundation/kernel/api.ts:488` 一带的 `ensureAnim: () => ensureAnim(d)` —— **同一件事写两遍**（名字一样、只是一层闭包），纯 M3 增长。

### 6.7 证据 6：门成了第三真源

`scripts/check-parity.mjs` 里 7 个声明表：`DECLARED_TOOL_SURFACE_3_1`、`DECLARED_CATALOG_REMOVALS`、`DECLARED_CATALOG_ADDITIONS`、`DECLARED_CATALOG_OP_ADDITIONS`、`DECLARED_READ_ONLY_ADDITIONS`、`DECLARED_CATALOG_TEXT_PATCHES`、`DECLARED_ENGINE_REMOVALS`。

**设计意图是对的**（不变量门 + 显式声明变更），**但代价被低估**：这份"变更史"必须与 catalog 保持严格相等，于是每次能力变更同时改 **catalog + 白名单 + lock + 文档** 四处；且白名单只增不减（`DECLARED_READ_ONLY_ADDITIONS` 已累积 7 条）。信息量 O(变更次数)，**与"单源"目标相反**。

**更糟的是"真源"标签也错**：`ARCHITECTURE.md:26` 把 `capability.lock.json` 写成计数真源，实测它是**手写冻结的副本**（无生成器、9 个测试读它），真源是 `runtime/catalog/data.ts`。于是"39/275"这一组事实有**两个可写真源**：catalog（真）与 lock（副本），加门白名单（第三），加 19+8 份文档（第四），加 `op-contract.test.ts` 的 7 个字面量（第五）。

**同步工具自身有盲区（元反噬的实证）**：`node scripts/sync_counts.mjs --dry` 报"需改 0 个文件"，同仓 `ARCHITECTURE.md:58` 仍写着 `6/38/270/45/44`。原因：27 个含该事实的文件里有 8 个不在同步集，且正则不匹配 `6 / 38 / 270 …` 与 `（45 行）` 这两种形状。**门绿了，事实还是错的。**

**替代**：把"声明"折进真源本身（catalog 条目带 `since: '3.3'` 字段），门只做"当前 catalog 是否自洽 + 与生成物相等"，不再存第二份列表。

### 6.8 判定表：必需 vs 反噬

**三对局部耦合（宿主层，◐ host-audit §0）**：

1. **{FR1 会话, FR3 取帧} × {会话解析, 取帧}**：`presence.view` 由 `see/capture.ts:82` 写、`shared/session.ts:243` 读 —— 两条 FR 通过一个可变视图耦合。
2. **{FR2 规划, FR7 契约} × {op 实现, 契约数据}**：白名单与计数的"事实"寄居在实现文件里（`op/execute.ts:29`、`config/local-ops.json`），契约 FR 不得不读实现。
3. **{FR5 回执, FR6 生命周期} × {层清单, 构建桥}**：两条 FR 只能共用一根跨界桥（`runtime-bridge.ts`），桥的导出面动一次两边都动。

| 间接 | 类型 | 收益（实测） | 成本（实测） | 判定 |
|---|---|---|---|---|
| `foundation` 分层 | 目录边界 | `execution→core` **0**；`foundation→core` **0** | 0（仅路径迁移） | **必需** |
| `K.dsh_ports` 端口 | 注册表 | 跨域 import **0**；core↔export API 字面双向归零 | 3 个字符串键 + 查表 | **必需** |
| 生成物（routes / local-lane / availability） | 代码生成 | 手写副本 45 行 → 1 生成；`check:routes` 可验 | 2 份 `local-lane`、3 份 availability | **必需（但副本要收 1）** |
| 写门 `sessionWriteGate` + `shouldGateWrite` | 单入口 | 8 条写路由的三元式消失；默认过门 | 2 条例外数据 | **必需** |
| **32 个 barrel** | M1 | 导入路径短 | 值级 +12 跳；6 个类型环；删除假阳性 | **反噬** |
| **`HttpRouteDeps`(29)** | M2 | 组装集中一处 | 类型闭包 169/306；写门可被绕过 | **反噬** |
| **`PlanCallDeps.ensureXxx`(35)** | M3 | dispatcher 不 import 35 模块 | 41 字段透传；`()=>Promise<unknown>` 零约束 | **反噬** |
| **sessions 7 Host 接口** | M4 | registry 1193→538 行 | 24 文件 5252 行；接口表复制方法 | **半反噬**（可继续拆但需先外置状态） |
| **`check-parity` 7 白名单** | M5 | 不变量门可放行受控变更 | 第三真源；O(变更次数) 增长 | **反噬** |

### 6.9 DBI 汇总与阈值

| 指标 | 实测 | 阈值 | 状态 |
|---|---|---|---|
| D1 值级最大跳数 | 18（去中介后 6） | ≤8 | **越线** |
| D2 类型闭包占比 | 55% | ≤25% | **越线** |
| D3 barrel 占比 | 10.5% | ≤5% | **越线** |
| D4 注入宽度 | 41 / 29 | ≤12 | **越线** |
| D5 能力税 | 29 文件（13 生产） | ≤8（3 生产） | **越线** |
| D6 事实副本数 | ≥4 | 1 | **越线** |

**总判定：解耦反噬已发生，且是系统性的**——五项越线不是五处独立疏漏，而是同一手法（M1–M5）在不同层重复使用的结果。

---

### 6.10 元反噬：耦合指标本身被窄化到刚好通过

这是比 M1–M5 更深的一层：**度量口径被选成"能证明达标"的那个口径**。

| 声明 | 实际口径 | 覆盖不到的耦合 | 后果 |
|---|---|---|---|
| 「Python 跨域 import **0**」 | 只扫 `ast.ImportFrom`（`test_runtime_layout.py:129-146`） | `importlib`、`api("name")`、端口、facade | 34 处跨域点里 **30 处不可见** |
| 「**0 环**」 | 只算值级 import、文件粒度 | 类型闭包、包粒度、字符串通道 | 包级双向（§4.6）与 6 个类型环都不在视野 |
| 「契约**单源**」 | 只比 catalog 与 lock | 门脚本 7 个白名单、文档 5 处副本、4 份路由集合 | "单源" = 真源 + 白名单 + 副本 |
| 「写门**单一入口**」 | 只数入口函数 | 判定知识跨 6 个模块（§4.8） | 入口 1 个、知识 6 份 |
| 「registry 拆到 **535 行**」 | 只数单文件行数 | 5 个协作者 + 7 个 Host 接口 + 域内 5252 行 | 单文件达标、域总量上升 |
| 「`sync_counts` 已同步」 | 只改匹配正则的文件（27 中 8 个漏） | 带空格的 `6 / 38 / 270` 与 `（45 行）` 形状 | `--dry` 报 0 改动，文档仍错 |
| 「`check-parity` 守住契约」 | 对 `b8778c8` 的 git 基线 worktree 做差分 + 6 张白名单 | 白名单自身的历史累积、基线越老越松 | 673 行门 + `DECLARED_*` 账本，每次 catalog 变更收费 |

**这是古德哈特定律的架构形态**：一旦把某个形状写成门，实现就向这个形状的定义收窄，而不是向目标收窄。上一版的"✅ 已收口"因此大多是**真的**——但只对被收窄的那个口径成立。

**对治**：门只测**结果量**（跳数 ≤8、闭包 ≤25%、能力税 ≤8、副本数 =1），不测**形状**（"有没有 import"、"有没有环"）。形状可以合法地绕过，结果不能。

---

## 7 与 ARCHITECTURE.md 的差异（复核清单）

| 上一版断言 | 复核结果 | 证据 |
|---|---|---|
| 基线 `5476cb3` | 已过时，HEAD `67a2c95`（P2 之后 3 个提交，含 1 个 op + 技能页） | `git log -1` |
| TS 303 文件 / 1094 边 | **306 / 1039** | `metrics.mjs` |
| 值级 SCC 0 | ✅ 成立 | `metrics2.mjs` |
| 类型级 6 环"全 barrel，可接受" | 环成立，但**未度量闭包成本**（55%） | §4.2 |
| "execution→core 0 / foundation→core 0" | ✅ 成立 | `metrics.mjs` |
| "core→execution 16" | **✅ 成立**：16 条（`engine/assemble.ts` 7、`queue/job-args.ts` 4、`queue/spawn-executor.ts` 2、其余 3；含 2 条 `import type`） | `grep -r ".../execution" runtime/core` |
| "Python 单点 5 个 / 跨域 0" | 跨域 0 ✅；SCC 0（源码 import 口径） | `metrics3.mjs` |
| "44 模块 / 45 模块" | **文档内不一致**：`:26` 45（**对**），`:117/:179/:279` 44（**过时**）；实测 `modules.json.modules` = **45** | `node -e` |
| "45 路由行 / 46 路由行" | **文档内不一致**；实测 `routing.json.routes` = **46**，`:134` 的"45 行"、`:279` 的"10/45"过时 | `node -e` |
| "29 HTTP 路由" | **当时成立**：`CONTRACT_ROUTES` 实测 **29**；现已收敛为 **26**（见顶部时效性校正） | `node -e` |
| "A 列 9 格不是耦合源" | **不成立**：`src/tools` 46 文件 7317 行，`op/execute.ts` 闭包 28 / 深 9 | §3.3 |
| "`PlanCallDeps` 40 字段" | **✅ 40 成立**（35 个 `ensureXxx`）；但 `HttpRouteDeps` 是 **23 具名 + `[k:string]:unknown`**，实传 29 项——索引签名让"注入宽度"无上界 | `sed -n "2,43p" runtime/core/dispatcher/index.ts` |
| "`Object.assign` 8 次 / `as unknown as` 29" | **5 次**（`assemble.ts:70-80`）/ **38 处生产、85 处含测试（48 文件）** | `grep` |
| "worker.py 1452 行" | **1607 行** | `metrics3.mjs` |
| "`DSH_*` 46 个 / config.ts 24 处" | **无法复现**：唯一 **88**、出现 **312 次**、config.ts 内 **30** 次（口径 `grep -rhoE "DSH_[A-Z0-9_]+"`，含注释，属保守上界） | `grep` |
| "只读 op 104" | **不符：109**（`src/tools/op/read-only.ts:9-122`） | ◐ py-domain-audit §9#10 |
| "端口 3 个" | **不符：4 个名字 / 5 个注册点**（`view_capture`/`deliver_export`/`deliver_verify`/`gate_run`） | ◐ py-domain-audit §9#5 |
| "worker.py 1452 行" | **不符：1606 行** | `wc -l` |
| "Python 源码层 5 个单点" | **只在"仅字面"口径成立**；计入 `api("name")` 12 处 + 端口 4 条后五域 = **1 个 SCC / 34 处跨域点** | ◐ py-domain-audit §3 |
| "29 HTTP 路由"（集合） | 契约名 29 成立；但**同一事实 4 份副本**：`CONTRACT_ROUTES`(29) / 派发表(23 条) / `route-contract.test.ts` / `BEHAVIOR_MATRIX.md:318+` | ◐ runtime-ts-audit §2 |
| 文档未记：`foundation ⇄ config` 包级双向 | **12 / 9 条边**（§4.6） | `grep` |
| 文档未记：`POST /job` 双作业引擎 | 两套引擎、两套 caller、两套 args，其中一套**无归属校验**（§4.7） | ◐ runtime-ts-audit §0 |
| "死模块已清" | ✅ 未见 `headless/receipts` | `ls` |
| "`receipt.ts` 是 verdict 唯一构造器" | **部分不符**：`receipt.v2` 字面量确为 1 处；但 verdict 有**第二推导点** `op/plan-response.ts:187-190`（不经 `deriveVerdict`），另有 3 处 `verdict:null` | ◐ host-audit §2 |
| "共享面只有 `shared/session.ts` + `frame-cache`" | **不完整**：还有 `shared/queue-job.ts`（2 工具）、`shared/frame-key.ts`（2 工具）；`shared/session.ts` fan-in **9** | ◐ host-audit §2 |
| "`client/index.js` 3058 行" | `wc -l` = **3057**；3058 是 `check-client-budget` 的 ratchet 上限 | ◐ host-audit §2 |

**结论**：上一版的**定性结论**（主干解耦）成立；**定量证据**普遍过时，且其"耦合已收口"的叙事掩盖了本报告 §6 的五项反噬。

---

## 8 最小改动集（按收益/成本排序）

> 收益排序与执行波次见 [待办收益审计-2026-11-30](docs/待办收益审计-2026-11-30.md)：5 批并行审计、53 条存活待办，按用户/开发者收益分桶，并证伪了本报告 §8 中 9 条「已失效」待办。

### P0-A 收 barrel（D1 18→≤9，D3 10.5%→≤4%）

> **现状（2026-11-30 实测）**：按 D3 的字面定义（"`index.ts` 且仅有 re-export/聚合"）**已达标**——纯转发 barrel 只剩 **2/305 = 0.66%**（`src/index.ts`、`runtime/execution/local-op/index.ts`），远低于 ≤5%；未达标的是另两项：`index.ts` 总数仍有 **25**，D1 值级最深 **14** 跳（阈值 ≤8）。原文的 32/10.5% 数的是全部 `index.ts`，与 D3 定义的人群不同。

1. **删 3 个纯 re-export 入口**：`runtime/gateway.ts`、`runtime/engine.ts`、`src/host/runtime-bridge.ts` 的转发层（后者保留，因跨 `lib/` 边界），改成直接 import 目标。预期 D1 -2。
2. **拆 chain barrel**：`execution/jobs/index.ts`、`jobs/start/index.ts`、`jobs/script/index.ts` 三个 barrel 合并为 `jobs/api.ts` 的显式导出清单；`foundation/kernel/index.ts` + `output/index.ts` 同理。预期 D1 -5。
3. **禁止"route → 另一 route 的业务模块"**：`session/close.ts` 不 import `control.ts`/`health.ts`，把 `buildReloadReport`/`hostLayerAtEdge` 移到 `core/hot-reload.ts` 与 `foundation/layers.ts`（它们本来就该在那）。预期类型闭包 -20%。

### P0-B 路由能力化（D4 23/29 → ≤8/路由，D2 55%→≤25%）

把 `HttpRouteDeps` 拆成 4 个窄接口：`EnginePort`（engine/describeConfig/engineProvenance）、`SessionPort`（registry/leaseGate/leaseView）、`JobPort`（jobQueue/trimJob）、`HttpKit`（json/hostJson/streamJson/readBody/bump/isReadOnly/stats/PORT）。
每条路由只声明它用的那一个（`createRoutes` 按路由分发）。**顺带解决写门可绕过问题**：`leaseAcquire` 不再出现在路由可见面里。

### P0-C `ensureXxx` 收 1（D4 40 字段 → ≤8）

`PlanCallDeps` 用 `loadModule(name: ModuleName): Promise<unknown>` 替代 35 个字段；`ModuleName` 由 `modules.json` 生成（`as const` 联合类型），重命名可编译期发现。预期：`dispatcher/index.ts` 43 行接口 → 8 行；`kernel/api.ts` 少 35 个一行闭包。

### P0-D 双引擎收口（净增 I 最大的一项）

> **现状（2026-11-30 实测）**：**已落地**。`runtime/http/routes/job.ts` 只接受 `{surface:"queue"}`，其余（含 legacy `op:"start|kill|collect|status|wait"`）一律 410 `legacy_job_surface_retired`；队列 miss 由 `ledgerStatus` 回退磁盘台账；`callerFromHeaders` 已删，全仓只剩 `callerFromRequest`，`runtime/http` 对 `execution/jobs` 已无代码依赖（仅注释提及 `/host/jobs` 自省视图）。

1. `routes/job.ts:78` 的 legacy `op:start|kill|collect|status|wait` 分支返回 `410 use_surface_queue`（保留一个版本周期）；
2. `execution/jobs` 只服务进程内调用（`plan-call.ts` 的 `jobStart`），不再暴露到 HTTP；
3. 删 `handler.ts:20-33` 的 `callerFromHeaders`，全仓只用 `callerFromRequest`。

验收：`/job` 只有一条路径能创建作业；`grep "from .*execution/jobs" runtime/http` = 0。

### P0-E 写门合并（6 模块 → 1 模块）

> **现状（2026-11-30 实测）**：**部分落地**。只读 op 的判据已收进 `runtime/http/write-skip.ts`（`READ_ONLY_OPS` / `isReadOnly` / `shouldGateWrite`），表本体只有一份（`/plan` 的清单由 `runtime/catalog/data.ts` 的 `PLAN_READ_ONLY_OPS` 注入）；`runtime/http/lease.ts` 只余租约、不再持有只读表，也不反向 import 写门；10 条写路由统一走 `writeGate()`。剩下的是"6 模块链 → 1 模块"的收口，另片在改。

`http/write-gate.ts`：一张 `READ_ONLY_OPS` 表 + 一个 `decideWrite(payload, registry)` 返回 `{allow}` 或 `{status, body}`；删 `routes/deps.ts` 的 `isReadOnly` 字段与 `lease.ts:159` 的第二份只读表。验收：`write-skip.test.ts` 6 条断言改为直接测 `decideWrite`。

### P1 能力税（D5 29→≤8）

1. `config/contracts.json` + `config/routing.json` + `runtime/py/modules.json` 合成 **一份 `capability.json`**，其余由 `gen-*` 产出（含 catalog 条目、Py 注册、routes、只读清单、lock）。
2. 门白名单折进真源（`since` 字段），删 5 个 `DECLARED_*`。

### P2 副本收敛（D6 ≥4→1）

文档中的计数改为生成区段（`<!-- gen:counts -->`），`sync_counts` 直接写；`src/contracts/local-lane.ts` 与 `runtime/contracts/local-lane.ts` 合并（宿主改用 `lib/runtime/contracts` 产物）。

### 不建议做的（防反噬）

- 不要为了"消灭类型环"而把 barrel 改成 `export type` 重定向——那只是把环藏进类型层。
- 不要把 sessions 再拆第 6 刀：先把状态外置（`SessionStore` 显式记录），否则只会多一个 Host 接口。
- 不要给 `PlanCallDeps` 加更多字段来"解耦"：字段数已经与 family 数线性绑定，任何新增都会加剧 M3。

---

## 9 复现

> 下面是**本分支（`0d0fed8`）实测**。§2 表里的 306 文件 / 1039 边 / 32 barrel / 18 跳是**修复前基线**（`67a2c95`），两栏口径不同，别混读；raw 与值级也不同：值级最深 14 跳，raw（把 `import type` 也当边）21 跳。文件数与 barrel 数稳定，边数随 import 增删浮动一两条。

```text
node .audit/ad-audit/metrics.mjs      # 305 文件 / 1032 边（±1 浮动）/ 值级最深 14 跳（raw 含 import type 21 跳）/ 25 个 index.ts
node .audit/ad-audit/metrics2.mjs     # 值级 vs 类型级：14 路由的深度与闭包（平均 17.2 / 169.1）
node .audit/ad-audit/metrics3.mjs     # Python：181 / 266 / 0 SCC / 0 跨域 / 最深 6 跳
git log -200 --pretty=format:'@@%h' --numstat | awk ...   # 平均 17.9 文件/提交
git show --stat f285912                # 能力税：29 文件
git show --stat 34b9c9f                # 1 个 op：4 文件 + 门白名单
```

**分层子报告**（4 份，各自独立复算，未被主报告引用即不代表主报告立场）：`.audit/ad-audit/{host-audit,runtime-ts-audit,py-domain-audit,contracts-audit}.md`

---

## 10 术语

- **解耦反噬（decoupling backfire）**：为降低 A_ij 而引入的间接层，使"依赖链长度 × 知识副本数"上升，净信息量增加。
- **能力税（capability tax）**：新增 1 个可观察能力所需同步修改的文件数。
- **barrel**：目录级 `index.ts` 只做聚合导出，本身不承载行为。
- **DBI**：解耦反噬指数，见 §1.3。
