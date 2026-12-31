# 文档导航

本目录包含 **Gemini Coding Bridge** 的使用指南、架构决策记录、设计基线规范与阶段演进计划。

项目当前聚焦两大核心定位：
1. **Google 双通道本地编码工作台**：将 **Gemini Web** 与 **Google AI Studio** 接入完整本机开发环境（源码亦保留实验性 ChatGPT Web 供本地开发运行），提供三栏工作台、`@路径:行号` 毫秒级检索、终端语义降噪、集中 Diff 审阅、快照一键 `/undo` 与 `/compact` 跨通道接力（与单平台官方本地目录的差异对比见 [中文 README](../README.zh-CN.md#与单平台官方本地目录的定位差异)）。
2. **主力 IDE / CLI 的后台多模型算力网关（`gcb-dock`）** 通过标准本地 MCP 接口供 **Cursor / Claude Code / Codex / Antigravity** 并发派发独立开发、补写测试、联网调研与异构模型交叉审查任务。支持多账号 Chrome 实例，使用 Git Worktree 建立独立工作目录，合入前检查冲突。

## 使用指南

| 文档 | 说明 |
| :--- | :--- |
| [GCB Dock 外部 Agent 协同指南](./DOCK_GUIDE.md) | 接入 Cursor / Claude Code / Codex / Antigravity、多账号 Chrome、异构模型交叉审查与 Worktree 并发 |
| [Windows 安装指南](./INSTALL_WINDOWS.md) | Windows 11 桌面控制中心（双击 `gcb-host.exe`）一键下载扩展、自动绑定、Native Host 注册、后台防休眠配置与卸载 |
| [Dock 实战配方集（`recipes/`）](./recipes/README.md) | 异构模型交叉盲审、大上下文全仓架构审计与 Worktree 并行补单测的开箱即用 Prompt 配方 |
| [用 Gemini 和 Flow 做《静夜思》](./recipes/V13_JING_YE_SI.md) | 四镜样例、只试第 02 镜、额度核对、横竖屏字幕与本地朗诵 |
| [儿童古诗词动画创作风格与分镜配方指南](./recipes/CHILDREN_POEM_STORY_GUIDE.md) | 对标儿童启蒙动画的四段式剧本、16:9 温暖绘本 `style_lock`、双角色资产卡与 8 镜模板 |
| [20 秒核心演示分镜脚本](./DEMO_SCRIPT.md) | 面向 GitHub README 与社区发布的 `gcb-dock` 演示录制剧本 |
| [适配器排障与贡献指南](./ADAPTER_CONTRIBUTING.md) | 10 分钟定位与修复 Gemini / AI Studio（及本地开发 ChatGPT）上游 DOM 改版贡献手册 |
| [Dock 任务书模板](./examples/brief-template.md) | `gcb_dispatch` 高信噪比任务书（`brief.md`）编写模板 |
| [Dock 防套娃 Skill](./skills/gcb-dock/SKILL.md) | 外部宿主 Agent 调用 `gcb-dock` 的行为约束与工作区锁死规范（编译期已内嵌至 `gcb-host`） |

## 架构与规范

| 文档 | 说明 |
| :--- | :--- |
| [架构决策（ADR）](./ADR.md) | ADR-01 至 ADR-13 核心技术选型、多平台编译裁剪、`gcb-dock` 反向编排与安全/模块化加固记录 |
| [技术规范基线（SPEC）](./SPEC.md) | `v0.1` 初始产品定位、安全边界、GCB/1 协议契约与总体架构基线（后续多平台与 Dock 演进见 ADR） |

## 演进设计计划（`plans/`）

| 阶段 | 文档 | 核心主题 |
| :--- | :--- | :--- |
| V2 | [V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md](./plans/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md) | 宽屏三栏工作台与双层自治 Agent Loop |
| V3 | [V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md](./plans/V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md) | 多标签页 Subagent 并行编排、异步后台作业与 Worktree 隔离 |
| V4 | [V4_MCP_INTEGRATION_PLAN.md](./plans/V4_MCP_INTEGRATION_PLAN.md) | Rust 原生本地 MCP Hub 与 Gemini 云端 Connectors 双通道协同 |
| V5 | [V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md](./plans/V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md) | 终端输出降噪（内置 + RTK）、AI Studio 热备与协议漂移自愈 |
| V6 | [V6_AGENT_EXECUTION_SPEED_AND_ERGONOMICS_PLAN.md](./plans/V6_AGENT_EXECUTION_SPEED_AND_ERGONOMICS_PLAN.md) | 常驻索引检索引擎、低摩擦编辑内联校验与上下文工程提速 |
| V7 | [V7_NATIVE_DOM_AND_PAYLOAD_TRANSPORT_PLAN.md](./plans/V7_NATIVE_DOM_AND_PAYLOAD_TRANSPORT_PLAN.md) | 浏览器 DOM 轻量化、768 KiB 大载荷附件传输与本地离线 MCP 工具 |
| V8 | [V8_EXTERNAL_AGENT_DOCK_AND_WORKSPACE_DISPATCH_PLAN.md](./plans/V8_EXTERNAL_AGENT_DOCK_AND_WORKSPACE_DISPATCH_PLAN.md) | 外部 Agent 反向调度（`gcb-dock`）与会话级工作区强隔离 |
| V9 | [V9_GEMINI_COMPOSER_AND_AT_FILE_SUGGEST_PLAN.md](./plans/V9_GEMINI_COMPOSER_AND_AT_FILE_SUGGEST_PLAN.md) | 输入框全能力打通与 `@` 本地文件智能建议 |
| V10 | [V10_CHATGPT_WEB_SUPPORT_PLAN.md](./plans/V10_CHATGPT_WEB_SUPPORT_PLAN.md) | ChatGPT Web 专用 TS 适配器、ProseMirror 写入与 Radix/Portal 选模设计 |
| V11 | [V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md](./plans/V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md) | 编译期三模式裁剪（`google` / `chatgpt` / `all`）与平台注册表/驱动分层架构 |
| V12 | [V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md](./plans/V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md) | 冷启动零摩擦安装、双语定位与 `gcb-dock` 配方、风控护栏与 DOM 抗改版韧性 |
| V13 | [可靠性修复与古诗词视频工作流优化计划](./plans/V13_RELIABILITY_AND_RECOVERY_PLAN.md) | 快照与批量写入、任务恢复、Flow 额度、调试版本识别、回归测试及[《静夜思》四镜验收样例](./examples/v13-jing-ye-si.json) |
| 专项 | [GLOBAL_AGENT_LESSONS_PLAN.md](./plans/GLOBAL_AGENT_LESSONS_PLAN.md) | 跨项目全局经验库（`~/.gcb/lessons/`）与两振失败熔断机制 |
| 专项 | [WORKBENCH_LONG_SCREENSHOT_SHARE_PLAN.md](./plans/WORKBENCH_LONG_SCREENSHOT_SHARE_PLAN.md) | 工作台对话长屏截图采集（滚动增选 / 剪贴板）与 ImageSplice 跨应用联动 |
| 专项 | [GOOGLE_FLOW_ADAPTER_AND_MEDIA_PIPELINE_PLAN.md](./plans/GOOGLE_FLOW_ADAPTER_AND_MEDIA_PIPELINE_PLAN.md) | Google Flow 音视频制片适配器、Google Drive 资产总线与宋词启蒙后制流水线 |

## 历史归档与资产

- `archive/`：早期 `v0.1.0` 阶段验收资料（[RELEASE_REPORT.md](./archive/RELEASE_REPORT.md)、[TEST_MATRIX.md](./archive/TEST_MATRIX.md)）
- `assets/`：README 与文档截图资产（如 `workbench-preview.png`）
