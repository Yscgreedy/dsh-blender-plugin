# blender-modeling（随插件捆绑）

> **这份 skill 已经并进插件仓库**（`dsh-blender-plugin` 的 `skills/blender-modeling/`），
> 从 **v2.2.0** 起由插件在 DSH 启动时**自动注册为 bundled skill** —— 装插件就自带，
> **不需要**再单独 clone / 下载 / 软链。

## 用户怎么用

- 安装插件并**重启 DSH** 后，会话里的技能目录（`skill` 工具的 available skills 列表）会直接出现 `blender-modeling`；
  模型遇到「建一个 / 捏一个 3D 物体」「按参考图还原外形」「多 agent 分工造一台机器」「装配体检」这类任务时会自动加载。
- 手动确认：在会话里让模型 `skill` 加载 `blender-modeling`，或看技能目录里是否有这一条。
- **优先级**：如果你此前已经把独立仓库装进了 `~/.dsh/skills/blender-modeling`（user 级），它会**优先于**本包内的 bundled 副本
  （DSH 的 rank 规则：user 400 < bundled 600）；两份内容一样，不影响使用。想强制使用包内版本，删掉用户级目录/软链即可。

## 不装插件、只想把 skill 给别的宿主（Claude Code / Codex / Cursor…）

包安装目录就是一份标准 `skills/<name>/SKILL.md` 目录，直接软链或拷贝即可：

```bash
# 找到本包安装位置（示例：DSH profile 的 node_modules）
PLUGIN="$(dirname "$(node -e "console.log(require.resolve('dsh-blender-plugin/package.json'))")")"
mkdir -p ~/.dsh/skills
ln -s "$PLUGIN/skills/blender-modeling" ~/.dsh/skills/blender-modeling   # 或者 cp -r
```

> ⚠ `SKILL.md` **必须保留 YAML frontmatter**（`name` / `description` / `license`）——加载器靠它建技能目录。

## 内容（v3.3.1 · 分片）

**本目录是"总入口（router）"，不是全本。** 按任务拆成 1 个 router + 7 个任务页，每页一目录、各自带 `SKILL.md`：

| 技能 | 什么时候加载 | 覆盖 |
|---|---|---|
| `blender-modeling`（本目录，router） | 任何建模任务的第一页 | 工具面与硬规则、GUI / 无头通道、单位与尺度、证据链与回执、建模类型 → 工具指路、三条铁律与回执读法、路由表 |
| `../blender-workflow/` | 不确定走哪条通道、状态机、plan 族与 op 怎么查、报错卡住 | §1.1、§1.4–§1.6、§2、§4、§5.1、§5.9–§5.11、§6 |
| `../blender-mesh-craft/` | 形体不像、法线、穿模、接缝、收尖、修改器顺序、bpy 写错 | §3、§0.7.1、§A.4–§A.5.1 |
| `../blender-refimage/` | 参考图量尺寸、轮廓反推、白模、同机位对比 | §0.6、Recipe 5.2 / 5.4 / 5.5 |
| `../blender-assembly/` | 多零件装配、干涉 / 浮空、数值门 | Recipe 5.3、§A.6、§A.6.1 |
| `../blender-delivery/` | 导出交付物、强制门、缺陷注入评估 | §0.8、Recipe 5.6 / 5.7 / 5.12、§7 |
| `../blender-render-anim/` | 出图、镜头取景、动画 / 爆炸图、长活与耗时 | §A.6.5 全段 |
| `../blender-parallel/` | 多 agent 并行、分工、写作用域 | §0.5、Recipe 5.8 |

设计约束（改本目录前先读）：

1. **章节号跨页保留**（§0.6 / §A.6 / Recipe 5.3…），任何页都按原编号引用，不重编号。
2. 计数（7 工具 / 39 family / 283 op / protocol 12）**只写在 router 的头部**：`scripts/sync_counts.mjs` 与 `tests/unit/js/contract/skill-counts.test.ts` 只认那一处，分片里重复写必然漂移。
3. 每个任务页末尾必须有 `## 回执契约`：`skill-bundle.test.ts` 会逐页断言。
4. router 的路由表必须提到每一个分片目录名，否则那条技能不可达——同一条测试也会挡下来。

本目录自带的参考（分片里的 `references/xxx.md` 一律相对本目录解析）：

- `references/modeling-overview.md` —— 上游英文原文收录（深水参考；不替代插件架构）。
- `references/multiview-calibration.md` —— 三视图联立标定脚本（可 `--selftest`；与 img_calib/shapesolve 配套）。
- `references/参考图通用还原SOP.md` —— 参考图还原九步（优先 img_digest/probe/measure/calib；无标定不写 mm）。
- `references/验收清单.md` —— 独立验证子代理专用（优先 audit/asm_gate/gate_run/visualreport/eval；约 4.2k 字符）。
- `references/曲面算法.md` —— surface_* 曲面包速查：loft/sweep/patch → tessellate → validate → export，verdict 三态，以及 fit/offset/blend 的纯 numpy 近似与限制。
- `references/踩坑对照表.md` —— **AI 写错 → 正确写法** 12 条（属性注解 / ops 循环 / bmesh 生命周期 / context override / poll / 线程 / handler / evaluated / reload 安全 / 超时≠失败 / 写作用域）。

> **架构优先**：有 plugin op 就不许手写等价几何/验收；catalog 里没有对应能力才写 bpy，并且仍必须回插件门验收。

## 许可与来源

- 本目录内容：**MIT**（见 [LICENSE](LICENSE)），Copyright © 2026 sixtyseven67。
- 派生自两个 MIT 项目（决策树 / 配方 / 坑表 / 六步总纲等），工具调用已改写为本插件 7 个模型工具（`blender_session` / `blender_tx` / `blender_op` / `blender_py` / `blender_see` / `blender_job` / `blender_inspect`）的直连链：
  [RobLe3/cc-blender-skill](https://github.com/RobLe3/cc-blender-skill) ·
  [arjun988/blender-skills](https://github.com/arjun988/blender-skills)。
- 完整归属与本地改动见 [NOTICE.md](NOTICE.md)。
- 非 DSH 宿主装技能：跑本目录的 [`install.sh`](install.sh)；历史上那个独立分发仓库已停更，本目录是唯一真源。

---

**同步口径**：v2.6（2026-10-21）已按插件架构重写 SKILL.md 并校正 references；此后**以本仓库为真源**维护，独立仓库仅作镜像/历史。
