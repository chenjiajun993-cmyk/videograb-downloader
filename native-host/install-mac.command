#!/bin/bash
set -e

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXT_ID="${1:-pjngnpankcglpialiiopnkomllokidhg}"
HOST_NAME="com.videograb.idm.host"
# Install host files into a fixed, space-free, TCC-exempt directory under ~/.videograb-idm
# Why? On macOS Sonoma/Sequoia/Tahoe, putting Native Messaging Host inside ~/Downloads ("VideoGrab-IDM-Mac 2"):
#   1. Triggers macOS TCC privacy block (Chrome child process cannot read/execute scripts inside ~/Downloads!)
#   2. Fails when the folder name has spaces or gets deleted/moved later.
RUNTIME_DIR="$HOME/.videograb-idm"
mkdir -p "$RUNTIME_DIR"
cp -f "$SCRIPT_DIR/host.py" "$RUNTIME_DIR/host.py"
cp -f "$SCRIPT_DIR/host.sh" "$RUNTIME_DIR/host.sh"
if [ -d "$SCRIPT_DIR/.venv" ] && [ ! -d "$RUNTIME_DIR/.venv" ]; then
  cp -R "$SCRIPT_DIR/.venv" "$RUNTIME_DIR/.venv" 2>/dev/null || true
fi
if [ -d "$SCRIPT_DIR/bin" ]; then
  mkdir -p "$RUNTIME_DIR/bin"
  cp -f "$SCRIPT_DIR/bin/"* "$RUNTIME_DIR/bin/" 2>/dev/null || true
fi
HOST_SH="$RUNTIME_DIR/host.sh"
HOST_PY="$RUNTIME_DIR/host.py"

echo "=================================================="
echo "   VideoGrab IDM - macOS 本地引擎一键安装程序"
echo "=================================================="
echo ""
echo "源目录  : $SCRIPT_DIR"
echo "安装目录: $RUNTIME_DIR"
echo "插件 ID : $EXT_ID"
echo ""

# 1. Remove macOS quarantine attribute (Gatekeeper silently blocks Chrome from executing quarantined host.sh!) & ensure executable permissions
xattr -dr com.apple.quarantine "$SCRIPT_DIR" "$RUNTIME_DIR" 2>/dev/null || true
chmod +x "$HOST_SH" "$HOST_PY" "$SCRIPT_DIR/host.sh" "$SCRIPT_DIR/host.py" "$SCRIPT_DIR/install-mac.command" "$SCRIPT_DIR/uninstall-mac.command" 2>/dev/null || true

# 2. Check python3
if ! command -v python3 >/dev/null 2>&1; then
  echo "[错误] 未检测到 python3。"
  echo "请先在终端执行: xcode-select --install 或 brew install python"
  read -r -p "按回车键退出..."
  exit 1
fi
echo "[OK] Python3: $(python3 --version)"

# 3. Install / verify yt-dlp & ffmpeg
NEED_YTDLP=0
NEED_FFMPEG=0
command -v yt-dlp >/dev/null 2>&1 || [ -x "$RUNTIME_DIR/.venv/bin/yt-dlp" ] || NEED_YTDLP=1
command -v ffmpeg >/dev/null 2>&1 || [ -x "$RUNTIME_DIR/bin/ffmpeg" ] || NEED_FFMPEG=1

if [ "$NEED_YTDLP" -eq 1 ] || [ "$NEED_FFMPEG" -eq 1 ]; then
  if command -v brew >/dev/null 2>&1; then
    echo "[安装] 检测到 Homebrew，正在自动安装缺失组件..."
    [ "$NEED_YTDLP" -eq 1 ] && brew install yt-dlp
    [ "$NEED_FFMPEG" -eq 1 ] && brew install ffmpeg
  else
    echo "[提示] 未检测到 Homebrew。"
    if [ "$NEED_YTDLP" -eq 1 ]; then
      echo "[安装] 正在通过独立 Python 虚拟环境安装 yt-dlp..."
      python3 -m venv "$RUNTIME_DIR/.venv"
      "$RUNTIME_DIR/.venv/bin/pip" install --upgrade pip yt-dlp
    fi
    if [ "$NEED_FFMPEG" -eq 1 ]; then
      echo ""
      echo "[提醒] 未找到 ffmpeg（用于高画质音画合并/无损转封装 MP4）。"
      echo "建议稍后在终端安装 Homebrew 并执行: brew install ffmpeg"
      echo "（即使暂不装 ffmpeg，浏览器内置 MP4/HLS/PNG解包/Range 引擎也可直接使用）"
    fi
  fi
fi

# Refresh check
echo ""
if command -v yt-dlp >/dev/null 2>&1; then
  echo "[OK] yt-dlp: $(yt-dlp --version)"
elif [ -x "$RUNTIME_DIR/.venv/bin/yt-dlp" ]; then
  echo "[OK] yt-dlp (venv): $("$RUNTIME_DIR/.venv/bin/yt-dlp" --version)"
else
  echo "[警告] yt-dlp 尚未就绪"
fi

if command -v ffmpeg >/dev/null 2>&1; then
  echo "[OK] ffmpeg: $(ffmpeg -version | head -n 1)"
elif [ -x "$RUNTIME_DIR/bin/ffmpeg" ]; then
  echo "[OK] ffmpeg (local): $("$RUNTIME_DIR/bin/ffmpeg" -version | head -n 1)"
else
  echo "[提示] 未检测到 ffmpeg，后续可运行: brew install ffmpeg"
fi

# 4. Write Native Messaging Host manifest for Chrome, Edge, Brave, Chromium, Arc
MANIFEST_JSON=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "VideoGrab IDM Local Native Messaging Host (yt-dlp + ffmpeg)",
  "path": "$HOST_SH",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF
)

TARGETS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
  "$HOME/Library/Application Support/Arc/User Data/NativeMessagingHosts"
  "$HOME/Library/Application Support/Vivaldi/NativeMessagingHosts"
  "$HOME/Library/Application Support/Dia/User Data/NativeMessagingHosts"
)

echo ""
echo "[配置] 正在注册 macOS 浏览器 Native Messaging Host..."
for dir in "${TARGETS[@]}"; do
  parent_dir="$(dirname "$dir")"
  if [ -d "$parent_dir" ] || [[ "$dir" == *"Google/Chrome"* ]]; then
    mkdir -p "$dir"
    printf "%s\n" "$MANIFEST_JSON" > "$dir/$HOST_NAME.json"
    echo "  已写入: $dir/$HOST_NAME.json"
  fi
done

# Create default download folder
mkdir -p "$HOME/Downloads/VideoGrab"

# 5. Live self-test of host.sh -> host.py ping handshake (after yt-dlp/ffmpeg are installed!)
echo ""
echo "[自检] 正在测试本地引擎握手..."
python3 - "$HOST_SH" <<'PYEOF'
import subprocess, struct, json, sys
p = subprocess.Popen([sys.argv[1]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
raw = json.dumps({"action": "ping", "requestId": "selftest"}).encode("utf-8")
p.stdin.write(struct.pack("<I", len(raw)) + raw)
p.stdin.flush()
hdr = p.stdout.read(4)
if len(hdr) != 4:
    err = p.stderr.read().decode("utf-8", "replace")
    print("[错误] host.sh 启动失败:\n" + err)
    sys.exit(1)
n = struct.unpack("<I", hdr)[0]
resp = json.loads(p.stdout.read(n).decode("utf-8"))
p.terminate()
print("[OK] 本地引擎握手成功! yt-dlp=%s ffmpeg=%s python=%s" % (
    resp.get("ytDlp"), resp.get("ffmpeg"), resp.get("pythonVersion")
))
PYEOF

echo ""
echo "=================================================="
echo "  安装完成！接下来请按两步操作："
echo "  1. 打开 Chrome 地址栏输入 chrome://extensions/"
echo "  2. 打开右上角「开发者模式」→ 点「加载已解压的扩展程序」"
echo "     选择本压缩包解压后的 extension 文件夹"
echo "  3. 加载后点插件右上角状态胶囊即可看到「本地引擎已连接」"
echo "=================================================="
echo ""
read -r -p "按回车键关闭窗口..."
