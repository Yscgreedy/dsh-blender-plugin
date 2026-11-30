#!/usr/bin/env bash
# Install the bundled Blender skills for non-DSH hosts.
# v3.3.1: skills/ ships a router plus task pages (one directory each) - install all of them,
# otherwise the router routes to pages that are not there.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/sixtysevenlf/dsh-blender-plugin/main/skills/blender-modeling/install.sh | bash
# Installs into ~/.dsh/skills/<skill-name>/.
set -euo pipefail

REPO_RAW="https://raw.githubusercontent.com/sixtysevenlf/dsh-blender-plugin/main"
ROOT="${HOME}/.dsh/skills"
SKILLS="blender-modeling blender-workflow blender-mesh-craft blender-refimage blender-assembly blender-delivery blender-render-anim blender-parallel"

fetch() {
  local src="$1"
  local dst="$2"
  curl -fsSL "$REPO_RAW/skills/$src" -o "$dst"
}

mkdir -p "$ROOT"
for s in $SKILLS; do
  mkdir -p "$ROOT/$s"
  fetch "$s/SKILL.md" "$ROOT/$s/SKILL.md"
done

# Router extras and the references every task page points at (shared, kept in one place).
DEST="$ROOT/blender-modeling"
mkdir -p "$DEST/references"
for f in README.md NOTICE.md LICENSE; do
  fetch "blender-modeling/$f" "$DEST/$f"
done
for f in modeling-overview.md multiview-calibration.md 参考图通用还原SOP.md 验收清单.md 曲面算法.md 资产与生成.md 踩坑对照表.md; do
  fetch "blender-modeling/references/$f" "$DEST/references/$f"
done

printf 'Installed %s skills to %s\n' "$(echo $SKILLS | wc -w)" "$ROOT"
printf 'Restart your agent or reload skills, then invoke "blender-modeling" (router) first.\n'
