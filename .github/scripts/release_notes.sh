#!/usr/bin/env bash
# 生成 GitHub Release 说明（发布策略：新功能更新在前，选包提示在后，附 PR 引用）
#
# 结构：
#   1. 新功能与更新：优先取 annotated tag 说明里的功能条目；没有时回退到上一个 tag 以来的提交标题
#   2. 关联 PR：自动查询 tag 提交关联的 PR，并合并 tag 说明里显式写的 #N / PR #N
#   3. 下载与选包：频道、多平台包表格与安装说明（放最后）
#
# 用法：release_notes.sh <tag> <channel> <output-file>
# 环境变量：GITHUB_REPOSITORY（默认 zbl201054/rad-music）、GITHUB_SERVER_URL（默认 https://github.com）
set -euo pipefail

TAG="${1:?用法: release_notes.sh <tag> <channel> <output-file>}"
CHANNEL="${2:-release}"
OUT="${3:-notes.md}"
REPO="${GITHUB_REPOSITORY:-zbl201054/rad-music}"
SERVER_URL="${GITHUB_SERVER_URL:-https://github.com}"

TAG_SHA="$(git rev-parse "${TAG}^{commit}" 2>/dev/null || echo "${GITHUB_SHA:-}")"
TAG_TYPE="$(git cat-file -t "refs/tags/${TAG}" 2>/dev/null || echo commit)"

# ---- 1. 新功能与更新 -------------------------------------------------------
RAW_TAG_MSG=""
if [ "$TAG_TYPE" = "tag" ]; then
  RAW_TAG_MSG="$(git for-each-ref "refs/tags/${TAG}" --format='%(contents)')"
fi

FEATURES="$(printf '%s\n' "$RAW_TAG_MSG" | awk '
  NR == 1 && /^Rad Music/ { next }
  /不含用户曲库|cookie/ { next }
  /^(新功能|新增功能|更新内容)[[:space:]]*$/ { next }
  /^(关联[[:space:]]*)?PR[[:space:]]*[:：#]/ { next }
  /^[[:space:]]*$/ { next }
  { print }
')"

if [ -z "$FEATURES" ]; then
  PREV_TAG="$(git describe --tags --abbrev=0 "${TAG}^{commit}^" 2>/dev/null || true)"
  if [ -n "$PREV_TAG" ]; then
    RANGE="${PREV_TAG}..${TAG}"
  else
    RANGE="${TAG}"
  fi
  FEATURES="$(git log --no-merges --reverse --pretty=format:'- %s' "$RANGE" 2>/dev/null \
    | grep -vE '^- (sync:|Merge )' || true)"
fi

if [ -z "$FEATURES" ]; then
  FEATURES="- 本次发布未附带说明，请查看提交记录。"
fi

# ---- 2. PR 引用 ------------------------------------------------------------
PR_NUMS=""
if command -v gh >/dev/null 2>&1 && [ -n "$TAG_SHA" ]; then
  PR_NUMS="$(gh api "repos/${REPO}/commits/${TAG_SHA}/pulls" --jq '.[].number' 2>/dev/null || true)"
fi
# tag 说明 / tag 指向提交里显式写的 #N 或 PR #N 也补充进来（去重）
EXPLICIT_PRS="$( { printf '%s\n' "$RAW_TAG_MSG"; git log -1 --format='%B' "${TAG}^{commit}" 2>/dev/null || true; } \
  | grep -oE '(PR[[:space:]]*|#)[0-9]+' | grep -oE '[0-9]+' || true)"
ALL_PRS="$(printf '%s\n%s\n' "$PR_NUMS" "$EXPLICIT_PRS" \
  | tr -d '\r' | grep -E '^[0-9]+$' | awk '!seen[$0]++' || true)"

if [ -n "$ALL_PRS" ]; then
  PR_LINKS=""
  for num in $ALL_PRS; do
    if [ -n "$PR_LINKS" ]; then PR_LINKS="${PR_LINKS}、"; fi
    PR_LINKS="${PR_LINKS}[#${num}](${SERVER_URL}/${REPO}/pull/${num})"
  done
  PR_LINE="关联 PR：${PR_LINKS}"
else
  PR_LINE="关联 PR：未关联到 PR（请先创建 PR 再打 tag，或手动补充引用）"
fi

# ---- 3. 输出（新功能在前，选包提示在后） ------------------------------------
cat > "$OUT" <<EOF
### 新功能与更新

${FEATURES}

${PR_LINE}

### 下载与选包

频道：\`${CHANNEL}\`（客户端「设置 → 版本」可按频道检查更新）

多平台发布：

| 形态 | 文件 | 说明 |
| --- | --- | --- |
| Windows 桌面端（安装包） | \`*-win64-desktop-setup.exe\` | **推荐**。双击安装（中英双语向导，安装位置可改，默认 \`%LOCALAPPDATA%\\Programs\\RadMusic\`），客户端「检查更新」也走这个包 |
| Windows 桌面端（免安装） | \`*-win64-desktop.zip\` | 解压后双击 \`radmusic_desktop.exe\`，自带窗口，不需要浏览器 |
| Android | \`*-android-arm64.apk\` | 手机上安装，WebView 壳 + arm64 服务端 |
| Windows web 版 | \`*-win64.zip\` | 运行 \`radmusic_server.exe\`，浏览器访问 http://127.0.0.1:8765/ |
| Linux web 版 | \`*-linux-x86_64.tar.gz\` | 运行 \`radmusic_server\` 后浏览器访问 |
| macOS web 版 | \`*-macos-arm64.tar.gz\` / \`*-macos-x86_64.tar.gz\` | 同上，按芯片选包 |

说明：桌面端从这一版起用**安装包**自更新（静默安装 + 自动重启）；老的免安装版可以
手动下载上面的 setup.exe 原地升级（安装目录选成它所在的位置即可）。
退出程序时会连同它拉起的插件进程一起关掉。
发布包不含用户曲库数据，也不含 cookie；网页 UI 与插件目录会在同级自动探测，无需额外参数。
在线音源插件需自行按 plugins/*/README.md 生成 cookie.txt（安卓本机模式没有在线音源，插件是 Python 进程）。
桌面端与安卓端都是未签名程序，部分安全软件会拦截，把目录加入信任列表即可。
EOF

echo "已生成 Release 说明：${OUT}"
