#!/usr/bin/env bash
# gen-changelog.sh — 从 git log 自动生成 CHANGELOG.md 的新增条目
# 用法：
#   bash scripts/gen-changelog.sh            # 预览，不写文件
#   bash scripts/gen-changelog.sh --write    # 写入 CHANGELOG.md（保留原有，追加新条目到 ## [Unreleased]）

set -euo pipefail

MODE="${1:-preview}"  # preview | write

# 分类 commit message
FEATS=$(git log --pretty=format:"- %s" --grep='^feat\b' --grep='^feat:' -E HEAD)
FIXES=$(git log --pretty=format:"- %s" --grep='^fix\b' --grep='^fix:' -E HEAD)
PERF=$(git log --pretty=format:"- %s" --grep='^perf\b' --grep='^perf:' -E HEAD)
REFACTOR=$(git log --pretty=format:"- %s" --grep='^refactor\b' --grep='^refactor:' -E HEAD)
DOCS=$(git log --pretty=format:"- %s" --grep='^docs\b' --grep='^docs:' -E HEAD)
OTHERS=$(git log --pretty=format:"- %s" --grep='^[^a-zA-Z]' -E HEAD \
  | grep -v '^- ' || true)

# 同时包含合并和常规提交的标题
ALL_RAW=$(git log --pretty=format:"%H %s" HEAD)

# 从 commit body 里的 BREAKING CHANGE 或 Conventional Commits breaking 找 breaking changes
BREAKING=$(git log --pretty=format:"%B" HEAD | grep -E 'BREAKING[ -]CHANGE|^[a-z]+!:' || true)

OUTPUT=""

# 清理 git commit subject 中的 conventional commit 前缀
clean_subj() {
  echo "$1" | sed 's/^- \([a-zA-Z]*\)(\([^)]*\))[: ]*/- /' | sed 's/^- \([a-zA-Z]*\)[: ]*/- /'
}

append_section() {
  local title="$1" items="$2"
  local cleaned
  cleaned=$(clean_subj "$items")
  if [ -n "$cleaned" ]; then
    OUTPUT="${OUTPUT}### ${title}
${cleaned}

"
  fi
}

append_section "Added"      "$FEATS"
append_section "Changed"    "$REFACTOR"
append_section "Performance" "$PERF"
append_section "Fixed"      "$FIXES"
append_section "Documentation" "$DOCS"
[ -n "$BREAKING" ] && append_section "BREAKING" "$BREAKING"

if [ "$MODE" = "--write" ]; then
  if [ -z "$OUTPUT" ]; then
    echo "⚠️  没有新的 conventional commits，CHANGELOG.md 保持不变"
    exit 0
  fi
  # 在 CHANGELOG.md 的 "## [Unreleased]" 之后、下一个 "## [" 之前插入
  python3 - "$OUTPUT" <<'PY'
import sys, re
changelog_path = "CHANGELOG.md"
new_content = sys.argv[1]
with open(changelog_path) as f:
    text = f.read()
# 找 ## [Unreleased] 之后的 ### Added 或下一个 ## [
pattern = r'(## \[Unreleased\][\s\S]*?)(?=\n## \[|\Z)'
def repl(m):
    head = m.group(1).rstrip()
    return head + "\n\n" + new_content.rstrip() + "\n"
new_text = re.sub(pattern, repl, text, count=1)
with open(changelog_path, 'w') as f:
    f.write(new_text)
print("✅ CHANGELOG.md 已更新")
PY
else
  echo "=== CHANGELOG 预览 ==="
  if [ -z "$OUTPUT" ]; then
    echo "（没有找到符合 Conventional Commits 格式的 commit）"
    echo "可以这样写 commit message:"
    echo "  feat: 新增区域截图功能"
    echo "  fix: 修复全屏键盘快捷键"
    echo "  refactor: 拆分 background.js"
  else
    echo "$OUTPUT"
  fi
  echo ""
  echo "提示: 加 --write 写入 CHANGELOG.md"
fi
