# 文档导航

本目录包含 **Gemini Coding Bridge** 的使用指南、架构规范、演进设计计划与配套资产。

## 使用指南

| 文档 | 说明 |
| :--- | :--- |
| [Windows 安装指南](./INSTALL_WINDOWS.md) | Windows 11 桌面初始化（`gcb-setup.exe`）、Native Host 注册、CLI 诊断与卸载 |
| [GCB Dock 外部 Agent 协同指南](./DOCK_GUIDE.md) | 接入 Antigravity / Cursor / Codex / Claude Code、多账号 Chrome 与 Worktree 并发 |
| [Dock 任务书模板](./examples/brief-template.md) | `gcb_dispatch` 高信噪比任务书（`brief.md`）编写模板 |
| [Dock 防套娃 Skill](./skills/gcb-dock/SKILL.md) | 外部宿主 Agent 调用 `gcb-dock` 的行为约束（已内嵌至 `gcb-setup`） |

## 架构与规范

| 文档 | 说明 |
| :--- | :--- |
| [技术规范（SPEC）](./SPEC.md) | 初始产品定位、安全边界、协议契约与总体架构基线 |
| [架构决策（ADR）](./ADR.md) | 核心技术选型与 V1–V5 关键架构决策记录 |

## 演进设计计划（`plans/`）

| 阶段 | 文档 | 核心主题 |
| :--- | :--- | :--- |
| V2 | [V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md](./plans/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md) | 宽屏三栏工作台与双层自治 Agent Loop |
| V3 | [V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md](./plans/V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md) | 多标签页 Subagent 并行编排、异步后台作业与 Worktree 隔离 |
| V4 | [V4_MCP_INTEGRATION_PLAN.md](./plans/V4_MCP_INTEGRATION_PLAN.md) | Rust 原生本地 MCP Hub 与 Gemini 云端 Connectors 双通道协同 |
| V5 | [V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md](./plans/V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md) | 终端输出降噪（内置 + RTK）、AI Studio 热备与协议漂移自愈 |
| V6 | [V6_AGENT_EXECUTION_SPEED_AND_ERGONOMICS_PLAN.md](./plans/V6_AGENT_EXECUTION_SPEED_AND_ERGONOMICS_PLAN.md) | 常驻索引检索引擎、低摩擦编辑内联校验与上下文工程提速 |
| V7 | [V7_NATIVE_DOM_AND_PAYLOAD_TRANSPORT_PLAN.md](./plans/V7_NATIVE_DOM_AND_PAYLOAD_TRANSPORT_PLAN.md) | 浏览器 DOM 轻量化、大载荷附件传输与双模扩展 |
| V8 | [V8_EXTERNAL_AGENT_DOCK_AND_WORKSPACE_DISPATCH_PLAN.md](./plans/V8_EXTERNAL_AGENT_DOCK_AND_WORKSPACE_DISPATCH_PLAN.md) | 外部 Agent 反向调度（`gcb-dock`）与会话级工作区强隔离 |
| V9 | [V9_GEMINI_COMPOSER_AND_AT_FILE_SUGGEST_PLAN.md](./plans/V9_GEMINI_COMPOSER_AND_AT_FILE_SUGGEST_PLAN.md) | Gemini 输入框全能力打通与 `@` 本地文件智能建议 |
| V10 | [V10_CHATGPT_WEB_SUPPORT_PLAN.md](./plans/V10_CHATGPT_WEB_SUPPORT_PLAN.md) | ChatGPT Web 专用 TS 适配器、ProseMirror 写入与 Radix/Portal 选模设计 |
| V11 | [V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md](./plans/V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md) | 编译期三模式裁剪（`google` / `chatgpt` / `all`）与平台注册表/驱动分层架构 |
| 专项 | [GLOBAL_AGENT_LESSONS_PLAN.md](./plans/GLOBAL_AGENT_LESSONS_PLAN.md) | 跨项目全局经验库（`~/.gcb/lessons/`）与失败熔断机制 |
| 专项 | [WORKBENCH_LONG_SCREENSHOT_SHARE_PLAN.md](./plans/WORKBENCH_LONG_SCREENSHOT_SHARE_PLAN.md) | 工作台对话长屏截图分享（滚动增选 / 剪贴板）与 ImageSplice 跨应用联动 |

## 历史归档与资产

- `archive/`：早期 `v0.1.0` 阶段验收资料（[RELEASE_REPORT.md](./archive/RELEASE_REPORT.md)、[TEST_MATRIX.md](./archive/TEST_MATRIX.md)）
- `assets/`：README 与文档截图资产（如 `workbench-preview.png`）
