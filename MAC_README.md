# VideoGrab IDM - macOS 安装使用说明

解压后建议把整个文件夹放到固定位置（例如 `~/Applications/VideoGrab-IDM` 或 `~/Documents/VideoGrab-IDM`），**安装后请勿随意移动或删除该文件夹**。

## 第一步：安装 Chrome 扩展
1. 打开 Chrome（也支持 Edge / Brave / Arc），地址栏输入：`chrome://extensions/`
2. 打开右上角 **「开发者模式」**
3. 点击 **「加载已解压的扩展程序」**
4. 选择解压出来的 **`extension`** 文件夹（插件 ID 已固定为 `pjngnpankcglpialiiopnkomllokidhg`，无需手动修改）

## 第二步：一键安装 macOS 本地下载引擎（yt-dlp + ffmpeg）
1. 进入 `native-host` 文件夹，**双击 `install-mac.command`**
   - 如果 macOS 提示“无法打开，因为来自身份不明的开发者”，请**右键点击 `install-mac.command` → 选择「打开」**；
   - 或者打开终端直接执行：
     ```bash
     bash native-host/install-mac.command
     ```
2. 脚本会自动检测并安装 `yt-dlp` 与 `ffmpeg`（已安装 Homebrew 会自动 `brew install`），并自动向 Chrome / Edge / Brave / Arc 注册 Native Messaging Host。
3. 安装完成后，点击浏览器右上角 **VideoGrab IDM** 图标，点一下右上角状态胶囊刷新，变成绿点 **「本地引擎已连接」** 即可。

## 支持能力
- 直链 MP4 / Range 防盗链 MP4（如新片场等 403 CDN 自动切换 Range 引擎）
- HLS (M3U8 / 伪装后缀 / 字节切片 BYTERANGE / AES-128 / JS 内存流 / PNG 私有块封装)
- DASH (MPD) / HTTP-FLV / WebM / MKV 自动无损封装为 `.mp4`
- 跨站 iframe 播放器自动捕获真实 Referer / Origin / Cookie
- 自动识别网页中文标题 + 下载前标题确认 + 鼠标划词自动填充标题
- 过滤贴片广告，智能置顶「正片推荐」
- 非 DRM 私有播放器兜底：MSE 缓存导出 + 一键「⏺ 录制」

## 默认下载路径
- 浏览器内置引擎：Chrome 默认「下载」目录
- 本地引擎：`~/Downloads/VideoGrab`（可在插件「设置」里自定义，所有任务卡片点 `📂` 可直接在 Finder 定位文件）
