# Contributing to gemini-coding-bridge

Thank you for considering contributing to **gemini-coding-bridge**! Bug reports, feature ideas, selector fixes, and pull requests are all welcome.

感谢你关注并参与 **gemini-coding-bridge**！欢迎提交问题反馈、功能建议、选择器修复以及 Pull Request。

## Bug Reports / 问题反馈

- Use the [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) template for general bugs.
- If a Gemini Web or AI Studio DOM selector stops working, use the existing `selector-broken.yml` template.
- Please include clear reproduction steps, browser/OS versions, and relevant logs or screenshots.

- 一般问题请使用 [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) 模板。
- 若 Gemini 网页版或 AI Studio 页面选择器失效，请使用现有的 `selector-broken.yml` 模板。
- 请尽量提供复现步骤、浏览器/操作系统版本以及相关日志或截图。

## Feature Proposals / 功能建议

- Open a [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) issue describing the problem you want to solve and your proposed approach.
- For larger architectural changes, please discuss in an issue before submitting a PR.

- 请通过 [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) 模板说明你想解决的问题及建议方案。
- 涉及较大架构改动时，建议先在 Issue 中沟通后再提交 PR。

## Pull Request Workflow / PR 流程

1. Fork the repository and create a new branch from `main`.
2. Make focused, minimal changes following the existing project conventions.
3. Run the relevant checks/tests locally before opening a PR.
4. Submit a Pull Request with a clear description of the changes and how you verified them.

1. Fork 本仓库并基于 `main` 创建新分支。
2. 遵循现有代码风格，保持改动聚焦且精简。
3. 提交 PR 前在本地运行相关检查与测试。
4. 创建 Pull Request，清晰说明改动内容与验证方式。

## Checks Before Submitting / 提交前检查

This project uses **TypeScript** (Chrome MV3 extension & shared code) and **Rust** (local host).

本项目使用 **TypeScript**（Chrome MV3 扩展与共享代码）和 **Rust**（本地 Host）。

- **Rust (`host/`)**: run `cargo test` (and `cargo fmt --check` / `cargo clippy` if applicable).
- **TypeScript (`extension/`, `shared/`, `tests/`)**: run the configured test/build/typecheck scripts (e.g. `npm test` / `tsc --noEmit`).
- Keep changes limited to the task at hand and verify in Chrome when modifying extension UI or selectors.
