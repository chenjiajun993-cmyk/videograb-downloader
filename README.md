# VideoGrab 视频一键下载

> **深墨磨砂玻璃静态界面 · 类 IDM 12 线程高速下载 · 全站后台预解析秒下 · Windows / macOS 双端同步支持**

🌐 **好友一键下载网页（推荐直接发这个链接给朋友）**：  
👉 **[https://chenjiajun993-cmyk.github.io/videograb-downloader/](https://chenjiajun993-cmyk.github.io/videograb-downloader/)**

📦 **GitHub Releases 历史与最新版压缩包**：  
👉 **[点击直达 Releases 最新版](https://github.com/chenjiajun993-cmyk/videograb-downloader/releases/latest)**

---

## 核心特性

- **后台提前预解析，点击直接秒下**：开启后自动在后台静默解析 YouTube、B站、Pinterest、X/Twitter、抖音、TikTok、Vimeo、微博及各类 HLS(m3u8)/DASH/MP4 网页视频，弹窗亮出「已预解析 · 秒下」后点击下载 0 等待直接满速拉流。
- **双引擎高速下载 + 断点续传**：
  - 浏览器 16 线程并发内核 + 本地 `yt-dlp` / `ffmpeg` 12 线程 IDM 加速引擎；
  - 自动无损合并最高画质音视频为标准 `.mp4`，零另存为弹窗、直存 `Downloads/VideoGrab`；
  - 持久化下载历史记录、支持真实字节级断点续传，内置 403 智能请求头轮换与 Cookie 透传兜底。
- **默认关闭、零打扰开关**：插件默认处于关闭状态，网页不弹悬浮条、后台零嗅探；需要下载视频时点开右上角开关一键启用，用完即关。
- **精准定位视频文件**：点击任务卡片或顶部目录图标，直接在 Windows 资源管理器 / macOS Finder 中打开 `Downloads/VideoGrab` 并精准选中该 `.mp4` 文件。

---

## 1 分钟快速安装指南

### Windows 电脑
1. 打开 [**一键下载网页**](https://chenjiajun993-cmyk.github.io/videograb-downloader/) 点击 **「下载 Windows 版」**，把 `.zip` 解压到一个**固定文件夹**（如 `D:\VideoGrab`）；
2. 双击文件夹里的 **`双击安装本地引擎.bat`**（压缩包已内置 `ffmpeg.exe`，脚本会自动安装 `yt-dlp` 并注册 Chrome 本地加速桥接）；
3. 打开 Chrome，地址栏输入 `chrome://extensions/` → 打开右上角 **开发者模式** → 点 **加载已解压的扩展程序** → 选择刚才解压的 `extension` 文件夹；
4. 点击右上角 VideoGrab 图标 → 打开 **「开启视频嗅探」** 开关，刷新视频网页即可使用！

### macOS 电脑（Apple Silicon / Intel 通用）
1. 打开 [**一键下载网页**](https://chenjiajun993-cmyk.github.io/videograb-downloader/) 点击 **「下载 macOS 版」**，解压 `.zip`；
2. 右键打开 `native-host/install-mac.command`（如系统提示安全提醒，右键→打开即可），脚本会自动清除隔离属性、把引擎安装到不受沙盒限制的 `~/.videograb-idm`、安装 `yt-dlp`/`ffmpeg` 并完成实时握手自检；
3. 打开 Chrome `chrome://extensions/` → 打开 **开发者模式** → 点 **加载已解压的扩展程序** → 选择解压的 `extension` 文件夹；
4. 点击插件图标开启总开关，顶部状态变绿显示 **「引擎就绪」** 即可体验全速秒下！

---

## 目录结构

```text
extension/       # Chrome Manifest V3 扩展源码（嗅探器、悬浮下载条、深墨磨砂玻璃弹窗）
native-host/     # 跨平台 Python Native Messaging 本地加速引擎（Windows / macOS）
docs/            # GitHub Pages 独立好友分享下载官网
```
