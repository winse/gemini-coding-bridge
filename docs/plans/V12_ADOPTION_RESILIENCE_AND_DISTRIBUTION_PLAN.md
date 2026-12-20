# V12 采纳增长、抗改版韧性与跨平台分发优化计划（Adoption, Resilience & Distribution Plan）

* **状态**：Phase A 与 Phase B 已全部完成并通过本地编译测试闭环（基于 `v0.2.7` / `79912c7` 基线推进）
* **日期**：2026-12-20
* **落库路径**：`docs/plans/V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md`
* **关联基线**：`ADR-01` ~ `ADR-13`、`DOCK_GUIDE.md`、`V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md`

---

## 01｜背景与核心诊断

截至 `v0.2.7`，`gemini-coding-bridge`（GCB）在底层工程能力上已形成显著优势：纯本机 Chrome MV3 + Rust Native Messaging 安全边界、编译期三模式裁剪（`google` / `chatgpt` / `all`）、`gcb-dock` 反向多模型算力调度、离线直跑 MCP 工具、跨进程文件锁 + `SnapshotStore` 原子回滚与 Git Worktree 并发隔离。

但在面向开源社区和外部开发者推广时，当前存在四个最突出的结构性瓶颈：

1. **冷启动安装摩擦偏高**：解压扩展 -> 开启开发者模式 -> 复制 32 位扩展 ID -> 绑定本地 Host -> 配置 IDE，链路过长；且 Windows 有图形向导而 macOS / Linux 缺乏一行安装体验。
2. **对外心智过重且纯中文局限流量**：根 `README.md` 概念密度高、偏架构说明，缺乏面向国际开发者的英文首屏与“3 秒看懂”的 `gcb-dock` 杀手级演示和开箱即用配方。
3. **账号风控顾虑尚未产品化兜底**：用户认可复用网页订阅的价值，但担忧外部 Agent 高频并发触发主账号风控或 Captcha 卡死。
4. **DOM 寄生架构的单点维护风险**：上游网页（Gemini / AI Studio / ChatGPT）频繁改版时，缺乏选择器降级告警、本地热覆写应急补丁与低门槛社区抢修流程。

**V12 核心策略**：暂停堆砌新平台或支线 UI 功能，聚焦 **P0（安装减摩擦）-> P1（双语门面与配方）-> P2（风控护栏与小号隔离）-> P3（DOM 抗改版与社区自救）**，将项目从“高完成度个人极客工具”推进为“低门槛、高信任、可社区共治的开源标杆项目”。

---

## 02｜优先级总览与验收指标

| 优先级 | 专项主题 | 核心解决的问题 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **P0** | **一分钟极简安装与零拷贝绑定** | 手动拷贝 32 位扩展 ID、macOS/Linux 缺少一键安装、配置排查分散 | 1) 落地 `scripts/install.sh` / `scripts/install.ps1` 自动下载校验并安装；<br>2) 三风味扩展固化 `manifest.key` 并预置 `allowed_origins` 消除手填 ID；<br>3) 增强 `gcb-host doctor --fix` 统一诊断修复；<br>4) 推进 `google` 最小权限版上架 Chrome Web Store |
| **P1** | **双语门面重构与 `gcb-dock` 场景配方** | 首屏概念过载、纯中文挡住国际社区、缺少可抄作业的实战用例 | 1) 英文优先根 `README.md` + 保留完整 `README.zh-CN.md` 互链；<br>2) `gcb-dock` 升格首屏 C 位 + 20 秒演示分镜脚本；<br>3) 新增 `docs/recipes/` 3 套高频开箱配方 |
| **P2** | **风控护栏与小号隔离一等公民化** | 担心主力号并发封控、人机验证（Captcha）导致外部派发超时失败 | 1) `gcb-dock` 默认安全并发与抖动节流护栏；<br>2) `gcb-setup init-profile` 一键初始化独立 Chrome 隔离配置目录；<br>3) 适配器 Captcha / 登录失效识别 -> `paused_needs_human` 暂停与人工接管续跑 |
| **P3** | **DOM 抗改版韧性与社区 10 分钟热修** | 上游改版无精确报错、等发版周期长、外部贡献者不知如何修选择器 | 1) 三级降级选择器链 + 工作台非侵入式健康告警；<br>2) `~/.gcb/selector-overrides.json` 本地热覆写下发；<br>3) 落地 `docs/ADAPTER_CONTRIBUTING.md` 与结构化选择器失效 Issue 模板 |

---

## 03｜分阶段实施方案

### P0｜冷启动零摩擦安装与跨平台分发

#### P0.1 跨平台一行安装脚本（Phase A 已落地）
* **交付物**：`scripts/install.sh`（macOS ARM64 / Linux x64）、`scripts/install.ps1`（Windows x64）
* **行为规范**：
  * 通过 GitHub Releases API 获取最新（或 `--version` 指定）Release 元数据，自动匹配平台产物（`gemini-coding-bridge-host-v<ver>-{linux-x64,macos-arm64}.tar.gz` / `windows-x64.zip`）。
  * 同步拉取 `SHA256SUMS.txt` 执行强制哈希校验，校验不通过立即中止。
  * Unix 安装 `gcb-host` 与 `gcb-setup` 至 `~/.local/bin`（或 `$GCB_INSTALL_DIR`）；Windows 解压至 `%LOCALAPPDATA%\GeminiCodingBridge` 并安全追加至用户 `PATH`。
  * 安装完成后支持直接透传 `--extension-id` 与 `--agent` 执行注册、诊断与 IDE 接入。

#### P0.2 固定三风味扩展 ID，消除“手抄 32 位 ID”（Phase B：Rust + Extension 代码改造）
* **涉及文件**：`extension/wxt.config.ts`、`extension/src/platform/build-config.ts`、`host/src/setup.rs`、`tests/e2e/setup.spec.ts`
* **改造方案**：
  * 为 `google`、`chatgpt`、`all` 三种编译风味分别生成固定 RSA 公钥并注入对应 `manifest.key`（仅非商店打包或与商店发布公钥对齐），使解压加载后的扩展 ID 跨机器保持恒定。
  * 在 `host/src/setup.rs` 生成 Native Messaging Manifest 时，默认将 3 个内置固定扩展 ID（及后续 Chrome Web Store 正式 ID）写入 `allowed_origins`；保留 `--extension-id` 用于覆盖/追加自定义 ID。
  * 保持与旧版 `tests/e2e/setup.spec.ts` 兼容并补充零输入自动绑定回归单测。

#### P0.3 统一诊断与 Homebrew / 商店分发（Phase B）
* 统一并增强现有 `gcb-host doctor` 与 `gcb-setup doctor-agent`，增加 `--fix` 自动修复失效注册表/Manifest 路径、检测本机已安装 IDE（Cursor / Claude Code / Codex / Antigravity）并支持交互式批量接入。
* 在 `.github/workflows/release.yml` 补充 Homebrew Formula 自动更新，并提交最小权限 `google` 风味包至 Chrome Web Store。

---

### P1｜双语门面重塑与 `gcb-dock` 实战配方（Phase A 已落地）

1. **英文优先根 `README.md` + `README.zh-CN.md` 完整中文镜像**：
   * 顶部提供清晰的 `English | 简体中文` 导航互链。
   * 首屏聚焦 `gcb-dock` 反向算力网关与跨平台三栏工作台差异化定位，两步极速安装前置，源码编译与三风味权限表收入折叠区。
2. **开箱即用实战配方（`docs/recipes/`）**：
   * `heterogeneous-code-review.md`：主力 IDE 改完代码后，派发异构模型（ChatGPT / AI Studio）做独立盲审（Second Opinion）。
   * `full-repo-architecture-audit.md`：借助 AI Studio 大上下文窗口进行只读全仓架构与安全边界审计。
   * `worktree-parallel-tests.md`：开启 `use_worktree: true`，在不打断主工作树开发的前提下后台并行补测并验证通过。
3. **20 秒核心场景演示分镜（`docs/DEMO_SCRIPT.md`）**：
   * 标准化录制剧本，覆盖“IDE 发起异构审查 -> 后台浏览器自动执行 -> 返回高置信度问题 -> 工作台 Diff / `/undo` 兜底”全链路。

---

### P2｜风控护栏与小号隔离一等公民化（Phase B：Rust + Extension 代码改造）

1. **`gcb-dock` 默认安全限流保护**：
   * 在 `host/src/policy.rs` 与 `host/src/dock/` 增加默认保护参数：`max_concurrent_per_platform = 1`（用户可显式调高）、同平台连续派发随机抖动冷却（`dispatch_cooldown_ms`）与每小时派发频次软告警，避免外部 Agent 死循环高频触发网页端风控。
2. **`gcb-setup init-profile` 独立小号浏览器引导**：
   * 在 `host/src/setup.rs` 提供一键命令/界面入口，初始化 `~/.gcb/chrome-profile` 独立隔离目录并生成启动快捷方式与 `install-agent --chrome-user-data-dir` 绑定配置，降低主力账号风险顾虑。
3. **Captcha / 限流优雅断点续跑**：
   * 各平台 Adapter（`extension/src/adapter/{gemini,aistudio,chatgpt}/`）增加登录过期、人机验证与限流横幅检测；命中后将 Dock 任务置为 `paused_needs_human`（而非无意义重试或干等超时），向 MCP 调用方返回结构化状态并触发工作台人工接管提示。

---

### P3｜DOM 抗改版韧性与社区 10 分钟热修

#### P3.1 社区抢修指南与结构化 Issue 模板（Phase A 已落地）
* `docs/ADAPTER_CONTRIBUTING.md`：说明 `extension/src/adapter/{gemini,aistudio,chatgpt}/selectors.ts` 的职责边界、如何在 10 分钟内定位失效锚点、运行 `npm run typecheck && npm test` 与验证三风味 Tree-Shaking。
* `.github/ISSUE_TEMPLATE/selector-broken.yml`：引导用户按平台、扩展风味、版本号、失效动作提交脱敏 DOM 结构，严禁粘贴私有对话正文。

#### P3.2 选择器降级链与 `~/.gcb/selector-overrides.json` 热覆写（Phase B：Rust + Extension 代码改造）
* 将各平台关键 DOM 锚点统一建模为 `Primary -> Fallback -> Semantic/ARIA` 降级链，并在页面初始化后运行轻量级健康探针；退化或失效时在工作台顶部提示精确的失败锚点名称，提供“复制脱敏 DOM 诊断摘要”按钮。
* `gcb-host` 启动与握手时读取本地 `~/.gcb/selector-overrides.json` 下发至扩展合并覆盖，允许用户在等待新版发布期间用 10 行 JSON 在 30 秒内完成临时自救。

---

## 04｜范围冻结清单（明确暂不做）

本阶段（V12）内严格遵守减法原则，暂不推进以下事项：
* 暂不新增第 4 个网页模型平台（Claude Web / DeepSeek / Grok 等），先把现有三平台做到“易安装、稳运行、快热修”。
* 暂不扩展工作台非编码支线功能，保持核心交互与包体克制。
* 暂不引入账号体系、云端配置同步或商业化付费墙，坚持 Local-First 开源路线。

---

## 05｜实施跟踪清单

- [x] **Plan**：提交 `V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md` 并更新 `docs/README.md` 索引
- [x] **Phase A（分发脚本、双语门面、实战配方与社区自救文档）**：
  - [x] `scripts/install.sh` 与 `scripts/install.ps1`（SHA-256 校验 + 自动落盘 + 引导注册）
  - [x] 英文优先 `README.md` + 完整中文 `README.zh-CN.md`
  - [x] `docs/recipes/` 3 套高频 `gcb-dock` 实战配方 + `docs/DEMO_SCRIPT.md`
  - [x] `docs/ADAPTER_CONTRIBUTING.md` + `.github/ISSUE_TEMPLATE/selector-broken.yml`
- [x] **Phase B（Rust Host & Extension 核心代码迭代 — 本地 `cargo test` + `npm test` + 三风味构建验证闭环）**：
  - [x] P0.2 三风味固定 `manifest.key`（`extension/src/platform/build-config.ts`、`extension/wxt.config.ts`）与 `host/src/setup.rs` 免手填 ID 自动注册 + `zip:store:google` Chrome Web Store 无 `key` 打包
  - [x] P0.3 `gcb-host doctor --fix` / `gcb-setup doctor-agent --fix` 自愈修复、本地 IDE 自动探测批量接入（`install-agent auto` / `--connect-agents`）与 `.github/workflows/release.yml` Homebrew Formula 生成及 Tap 自动更新
  - [x] P2.1–P2.3 `gcb-dock` 安全限流护栏（`max_concurrent_per_platform=1`、同平台抖动冷却、每小时频次软告警）、`gcb-setup init-profile` 独立小号目录引导与三平台 Captcha/登录过期/限流 `paused_needs_human` 断点续跑及工作台人工接管提示
  - [x] P3.2 三平台选择器三级降级链（`Primary -> Fallback -> Semantic/ARIA`）、页面初始化 DOM 健康探针、工作台顶部告警 + 复制脱敏 DOM 诊断摘要按钮与 `~/.gcb/selector-overrides.json` 启动/握手热覆写下发
