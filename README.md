<div align="center">
  <img src="src-tauri/icons/Square1024x1024Logo.png" width="16%" alt="ViewStage 图标">
  <h1>ViewStage · 教室展台版</h1>
  <p>面向教室实物展台、课堂演示与屏幕批注的 Windows 桌面应用。</p>
  <p>基于 <a href="https://github.com/SECTL/ViewStage"><strong>ViewStage</strong></a>（Tauri v2 + 原生 JavaScript）扩展，重点完善<strong>会话版本数据库、按图追加导入、可撤销批注与黑板手势</strong>。</p>
</div>

<p align="center">
  <a href="https://github.com/wlnsjw/ViewStage_extend/releases/latest"><img src="https://img.shields.io/github/v/release/wlnsjw/ViewStage_extend?display_name=tag&label=最新发布" alt="最新发布"></a>
  <img src="https://img.shields.io/badge/平台-Windows%2010%2F11%20x64-0078D4.svg" alt="Windows 10/11 x64">
  <img src="https://img.shields.io/badge/Tauri-2-ffc131.svg" alt="Tauri v2">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/wlnsjw/ViewStage_extend" alt="许可证"></a>
</p>

## 下载与运行

**推荐下载**：[最新 Release](https://github.com/wlnsjw/ViewStage_extend/releases/latest) 中的 `ViewStage-classroom-win-x64.zip`（Windows 便携完整包）。

1. 将压缩包完整解压到一个可写目录，不要只拖出 `ViewStage.exe` 单独运行。
2. 确认同目录有 `WebView2Loader.dll`，然后运行 `ViewStage.exe`。首次启动可跟随欢迎引导完成设置。
3. 系统要求：Windows 10/11 x64；需要 Microsoft Edge WebView2 Runtime（Windows 11 通常已自带，缺失时可从[微软官网](https://developer.microsoft.com/microsoft-edge/webview2/)安装）。
4. 本发布包是便携版，不是安装程序，目前未做代码签名；Windows SmartScreen 可能提示未知发布者，请先核对 SHA-256 校验文件再决定是否运行。
5. 升级或迁移前先关闭程序并备份 `ViewStage-data`；**不要用新版本的程序目录覆盖或删除旧的数据目录**。

发布附件还包括原始 `ViewStage.exe`、源码改动包和 `SHA256SUMS.txt`。源码也可通过 GitHub 的 **Code → Download ZIP** 或按标签下载。

## 这个版本改了什么

本仓库不是只改界面的主题包，而是在上游 `v0.23.1` 上完成的教室场景增强分支。完整设计与验收记录见 [改动说明](改动说明.md)，面向使用者的步骤见 [使用说明](使用说明.md)。

### v0.23.2：多指批注与防误触锁

- 修复批注时第二根手指被当成鼠标快速移动、在两根手指之间拉出一条横线的问题。
- **多指批注锁默认开启**，不读取也不写入个性化设置，每次启动都恢复开启；按钮只在本次运行内切换。开启时，批注模式每根手指各自产生一笔，可以同时写多根画笔；橡皮模式每根手指各自产生一块橡皮，可同时擦多个位置；圈选擦除只跟随最早落下的那根手指，其他手指不改变圈选路径。
- 开启锁时，**移动模式仍然支持二指旋转和缩放**，滚轮、缩放按钮也不受影响；批注、橡皮、圈选时才启用多指独立输入。
- 关闭锁后，无论当前在批注、橡皮、圈选还是移动，第二根手指落下都优先识别为二指旋转/缩放；批注和橡皮的未完成试笔会取消，圈选预览也会取消，不会留下跨指连线。
- 主画布与小黑板使用同一套输入策略；多指笔画各自拥有独立笔宽、轨迹、实时预览和撤销命令。

### 会话版本数据库：每次运行独立、每张图片独立

- 每次启动创建本次运行的会话目录，图片在**本次运行**中按 `dbId` 独立存储；切换图片、编辑角度、批注和滤镜不会串到其他图片。
- 切到别的图或返回摄像头前，先把当前图保存为新的 `vNNNN` 版本；**旧版本不自动清理**，即使本次没有改动也会留下新版本。
- 每张图片只有当前版本常驻内存；保存版本包含原图、完整笔迹、渲染后的成品与元数据，恢复时从本次运行数据库读取。
- 批注不再截断到 50 步。完整 `strokes` 在保存、恢复、合成和导出间保持一致，清空批注也可撤销；切图、关闭、导出前都会落盘。
- 正常关闭和切换有保障；强制结束进程或断电无法保证最后一次尚未落盘的编辑，请使用主菜单的「关闭」。

### 加载数据库：逐张勾选，只追加所选图片

- 主菜单 **加载数据库** → 选一次历史运行 → 该次运行的图片以**独立复选框**列出，**默认全部不选**。
- 可只选其中一张或几张，也可全选、取消全选；底部实时显示「已选择 N 张，将保留现有 M 张」。
- 点「加载所选」只把勾选的图片追加为**本次运行的新副本**（新 `dbId`、本次 `v0001`），保留原图、完整批注、旋转角度和滤镜。现有相册的顺序、当前图片、当前画面和批注不变，历史运行只读。
- 只有当前相册为空时才自动显示第一张导入图。之后编辑、切图或保存只在本次运行下写入 `v0002…`，不会改写历史运行。

### 导出本次运行

- 主菜单 **导出本次运行** 会把本次相册逐张导出；每张图一个子目录，包含 `original.png`、`annotations.json` 与 `annotated.png`，不修改原图。
- 优先写入用户 `Pictures\ViewStage导出\<会话ID>\NNN_名称\`。如果当前程序进程无权写入 `Pictures`，会自动改存程序旁的 `ViewStage-exports\ViewStage导出\...`，并在界面提示实际路径；写失败会明确报错，不会假报导出成功。
- **本机验收说明**：打包所用的这台 Windows 上，最终程序进程仍被系统拦截对 `Pictures` 的直接写入，因此实测使用了上述兜底路径。要直写 `Pictures`，需要管理员在 Windows 安全中心允许该程序访问受控文件夹后重启复测；这属于外部访问控制，不是导出内容或目录结构失败。

### 教学互动与批注

- **任意角度旋转**：图片模式双指旋转写入各自的角度；角度滑块按下即跳；按旋转后的外接框适配，不截掉角，窗口缩放仍保持视图中心。
- **缩放与多指批注锁**：主工具栏与小黑板新增放大/缩小按钮（中心锚点 ×1.2）和多指批注锁。锁默认开启、仅本次运行有效；开启时批注/橡皮各指独立、圈选只认首指，移动模式仍可二指旋转缩放；关闭后任何模式都优先二指旋转缩放。滚轮和按钮缩放始终可用。
- **可撤销的擦除**：主画面与小黑板支持批注、橡皮、圈选擦除、清空等操作的撤销/重做。
- **小黑板手势修复**：圈选预览 SVG 常驻并延后到下一帧渲染，修复真实鼠标手势只采到零星点的问题。实机确认圈选能擦掉红色笔迹，撤销可恢复，重做可再次擦除。
- **恢复出厂设置**：移至「设置 → 应用」底部，带明确中文确认弹窗。清除范围是程序自己的会话数据库、配置、日志、缓存、主题与 WebView 数据，不影响 `Pictures` 或兜底的 `ViewStage-exports`，确认后自动重启；执行前请先导出需要保留的内容。

### 便携与界面调整

- 配置、日志、缓存、主题、WebView2 数据及会话库统一放在程序旁的 **`ViewStage-data`**，不再分散到用户 `AppData`；整个文件夹可随程序迁移（备份前请先关闭程序）。
- 主菜单精简为 **设置 / 加载数据库 / 导出本次运行 / 关闭**；切换摄像头入口移到设置窗口的「展台及摄像头」页；齿轮设置弹窗底部是整行「导出」按钮。
- 工具栏激活态使用蓝色短底条，删除按钮常显且更易辨认；笔色、粗细等临时笔迹偏好不再被持久保存，但本次使用仍然生效，也不会污染下次启动。
- 摄像头实时画面、旋转/镜像/滤镜、PDF 与 Word 文档转换、多语言、主题、手机互联、展台灯等上游能力继续保留，具体以 [使用说明](使用说明.md) 为准。

## 数据放在哪里

`ViewStage-data` 与程序放在同一目录，恢复出厂或手动删除它前请确认已备份：

```text
ViewStage-data/
└─ sessions/
   └─ YYYY-MM-DD_HH-MM-SS/          每次运行独立目录
      ├─ session.json
      ├─ manifest.json               当前各图的最新版本指针
      ├─ settings.snapshot.json
      ├─ run.log
      └─ images/<图片ID>/versions/vNNNN/
         ├─ original.png             未批注、未旋转的原图
         ├─ annotations.json         完整 strokes、角度、滤镜与视图信息
         ├─ annotated.png            应用旋转/滤镜/批注后的成品
         └─ meta.json
```

- 数据是软件可读的目录格式；如需人工备份，请关闭程序后整体复制 `ViewStage-data`，不要只拷贝某张缩略图。
- 恢复出厂会清空整个会话库且不可撤销；它不会删除程序文件、用户自己的图片、`Pictures` 或程序旁的 `ViewStage-exports`。
- 程序旁的 `ViewStage-exports`、`Pictures\ViewStage导出` 是用户导出成品，不属于会话数据库。

## 从源码构建

前端是原生 ES Module，直接由 WebView 加载，**不需要 Node.js、npm 或 bundler**。

```bash
# 需要 Rust 稳定版与 Tauri CLI：cargo install tauri-cli --locked
cargo tauri dev

# 生产构建
cargo tauri build
```

- 源码位于 [`src/`](src) 与 [`src-tauri/`](src-tauri)；本分支的 Windows 交付使用 Rust GNU 工具链实际编译、启动和验收。仓库也保留了上游的 GitHub Actions 工作流，但本发布附件是经完整实测的 Windows 构建，不是 CI 的未经核验产物。
- 改动设计和回归记录（含 v0.23.2 二进制的 SHA-256、1016 项模块/静态检查，以及主画布和小黑板的实际 WebView2 多指输入验收）见 [改动说明](改动说明.md) 第九节。
- 这是独立的社区扩展分支，不是 SECTL 官方发布。上游项目与许可证信息见 [SECTL/ViewStage](https://github.com/SECTL/ViewStage) 和 [LICENSE](LICENSE)。

## 已知边界

- 直接强杀或断电可能丢失最后未落盘的编辑；请在主菜单正常关闭。
- 若程序目录只读、磁盘已满或会话文件损坏，软件无法保证保存，会明确提示失败。
- `--debug-control` 调试接口只监听本机且必须显式开启，没有鉴权；普通启动不开启，测试结束请退出应用。课堂日常使用不要启用调试参数。
- 本分支未改动上游在线检查更新地址；请从本仓库的 [Releases](https://github.com/wlnsjw/ViewStage_extend/releases) 获取和核对本版本，不要误装上游或来源不明的二进制。

## 许可证与致谢

本项目遵循 [Apache-2.0](LICENSE) 许可证，保留上游版权与署名；再分发或基于本仓库代码构建的应用也须遵守许可证的开源与声明要求。

感谢 [SECTL/ViewStage](https://github.com/SECTL/ViewStage) 及其上游作者。主要技术：Tauri v2、Rust、原生 HTML/CSS/JavaScript、PDF.js、simplelog、image/imageproc、axum、hidapi 等；完整依赖与版权信息见仓库源码及 `Cargo.lock`。
