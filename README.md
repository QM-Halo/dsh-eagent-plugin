# DSH EAgent 插件

面向 DeepSeek Harness（DSH） 的 EAgent 插件，提供网页模型桥接、EAgent 账号池、出口 IP 池和 OpenCode 终端四类模型入口。仓库同时包含 **Android（dshGo / Termux）**、**Linux（含 WSL）** 与 **Windows** 三个平台版本。

> 本仓库只包含插件源码与脱敏后的默认配置，不包含任何账号、API Key、WARP 账号、Cookie、代理凭据或本地运行数据。

## 功能概览

- **EAgent 网页桥接**：通过 CDP 控制本机 Chromium 内核浏览器，把 DeepSeek、ChatGPT、Claude、Gemini、Kimi、Grok、智谱清言、豆包、TBox 等网页对话接入 DSH；支持网页侧工具调用、流式/长回复等待、上下文轮换与多站点管理。
- **EAgent 账号池**：把多个 opencode API Key 组成账号池，按健康度排序轮换；内置 `<env>` 注入代理与网关自动重启/热载看护，减少上游假限额与单账号故障影响。
- **出口 IP 池**：支持 WARP / 静态代理出口，按批探测、测活、分配，并通过独立的 OpenAI 兼容端点提供 `opencode-pool` 模型入口。
- **OpenCode 终端**：接入本机 `opencode` CLI 的模型列表，命令和文件操作在 DSH 宿主执行。
- **Web 管理面板**：在 DSH 网页端管理站点、账号池（添加/修改/删除/复制邮箱与 Key）、出口池和桥接状态。
- **原生工具桥接**：网页模型可以调用 DSH 工具；支持工具名映射、多轮原生工具循环、长结果续读与历史压缩。

## 目录结构

```text
.
├── android/                 # dshGo / Termux 版本
├── linux/                   # Linux / WSL 版本
├── windows/                 # Windows 桌面版
├── LICENSE                  # MIT
└── README.md
```

每个平台目录都是一个可独立部署的 DSH 插件目录，包含 `index.js`、`client.js`、`config.json`、`cordis.patch.yml`、`lib/`、`scripts/`、`locale/`、`docs/` 等文件。平台差异主要体现在 `package.json` 的原生依赖绑定、默认端口、路径与进程管理分支。

## 获取完整运行包

- **Git 仓库**：包含三端完整插件源码、默认配置与测试，适合审查、二次开发。为了避免把大体积依赖和第三方 GPL 二进制混进 MIT 源码仓库，仓库本身不提交 `node_modules/` 与 `opencode2api` 可执行文件。
- **GitHub Releases**：发布完整运行包。Linux / Windows 包已带上安装好的 `node_modules`、对应的 `opencode2api` 可执行文件及其 GPLv3 许可文件；Android 包按 Termux / dshGo 的部署方式打包源码与默认配置。Release 包附带脱敏的 `bin/opencode2api-config.json`（`zen_keys` / `go_keys` 为空，不含账号或私人数据），下载后填入自己的 Key 即可使用；源码仓库不提交该运行时文件。
- 发布页：<https://github.com/QM-Halo/dsh-eagent-plugin/releases>

## 运行要求

- DeepSeek Harness（DSH）及对应的插件部署目录。
- Node.js 20+（Android 端在 Termux 中安装 Node.js）。
- 网页桥接需要 Chromium 内核浏览器（Chrome / Chromium / Edge）；Android 端建议使用 Termux 安装的 Chromium。
- 账号池网关依赖独立的 [opencode2api](https://github.com/jasonxu114514/opencode2api) 可执行文件（GPLv3，**不随本仓库分发**）。请从其 Release 下载对应平台二进制，放到插件目录的 `bin/` 下：
  - Linux：`bin/opencode2api`
  - Windows：`bin/opencode2api.exe`
  - Android：按 Termux 架构下载并放置为 `bin/opencode2api`（或使用你自行编译的版本）
- OpenCode 终端入口需要本机已安装并可在 `PATH` 中调用 `opencode`。

## 安装

先选择平台目录，复制到 DSH 的插件位置。下面以常见路径为例，可按实际 DSH home 调整。

### Linux / WSL

```bash
cp -a linux "$HOME/.dsh/plugins/dsh-eagent-plugin"
cd "$HOME/.dsh/plugins/dsh-eagent-plugin"
npm install --omit=dev

# 放入 opencode2api 二进制
mkdir -p bin
cp /path/to/opencode2api bin/opencode2api
chmod +x bin/opencode2api

# 生成本地网关配置（默认无账号 Key）
cp bin/opencode2api-config.example.json bin/opencode2api-config.json
# 编辑 bin/opencode2api-config.json：填写 zen_keys，或配置你自己的认证方式
```

### Windows

```powershell
Copy-Item -Recurse windows "$env:USERPROFILE\.dsh\profiles\desktop\plugins\dsh-eagent-plugin"
Set-Location "$env:USERPROFILE\.dsh\profiles\desktop\plugins\dsh-eagent-plugin"
npm install --omit=dev

# 放入 opencode2api.exe
New-Item -ItemType Directory -Force bin | Out-Null
Copy-Item C:\path\to\opencode2api.exe bin\opencode2api.exe

Copy-Item bin\opencode2api-config.example.json bin\opencode2api-config.json
# 编辑 bin\opencode2api-config.json
```

### Android（dshGo / Termux）

```bash
termux-setup-storage
pkg install nodejs-lts chromium

# 将 android/ 目录放到 dshGo 的插件目录
cd /path/to/plugins/dsh-eagent-plugin
npm install --omit=dev

# 把 opencode2api 二进制放到 bin/（按设备架构）
mkdir -p bin
# cp /path/to/opencode2api-termux bin/opencode2api && chmod +x bin/opencode2api

cp bin/opencode2api-config.example.json bin/opencode2api-config.json
# 编辑 config.json，把 browserPath 指向 Termux 的 chromium 可执行文件
# 例如：$PREFIX/bin/chromium-browser
```

### 配置网关与 DSH 模型入口

1. 编辑 `bin/opencode2api-config.json`：
   - 把 `server_keys` 里的默认本地 Key（`local-test-key-2026`）改成你自己的随机值；
   - 在 `zen_keys` 中填入你的 opencode API Key（或按上游文档使用 Go Key / OAuth）；
   - 修改 `webui.password`，并建议保持 `webui.listen` 只监听 `127.0.0.1`；
   - 示例配置中的 `zen_keys`、`go_keys` 为空，`anonymous` 为 `false`，不包含任何账号。
2. 在 DSH profile 的 `cordis.patch.yml` 中声明 `eagent-pool` 与 `opencode-pool` 两个 provider，并让它们的 `baseURL` 分别指向本文下方的账号池代理端口和出口池端口。插件在 `BRIDGE_VIA_PI_AI` / `POOL_VIA_PI_AI` 开启时不会重复注册这两个 provider，必须由 profile 声明。
3. 确保 `config.json` 中 `eagent-pool` 站点的 `baseUrl` 与 `apiKey` 跟网关配置一致；`opencode-bridge` 站点默认指向 `https://opencode.ai/inference/openai/v1`，`apiKey` 为 `public`。
4. 启动 DSH 后，插件会自动启动看护进程、账号池网关、`<env>` 注入代理和出口池 OpenAI 端点；首次使用建议查看插件日志确认端口与进程状态。

## 默认端口

| 用途 | Linux / WSL | Windows | Android |
| --- | --- | --- | --- |
| 账号池网关 API | `127.0.0.1:8080` | `127.0.0.1:18082` | `127.0.0.1:8080` |
| 网关管理 WebUI | `127.0.0.1:8081` | `127.0.0.1:18083` | `127.0.0.1:8081` |
| `<env>` 注入代理（`eagent-pool`） | `127.0.0.1:8082` | `127.0.0.1:18084` | `127.0.0.1:8082` |
| 出口池 OpenAI 端点（`opencode-pool`） | `127.0.0.1:8790` | `127.0.0.1:18790` | `127.0.0.1:8790` |
| 网页桥接 | `127.0.0.1:8789` | `127.0.0.1:8788` | `127.0.0.1:8788` |
| 浏览器 CDP | `9229` | `9228` | `9228` |

端口都可以通过 `config.json` 或环境变量覆盖；若本机端口被占用，请同时检查插件 `config.json` 与 `cordis.patch.yml` 中的地址。

## 配置说明

- `config.json` 中 `workdir`、`skillDir`、`userDataDir`、`browserPath`、`saveDir`、`adbTarget` 默认留空，由运行时按平台回退；请按自己的环境填写 `browserPath`（Android 必须填写 Chromium 内核路径）和需要的工作目录。
- `sites[]` 中的站点均为公开网页地址或本机端点，不包含账号登录态；浏览器登录信息保存在你本机的浏览器 profile 中。
- 账号池数据默认写入插件目录的 `.warp/opencode-pool.json`；WARP/出口池数据与状态也在 `.warp/` 下。这些文件已在 `.gitignore` 中排除，**不要提交到 Git**。
- 出口 IP 池默认没有可用出口（`proxies: []`）。要使用 `opencode-pool` 模型，先在管理面板添加/启动 WARP 或静态代理出口，再进行探测与分配。
- `bin/opencode2api-config.example.json` 只是模板，复制为 `bin/opencode2api-config.json` 后再编辑；不要把生成的 `bin/opencode2api-config.json` 提交到仓库。

## 测试

部分纯逻辑测试可以在不启动 DSH 的情况下运行：

```bash
cd linux
node --test lib/oc-pool.test.mjs
node --test lib/web-context.test.mjs
```

不同平台的测试覆盖可能略有差异；测试中出现的 API Key 均为明显无效的占位符。

## 常见问题

### 为什么只看到工具调用，看不到思考块？

EAgent 的思考内容会正常写入 DSH 会话；如果界面只剩工具调用，通常是 DSH 的“工作步骤展示”把思考折叠了。请在 **设置 → 通用设置 → 工作步骤展示** 选择 **完全展开**。Windows 桌面版和 Web 端都支持这个设置，重新打开会话后历史思考块也会显示。

### WSL 下网页桥接连不上 Windows 浏览器？

Linux / WSL 版的 `lib/wsl-cdpfwd.cjs` 会先连接 `127.0.0.1:9228`（Windows 侧 localhost 转发），失败后再回退到旧版 WSL 网关 `172.27.32.1:9228`。如果你的 Windows 浏览器 CDP 端口不是 `9228`，可用环境变量 `EAGENT_WSL_CDP_TARGET_HOST` / `EAGENT_WSL_CDP_TARGET_PORT` 覆盖首选目标。

## 许可与第三方组件

- 本仓库插件源码与文档采用 [MIT License](./LICENSE)。
- 账号池网关依赖的 [opencode2api](https://github.com/jasonxu114514/opencode2api) 是独立的 GPLv3 项目，本仓库不包含其二进制或源代码；如需分发/修改它，请遵守其原始许可证。
- 各网页模型站点、OpenCode、DeepSeek Harness 等第三方服务与项目归各自权利人所有。本插件仅做本地桥接与协议适配，使用前请遵守对应服务的条款。
