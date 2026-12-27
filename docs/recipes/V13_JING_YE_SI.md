# 用 Gemini 和 Flow 做《静夜思》四镜短片

先试第 02 镜“疑是地上霜”。这句最容易暴露画面的问题。月光要像霜，地面仍是室内青砖。如果生成了雪景，先调单镜提示词，其他三镜暂时保留。

## 1　用 Gemini 写分镜

把 [四镜样例](../examples/v13-jing-ye-si.json) 的内容和下面的要求交给 Gemini。样例可以直接用于离线预演。

> 以李白《静夜思》为原文，保留给定 JSON 的字段及结构。每句一镜，每镜 6 秒，竖屏 9:16。逐字给出带声调的拼音。场景固定在同一间唐代居室，青衫、发髻、木窗、月光方向一致，采用月白与松青的淡彩水墨。第 01 镜拍床前月光，第 02 镜拍室内青砖上似霜的光，第 03 镜抬头望月，第 04 镜低头收住情绪。每镜分别写静帧和运动提示，运动每镜只安排一个主要动作。画面下方留字幕空间，画内不要生成文字。只返回 JSON，先不要调用生成工具。

确认四句顺序和拼音。用新的项目目录做第一次试验。在 `flow_init_project` 中将样例 JSON 对象填入 `manifest`，设置 `overwriteManifest: false` 和 `autoAdvanceVideos: false`。样例项目目录默认是 `v13-test-moon`。如果改了项目名，后续请求也要跟着改。

## 2　先预演，再决定是否使用额度

将以下参数交给 `flow_batch_run`，这是生图预演。

```json
{
  "projectId": "v13-test-moon",
  "stage": "images",
  "shotIds": ["02"],
  "autoAdvanceVideos": false,
  "budget": { "imageRequests": 1, "candidatesPerShot": 1, "videoRequests": 0 },
  "force": false,
  "dryRun": true
}
```

核对只选中 02。确认 Flow 页面上的模型、输出数量和实际额度提示后，才把本次请求改成 `dryRun: false`。实跑会向平台提交。`budget` 是整份项目的累计请求上限。预演查看 `plannedShots` 和 `actualSubmissionCount`，旧客户端沿用的 `submittedShots` 在预演中也包括拟提交项。第一次实际生成必须提供上限，后续不传就沿用。按 `budgetUsage` 核对本地预留，未知送达仍占用一次。`chargedCredits` 为 `null` 时实际扣费未知。请求上限不能直接换算成平台扣费。

1. 在 `01_candidates/` 选择第 02 镜的候选图。保留原图，将选定帧复制到 `02_approved/`，按镜号命名，例如 `02.png`。扩展名应与图片格式一致。
2. 将预演参数的 `stage` 改为 `videos`，保持 `shotIds: ["02"]` 和 `dryRun: true`。确认使用了选定首帧后，再单独将 `videoRequests` 调至 1 并批准视频生成。检查 `03_clips/` 中的片段。
3. 确定风格后，在生图与视频两个阶段分别使用 `["01", "03", "04"]`，每次先预演。确认后分阶段把 `imageRequests`、`videoRequests` 各调至累计 4。视频前逐镜确认首帧。这样不用依赖文件同名来判断第 02 镜是否应跳过。
4. 出现回执不明或连接中断时，先用 `flow_get_status` 查询，对照平台任务和本地文件时间。未查清前不要用 `force` 重发。单镜返工前备份旧清单和素材。确认 `overwriteManifest: true` 才能覆盖旧清单。更改 03 的视频提示或已批准首帧后，查看 `staleShots`，只选 `shotIds: ["03"]`，确认要重做且额度足够，再设 `force: true` 并把视频累计请求上限调至 5。`force` 只对当前请求有效，仍受限额约束。老项目首次迁移前保留完整副本，核对既有素材的归属。

## 3　只在本地调整朗诵和字幕

准备自己的四段朗读，放到 `04_audio_sub/01_custom.wav` 至 `04_audio_sub/04_custom.wav`。若缺少录音，脚本可能尝试在线语音合成。要全程离线，先确保四份录音都存在且可解码。检查 Python、FFmpeg、ffprobe 和支持中文的字体。

用 `flow_assemble_video` 预演。它只读取项目和本地后制参数，不派发生图或视频任务。

```json
{
  "projectId": "v13-test-moon",
  "dryRun": true,
  "outputFilename": "静夜思-竖屏.mp4"
}
```

检查字幕原句、拼音、分镜时长和画幅。确定后用同一工具将 `dryRun` 改为 `false`。在 `05_final/` 检查结果。已有同名成片和字幕会备份到 `05_final/.history/`，合成报告的 `previousOutputDir` 指向本轮备份。可从该目录取回上版文件，备份占用空间，按需清理。只改朗诵或字幕时，无需重新运行 `flow_batch_run`。

## 4　验片

- 竖屏 1080 × 1920，横屏 1920 × 1080。四镜节奏以当次合成报告为准，较长的朗读可能延长片段。
- 逐镜核对人物、光源、动作与转场。用手机全屏检查汉字和拼音的间距、裁切及句尾是否被截断。
- 记录每个阶段的镜号、输出数量、实际平台额度变化和成片路径。本地色块、测试音与解码测试只能验证后制技术流程。
