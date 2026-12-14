#!/bin/bash
HOST_NAME="com.videograb.idm.host"

TARGETS=(
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
  "$HOME/Library/Application Support/Google/Chrome Beta/NativeMessagingHosts"
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
  "$HOME/Library/Application Support/Arc/User Data/NativeMessagingHosts"
)

echo "正在卸载 VideoGrab IDM macOS 本地引擎配置..."
for dir in "${TARGETS[@]}"; do
  if [ -f "$dir/$HOST_NAME.json" ]; then
    rm -f "$dir/$HOST_NAME.json"
    echo "  已删除: $dir/$HOST_NAME.json"
  fi
done
echo "卸载完成。"
read -r -p "按回车键关闭窗口..."
