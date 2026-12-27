安卓适配说明：基于原版 v1.1.2 静态改装，所有改动带 android 平台守卫，Windows 与 Linux 行为不变。resolveBrowser 安卓下优先读 config 的 browserPath 与 chromePath，再探测 PREFIX/bin 下的 chromium-browser、chromium、google-chrome-stable、google-chrome，全部缺失时明确报错。
调试 profile 落 TMPDIR 或主目录下的 deepseek_debug_profile；UA 按 process.platform 动态生成，去掉 Windows NT 硬编码；opencode 未初始化时安卓端直接返回 Termux 指引；config 清空 browserPath、userDataDir 与 opencode workspace，saveDir 改为 /storage/emulated/0/Download，skillDir 改为 Termux 主目录，版本 1.1.2-android.1。
Termux 部署：先 termux-setup-storage 授权存储，再 pkg install nodejs-lts chromium，解压 tar 包至主目录，有依赖则 npm install，编辑 config.json 填 browserPath 为 chromium 实际路径，Firefox 不兼容 CDP 请用 chromium 内核。限制：静态适配，真机登录与收发需实测。


## android.3 增补守卫（AG5 / AG6 / AG7）
- AG5  lib/eagent-exec.js runPowerShell 开头：安卓上整段改走 bash -c 执行同一脚本文本，输出/超时/退出码格式与原实现对齐。ps 工具与 PowerShell 围栏在安卓上因此全部可用（实际由 bash 执行），分发器无需另改。
- AG6  lib/eagent-exec.js CODE_FENCE_TOOL 定义之后：安卓上把 cmd/bat/powershell/ps1 围栏重映射为 sh，与 AG5 形成双保险。
- AG7  lib/http-bridge.js CDP 启动参数：安卓上 --remote-debugging-address 回落 127.0.0.1（仅本机可连，公共 Wi-Fi 下同网段设备无法触碰调试浏览器）；Windows/WSL 仍为 0.0.0.0，跨世界行为不变。
- opencode bin：默认裸名 opencode，经 PATH 解析（Termux $PREFIX/bin），无需改动；未初始化仍由 AG4 拦截并给出 Termux 指引。
- 版本：1.1.2-android.3


## android.4 增补守卫（AG9 / AG12）
- AG9  lib/http-bridge.js 任务主循环前：安卓上强制清空 hostChannel（port/tools/agentId/at），整段跳过宿主端口扫描与会话绑定，避免反复连接本地假端口刷失败日志；本地工具回退路径不受影响（AG5 已接管 PowerShell 执行）。
- AG12 client.js 两处 UI 文案改为平台无关：「隐藏 PowerShell 命令行窗口」→「隐藏命令行执行窗口」；示例任务「例如：用 PowerShell 统计桌面文件数量，并告诉我结果」→「例如：统计桌面文件数量，并告诉我结果」。Windows 显示仍成立（PowerShell 也是命令行），安卓上不再误导。
- 版本：1.1.2-android.4
SYNC_android5_20261204_index动态端口_CDP转发自启_工具目录逐条投影_session全局回退_围栏抢救_cordis相对路径MCP_http-bridge保留AG1至AG10不采用BROWSER_OWNER_GUARD_版本1.1.2-android.5
- 版本：1.1.2-android.5
SYNC_android6_20261204_index动态cdpPort读config_json默认9228_补齐lib-wsl-cdpfwd.cjs_android5漏带(非Windows守护spawn必需)_env注入EAGENT_WSL_CDP_LISTEN_PORT_版本1.1.2-android.6
