# Google Flow 适配器与自动化音视频制片流水线扩展计划（Google Flow Adapter & Media Pipeline Plan）

* **状态**：Phase 1–5 已全部编码落地并通过全量单测与构建校验（基于 `v0.3.10` / `88f70f0` 基线实施完成）
* **日期**：2026-12-24
* **目标分支**：`feat/flow-media-adapter`
* **落库路径**：`docs/plans/GOOGLE_FLOW_ADAPTER_AND_MEDIA_PIPELINE_PLAN.md`
* **关联基线**：`ADR-02`（最小权限边界）、`ADR-05`（`768 KiB` 有界帧）、`ADR-12`（编译期多风味裁剪与官方 `google` CWS 收敛）、`ADR-13`（`gcb-dock` Loopback `/mcp` 与离线分流）、[`V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md`](./V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md)
* **社区对标参考**：
  * `WeZZard/antigravity-flow`：前置鉴权与验证码硬熔断规则、分阶段制片协议、自动关闭 Flow Agent 模式、零积分只读 UI 漂移巡检（`flow-sync`）
  * `GTAI-1/flow-mcp` / `MuntasirMalek/google_flow_on_antigravity`：真浏览器持久化登录态、超过 4 个任务自动拆批与节流、受控下载文件名白名单隔离、`jobs` 账本崩溃续传、`/flow-restart` 标签页自愈与本地 FFmpeg 后制合成

---

## 01｜背景、目标与架构定位

### 1.1 核心痛点与机会点

当前使用 Google Flow（内置 Nano Banana 生图 + Veo 3.1 生视频）批量制作系列化视频读物（如**儿童宋词启蒙动态绘本**、技术文章演示短片、开源项目宣传片）时，普遍存在三个工程断点：

1. **官方 API 与裸爬脚本两难**：直接调用云端 Veo API 批量抽卡成本高昂；使用 Playwright / Puppeteer 独立拉起浏览器又极易遭遇 Google 登录拦截、风控验证码与前端混淆类名频繁改版。
2. **网页端缺乏批量与状态恢复能力**：Flow 原生界面每次仅支持单条提交，长视频渲染耗时 1–3 分钟，缺乏跨镜头角色一致性编排、断点续传与规范化命名落盘。
3. **直出中文语音与文字易翻车**：让视频模型直接生成古诗词朗诵或画面汉字，极易出现平仄跑偏、多音字误读（如“陂塘”“翁媪”“亡赖”）与汉字乱码。最佳实践是**“Flow 仅负责动态绘本画面 + 自然环境音，本地后制统一叠加标准朗诵/亲子原声 + 双层带声调拼音字幕”**。

`gemini-coding-bridge`（GCB）天然具备**日常真浏览器登录态 + Chrome MV3 扩展精细 DOM 操控 + 常驻 Rust `gcb-host` 状态机与本地进程编排能力**。再结合 **Google Drive** 作为共享资产总线（Asset Bus），即可零额外 API 成本打通从“一句话诗词选题”到“高清带拼音字幕 MP4 成片”的个人自动化制片流水线。

### 1.2 三种技术路线横向对比

| 维度 | Antigravity 原生插件 (`antigravity-flow`) | CDP + MCP (`flow-mcp` 系列) | **GCB Flow 适配器 + Google Drive 路线（本方案）** |
| :--- | :--- | :--- | :--- |
| **底层操控机制** | 浏览器视觉子代理逐步看图点击 | 外部独立 Chrome（`--remote-debugging-port`）+ CDP | Chrome MV3 扩展 Content Script + 常驻 Rust `gcb-host` |
| **大批量效率与 Token 成本** | 慢，每步点击均消耗视觉子代理额度 | 快，确定性代码驱动，零推理 Token 损耗 | **快且零推理 Token 损耗**，状态机与节流由 Rust 原生托管 |
| **抗上游 UI 改版能力** | 强（视觉推理 + `flow-sync` 巡检） | 弱（强依赖硬编码 DOM 选择器） | **中高**（复用三级选择器降级链 + 自学习选择器持久化 + `~/.gcb/selector-overrides.json` 热覆写 + `MAIN` 世界只读网络旁路观测） |
| **大文件传输与审片协同** | 依赖本地 `browser_sandbox/` 目录 | 本地目录轮询搬运 | **Google Drive 资产总线**（手机/平板随时刷图审片，Gemini Web 可直接读云盘图质检） |
| **环境侵入与可调用范围** | 绑定单一客户端内置浏览器 | 需常驻额外调试端口浏览器实例 | 寄生现有浏览器（或 `gcb-setup init-profile` 隔离实例），同时对 Gemini 工作台与 `gcb-dock` 外部 IDE 开放 |

### 1.3 严守 `v0.3.10` 架构与商店合规红线

结合 `v0.3.1+` 已落地的“官方 `google`（含 CWS）发布包最小权限收敛”策略，本扩展严格执行以下 4 条边界约束：

1. **零侵入官方 `google`（CWS）发行包**：
   * 在 `extension/src/platform/build-config.ts` 与 `extension/wxt.config.ts` 新增编译期开关 `__GCB_ENABLE_FLOW__`（在官方 `google` / CWS 发行包中恒为 `false`；新增源码本地开发风味 `google-flow`，并在 `all` 开发风味中可选启用）。
   * 未开启 `__GCB_ENABLE_FLOW__` 时，Flow 内容脚本、Flow 站点域名权限与 `downloads` 权限在编译期 100% Tree-Shaking 移除，确保官方 Release 与 CWS 商店包**零权限扩张、零包体膨胀**。
2. **严守 `768 KiB` Native Messaging 有界帧限制（ADR-05）**：
   * `gcb-host` 与扩展之间的 Native Messaging 管道**仅传输数 KB 的 JSON 控制指令与状态回执**，严禁通过 Base64 塞入 PNG 首帧图或 MP4 视频流。
   * 上行参考图走 `gcb-host` 按需绑定的本机回环（Loopback）随机高端口一次性随机 Token 文件流；下行出片媒体走 `chrome.downloads` 受控白名单路由 + 目录联接直落 Google Drive 同步盘。
3. **最大化复用 GCB 既有基础设施**：
   * 复用 `extension/src/adapter/common/selector-health.ts`（三级降级链 + `v0.3.1` 新增的自学习选择器 `learned selectors` 持久化）与 `host/src/selector_overrides.rs`（`~/.gcb/selector-overrides.json` 热覆写）；
   * 复用 `extension/src/adapter/common/image-uploader.ts` 的 `DataTransfer` 构造与上传忙碌等待屏障，以及 `composer-send-lock` 与 `focus-guard.ts` 输入焦点保护；
   * 复用 V12 已落地的 `paused_needs_human` 风控/验证码暂停恢复契约、`gcb-setup init-profile` 独立浏览器配置目录隔离与 `~/.gcb/lessons/` 全局经验库。
4. **零 `innerHTML` 与只读网络钩子安全边界**：
   * 所有扩展侧状态提示 UI 严格使用 `createElement` / `createElementNS` 构建；
   * `MAIN` 世界网络监听器仅对同域响应状态与任务完成事件做**只读旁路嗅探**，绝不篡改任何请求头、Cookie 或请求载荷。

---

## 02｜总体闭环架构与目录设计

### 2.1 全链路数据流与控制流

```mermaid
flowchart TB
  Director["1. 导演层（Gemini Web / 外部 Agent via gcb-dock）\n拆解宋词意象 -> 产出标准化 manifest.json"]
  Host["2. 调度与持久化层（Rust gcb-host）\n维护 jobs.json 状态机 · 超过4镜自动拆批 · 6~14s 随机抖动 · 本机回环一次性图片流"]
  Drive["3. Google Drive 共享资产总线（FlowStudio/）\n01_candidates -> 02_approved（人工/Gemini 云端审片） -> 03_clips -> 05_final"]
  Ext["4. 浏览器执行层（FlowAdapter + DownloadRouter）\n切换模式 / 关 Agent · 填词与 DataTransfer 传图 · MAIN 世界只读监听 · 白名单落盘"]
  FlowWeb["Google Flow 网页端\nNano Banana 生首帧图 + Veo 3.1 生动态画面与自然环境音"]
  PostProd["5. 本地后制层（assemble_poem.py + FFmpeg）\n亲子原声/童声 TTS + 环境音闪避(-16dB) + 双层带声调拼音 .ass 字幕压制"]

  Director -->|写入剧本清单| Drive
  Drive <-->|文件监听 / 账本同步| Host
  Host <-->|Native Messaging 控制帧 <= 768 KiB| Ext
  Ext <-->|DOM 操作 + 只读 RPC 观测| FlowWeb
  Host -->|本机回环一次性 Token 流供传首帧图| Ext
  FlowWeb -->|chrome.downloads + mklink 零拷贝| Drive
  Host -->|片段收齐后拉起后制| PostProd
  PostProd -->|输出高清成片 MP4| Drive
```

**推荐“两段批处理 + 1 次两分钟审片”工作流（兼顾自动化率与积分良率）**：
1. **阶段 1（全自动出首帧）**：Gemini 生成一首宋词（5–6 镜）的 `manifest.json` -> `gcb-host` 驱动 Flow Nano Banana 批量生成每镜 2 张候选首帧图，自动落入 Drive `01_candidates/`。
2. **轻量审片卡点（人工手机刷图或 Gemini 云端看图）**：在手机/平板 Google Drive 中把满意的首帧图移入 `02_approved/01.png`（或让 Gemini 读取 Drive 文件夹筛除多手/乱码废片），避免废图盲跑 Veo 白烧积分。
3. **阶段 2 & 3（全自动生视频 + 混音压字幕）**：`gcb-host` 检测到 `02_approved/` 就绪，自动批量走 Flow **Frames / Ingredients** 模式生成 Veo 3.1 视频落入 `03_clips/` -> 自动触发配音、双层拼音字幕与 FFmpeg 混音，成片写入 `05_final/` 并同步上云。

### 2.2 仓库增量模块划分

```text
gemini-coding-bridge/
├── docs/plans/
│   └── GOOGLE_FLOW_ADAPTER_AND_MEDIA_PIPELINE_PLAN.md
├── extension/
│   ├── entrypoints/
│   │   ├── flow.content.ts                     # Isolated World（仅 __GCB_ENABLE_FLOW__ 启用）：DOM 执行器
│   │   └── flow-net-hook.content.ts            # MAIN World（仅 __GCB_ENABLE_FLOW__ 启用）：只读 RPC 状态嗅探
│   ├── src/
│   │   ├── platform/
│   │   │   └── build-config.ts                 # 扩展 google-flow 本地风味与 __GCB_ENABLE_FLOW__ 编译开关
│   │   ├── adapter/flow/
│   │   │   ├── types.ts                        # Flow 任务指令、巡检报告与网络事件类型
│   │   │   ├── selectors.ts                    # Primary -> Fallback -> ARIA 选择器链（对接 selector-overrides 与自学习持久化）
│   │   │   ├── inspector.ts                    # flow_inspect：登录态、Agent 开关、剩余积分与锚点健康探测
│   │   │   └── controller.ts                   # 模式切换、Prompt 写入、DataTransfer 首帧挂载与 dryRun 支持
│   │   ├── background/
│   │   │   └── flow-download-router.ts         # 受控 Tab + MIME + 活跃槽位三重校验下载重命名路由
│   │   └── workbench/
│   │       └── flow-batch-pill.ts              # 工作台顶栏非侵入式 Flow 批次进度胶囊与暂停/恢复入口
│   └── tests/
│       └── flow_adapter.test.ts                # 协议校验、下载白名单隔离、选择器降级与官方 google 包零泄漏单测
├── host/
│   └── src/
│       ├── flow/
│       │   ├── mod.rs
│       │   ├── manifest.rs                     # manifest.json Schema 校验与 jobs.json 原子持久化
│       │   ├── orchestrator.rs                 # 断点状态机、自动拆批、6~14s 随机抖动与 paused_needs_human 熔断
│       │   ├── asset_server.rs                 # 本机回环随机高端口一次性 Token 文件流（60s TTL，读后即焚）
│       │   ├── drive_watcher.rs                # 监听 02_approved/ 与 03_clips/ 变更驱动阶段流转
│       │   └── post_prod.rs                    # 调用本地后制脚本并采集输出摘要
│       └── mcp_server/                         # 按需注册 flow_* 系列工具至本地 MCP / Host RPC
└── scripts/
    └── flow-postprod/
        └── assemble_poem.py                    # 宋词启蒙后制管线（原声/TTS + 拼音 .ass + FFmpeg 闪避混音）
```

### 2.3 Google Drive “目录即状态机”工程约定

通过 Windows 目录联接（`mklink /J "%USERPROFILE%\Downloads\FlowStudio" "G:\我的云端硬盘\FlowStudio"`，可集成进 `gcb-setup` 一键初始化与健康检查），让 Chrome 下载器与 Google Drive 桌面同步盘零拷贝打通：

```text
{GoogleDrive}/FlowStudio/
├── _assets/
│   └── char_song_boy.png                       # 全系列共用的宋代小童固定角色定妆图
└── 01_清平乐_村居/
    ├── manifest.json                           # Gemini 导演层生成的结构化分镜、提示词与校对拼音清单
    ├── jobs.json                               # gcb-host 自动维护的分镜状态账本与失败重试计数
    ├── 01_candidates/                          # 阶段 1 产出：01_v1.png, 01_v2.png ...
    ├── 02_approved/                            # 审片通过首帧：01.png, 02.png ...（放入即触发阶段 2）
    ├── 03_clips/                               # 阶段 2 产出：Veo 视频片段 01.mp4, 02.mp4 ...
    ├── 04_audio_sub/                           # 阶段 3 中间件：{shot_id}_custom.wav（可选亲子原声）、TTS 音频与 .ass
    └── 05_final/                               # 最终成品：清平乐·村居_启蒙版.mp4
```

---

## 03｜核心数据协议与工具契约

### 3.1 制片清单 `manifest.json` 规范（以《清平乐·村居》为例）

将固定画风锁（`style_lock`）、防乱码静音负向约束（`negative_constraints`）、跨镜角色描述与**预先校对好多音字**的 `pinyin_tokens` 收敛为单一声明文件：

```json
{
  "schema_version": "1.0",
  "project_id": "01_qingpingle_cunju",
  "title": "清平乐·村居",
  "author": "辛弃疾",
  "defaults": {
    "aspect_ratio": "16:9",
    "image_model": "nano-banana-2",
    "video_model": "veo-3.1-fast",
    "candidates_per_shot": 2
  },
  "style_lock": "Warm Chinese watercolor and gouache children's picture book illustration, soft rice-paper texture, gentle pastel palette, Studio Ghibli inspired cozy charm, clean hand-painted lines.",
  "negative_constraints": "no speech, no dialogue, no singing, One continuous smooth shot, slow gentle motion, no text, no subtitles, no Chinese characters, no watermark.",
  "characters": [
    {
      "id": "song_toddler",
      "ref_path": "../_assets/char_song_boy.png",
      "prompt_desc": "a chubby 4-year-old Song-dynasty toddler boy in a soft green linen tunic"
    }
  ],
  "shots": [
    {
      "shot_id": "01",
      "line_cn": "茅檐低小，溪上青青草。",
      "pinyin_tokens": [
        { "char": "茅", "py": "máo" }, { "char": "檐", "py": "yán" },
        { "char": "低", "py": "dī" },  { "char": "小", "py": "xiǎo" },
        { "char": "，", "py": "" },
        { "char": "溪", "py": "xī" },  { "char": "上", "py": "shàng" },
        { "char": "青", "py": "qīng" },{ "char": "青", "py": "qīng" },
        { "char": "草", "py": "cǎo" }, { "char": "。", "py": "" }
      ],
      "target_duration_sec": 6,
      "character_refs": [],
      "image_prompt": "A cozy low thatched-roof cottage beside a crystal-clear winding stream covered with lush green grass and tiny wildflowers.",
      "video_prompt": "Wide establishing shot, slow gentle horizontal pan across the stream, warm late-afternoon sunlight, gentle breeze swaying the grass.",
      "audio_prompt": "Audio: gentle babbling brook, soft breeze through grass, faint birdsong."
    },
    {
      "shot_id": "05",
      "line_cn": "最喜小儿亡赖，溪头卧剥莲蓬。",
      "pinyin_tokens": [
        { "char": "最", "py": "zuì" }, { "char": "喜", "py": "xǐ" },
        { "char": "小", "py": "xiǎo" },{ "char": "儿", "py": "ér" },
        { "char": "亡", "py": "wú" },  { "char": "赖", "py": "lài" },
        { "char": "，", "py": "" },
        { "char": "溪", "py": "xī" },  { "char": "头", "py": "tóu" },
        { "char": "卧", "py": "wò" },  { "char": "剥", "py": "bāo" },
        { "char": "莲", "py": "lián" },{ "char": "蓬", "py": "péng" },
        { "char": "。", "py": "" }
      ],
      "target_duration_sec": 6,
      "character_refs": ["song_toddler"],
      "image_prompt": "A chubby 4-year-old Song-dynasty toddler boy in a soft green linen tunic lying on his stomach on the green grass beside the stream, holding a fresh green lotus pod.",
      "video_prompt": "Medium close-up, slow gentle push-in, playfully kicking his tiny feet in the air while happily peeling a green lotus pod, warm golden sunlight filtering through willow leaves.",
      "audio_prompt": "Audio: soft flowing water, faint cicadas, light cheerful guzheng pluck."
    }
  ]
}
```

### 3.2 `gcb-host` 与扩展控制帧协议

```ts
// Host -> Extension
export type FlowHostCommand =
  | {
      type: 'flow.inspect';
      requestId: string;
      ensureTabOpen: boolean;
      autoDisableAgentMode: boolean;
    }
  | {
      type: 'flow.exec_shot';
      requestId: string;
      projectId: string;
      shotId: string;
      stage: 'image' | 'video';
      mode: 'text_to_image' | 'frames_to_video' | 'ingredients_to_video';
      composedPrompt: string;
      model: string;
      aspectRatio: '16:9' | '9:16';
      outputCount: 1 | 2;
      dryRun?: boolean;
      /** 优先复用当前 Flow 项目内已存在的卡片 ID；若无则拉取 loopbackAssetTickets 上传 */
      inProjectAssetIds?: string[];
      loopbackAssetTickets?: Array<{
        port: number;
        path: string;
        filename: string;
        role: 'start_frame' | 'end_frame' | 'ingredient';
      }>;
      /** 相对于 Downloads/FlowStudio/ 的目标落盘路径列表 */
      targetRelPaths: string[];
    }
  | { type: 'flow.pause_queue'; reason?: string }
  | { type: 'flow.restart_tab'; requestId: string };

// Extension -> Host
export type FlowExtensionEvent =
  | {
      type: 'flow.inspect_result';
      requestId: string;
      authenticated: boolean;
      activeRoute: string;
      agentModeDisabled: boolean;
      creditsRemaining?: number;
      availableModels: string[];
      degradedAnchors: string[];
      brokenAnchors: string[];
    }
  | {
      type: 'flow.shot_submitted';
      requestId: string;
      shotId: string;
      rpcBatchId?: string;
    }
  | {
      type: 'flow.asset_saved';
      requestId: string;
      shotId: string;
      variantIndex: number;
      savedRelPath: string;
      inProjectAssetId?: string;
    }
  | {
      type: 'flow.paused_needs_human';
      requestId?: string;
      reason: 'AUTH_REQUIRED' | 'CAPTCHA_DETECTED' | 'QUOTA_EXHAUSTED' | 'RATE_LIMITED_429' | 'SELECTOR_BROKEN';
      detail: string;
    };
```

### 3.3 暴露给 Gemini 与 `gcb-dock` 的 5 个原子工具

| 工具名称 | 执行位置与唤醒策略 | 核心职责与入参 | 积分与安全特征 |
| :--- | :--- | :--- | :--- |
| `flow_inspect` | 按需唤醒/复用 Flow 标签页 | 探测登录态、自动关闭 Flow Agent 对话模式、读取实时积分与可用模型、运行选择器三级健康检查 | **零积分只读探测**（每次跑批前自动前置执行） |
| `flow_init_project` | Rust 离线直跑（不弹窗） | 在授权的 `FlowStudio/` 下初始化 5 层标准子目录，校验并落盘 `manifest.json` 与初始 `jobs.json` | 纯本地/同步盘文件操作，零积分 |
| `flow_batch_run` | 唤醒/复用 Flow 紧凑窗口 | 按阶段（`images` \| `videos`）提交指定 `shot_ids` 队列，支持 `dry_run: true` 空跑回归 | 消耗 Flow 积分；遇 429/验证码立刻进入 `paused_needs_human` |
| `flow_get_status` | Rust 离线直跑（不弹窗） | 读取 `jobs.json` 与目录实际落盘状态，返回各镜头进度、候选图路径与暂停诊断信息 | 零积分，供审片与断点续跑核对 |
| `flow_assemble_video` | Rust 离线调用本地 Python/FFmpeg | 校验 `03_clips/` 齐全后执行朗诵音频合成、环境音闪避与双层拼音 `.ass` 字幕压制 | 纯本机算力，产出成片至 `05_final/` |

---

## 04｜四个核心工程难点的实现细节

### 4.1 本地/云端参考图免 Base64 注入（一次性 Loopback 流 + 同项目免重传）

1. **同项目卡片直引捷径**：若阶段 1 首帧图刚在同一个 Flow 项目内由 Nano Banana 生成，`jobs.json` 会记录其页面资产卡片标识 `inProjectAssetId`；阶段 2 转视频时优先在页面库内直接点选引用，省去“下载再上传”的往返耗时。
2. **跨会话/外部定妆图 Loopback 注入**：当引用 `_assets/char_song_boy.png` 或跨日续跑 `02_approved/01.png` 时：
   * `host/src/flow/asset_server.rs` 在本机回环随机高端口签发 60 秒有效、单次消费即销毁的随机令牌路由 `/flow-asset/<one_time_token>/01.png`，仅对受控扩展/Flow 上下文返回窄域响应头。
   * `extension/src/adapter/flow/controller.ts` 拉取二进制 `Blob` 构造 `new File([blob], filename, { type })`，复用 `image-uploader.ts` 的 `DataTransfer` 派发与上传进度条消失确认屏障，确保图片 100% 挂载完毕后再点击生成按钮。

### 4.2 双世界协同观测与三级选择器热修

Google Labs 前端迭代频繁，严禁单一依赖混淆 CSS 类名：
* **操作面（Isolated World `selectors.ts`）**：所有交互控件（模式切换、Agent 模式开关、输入框、模型选择器、Frames 上传槽、生成与下载按钮）均按 V12 `Primary -> Fallback -> Semantic/ARIA` 三级链建模，并直接接入自学习选择器持久化、`~/.gcb/selector-overrides.json` 热覆写与工作台降级提示横幅。
* **观测面（MAIN World `flow-net-hook.content.ts`）**：以只读包装器旁路观察 `window.fetch` / `XMLHttpRequest` 对 Flow 同域 RPC 端点（如 `batchexecute`，具体路径在 Phase 1 实测固化）的响应状态码与媒体出片元数据，通过带页面级随机握手 Nonce 的 `window.postMessage` 通知 Isolated World：
  * 第一时间精确捕获 `HTTP 429`、配额耗尽或登录失效；
  * 精准获知后台异步视频渲染完成时机与高清媒体下载触发点，避免靠死等固定秒数或脆弱进度条轮询误判。

### 4.3 受控下载白名单路由（零误伤日常下载）

借鉴并强化 `flow-mcp` 的下载隔离机制，`extension/src/background/flow-download-router.ts` 监听 `chrome.downloads.onDeterminingFilename` 时，**必须同时满足以下 3 个条件**才执行重命名接管，否则立即无感放行：
1. 当前存在未超时的活跃 `flow.exec_shot` 下载预期槽位；
2. `downloadItem.tabId === managedFlowTabId`（或下载来源属于受信任的 Flow 媒体分发域且与活跃任务完成时间窗吻合）；
3. 文件 MIME 类型或扩展名匹配当前阶段（`image/png`、`image/webp`、`image/jpeg` 或 `video/mp4`）。

命中后调用 `suggest({ filename: 'FlowStudio/01_清平乐_村居/03_clips/01.mp4', conflictAction: 'overwrite' })`，并在 `chrome.downloads.onChanged` 确认 `state.current === 'complete'` 后向 `gcb-host` 发送 `flow.asset_saved` 落账。

### 4.4 MV3 防冻结、拆批节流与风控熔断

* **独立紧凑窗口保活**：执行批量任务时，若未检测到受控 Flow 标签页，自动在**非最小化的独立紧凑窗口**（如 `960×720`）打开 Flow，设置 `chrome.tabs.update(tabId, { autoDiscardable: false })` 并复用现有 `keepalive.content.ts` 通道，防止后台标签页被 Chromium 冻结定时器。
* **宿主端拆批与随机抖动（`orchestrator.rs`）**：
  * 默认 `max_concurrent_flow_tasks = 1`（硬上限 `2`）；
  * 单镜头提交间隔施加 **6–14 秒均匀随机抖动**；连续跑满 **4 个镜头**自动插入 **25–40 秒批次冷却**；
  * 支持结合 `gcb-setup init-profile` 绑定独立 Chrome 用户数据目录运行，与日常主力浏览会话物理隔离；
  * 一旦命中人机验证、登录过期、`HTTP 429` 或积分低于安全阈值，立即将 `jobs.json` 置为 `paused_needs_human` 并中断后续排队，待人工处理后一键从断点镜头续跑；若标签页假死，支持通过 `flow.restart_tab` 重载页面并恢复账本。

---

## 05｜宋词启蒙专属自动化后制管线（`assemble_poem.py`）

当一首词的 `03_clips/` 视频全部就位后，`gcb-host` 调用 `scripts/flow-postprod/assemble_poem.py` 执行确定性音画合成：

1. **“亲子原声优先 + 童声 TTS 兜底”双轨机制**：
   * 按分镜顺序检查 `04_audio_sub/{shot_id}_custom.wav`（或 `.m4a`）是否存在——家长或孩子用手机录好朗诵丢进 Google Drive 即可直接采用；
   * 未提供原声的分镜自动调用高自然度中文 TTS 按句合成，并在句首预留 `0.25s`、句尾预留 `0.45s` 气口停顿。
2. **音画时长平滑对齐**：
   * 以朗诵音频时长 + 气口作为单镜基准时长：若视频长于音频则平滑裁剪并在镜头间叠加 `0.35s` 柔和叠化（`xfade`）；若朗诵略长于视频片段（如音频 `6.6s`、Veo 片段 `6.0s`），优先采用 `0.90~1.0` 范围内的微幅慢放或末尾帧柔化定格（`tpad=stop_mode=clone`）对齐，杜绝生硬跳切。
3. **自然环境音保留与人声闪避（Audio Ducking）**：
   * 保留 Veo 3.1 生成的流水、蛙鸣、微风、轻古筝等原生环境音轨，将环境音基准压低至 `-16dB`（或通过 FFmpeg `sidechaincompress` 在人声朗诵出现时自动闪避），片首片尾统一施加 `0.6s` 音频淡入淡出。
4. **护眼双层带声调拼音 `.ass` 字幕**：
   * 直接读取 `manifest.json` 中已校对过多音字的 `pinyin_tokens`（严禁在后制阶段盲跑无上下文的自动拼音库，避免把“小儿亡赖”标成 `wáng lài`）；
   * 生成上下双层精确对齐的 `.ass` 字幕样式：上层小字号圆润无衬线体展示声调拼音，下层大字号楷体/圆体展示诗词正文，采用暖白填充 + 柔和深棕描边投影，确保在浅色水彩绘本画面上清晰护眼。

---

## 06｜分阶段实施路线与验收门禁

### 6.1 五阶段递进里程碑

| 阶段 | 核心交付内容 | 前置条件与积分开销 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **Phase 1**<br>编译隔离与只读巡检 | 1) `build-config.ts` / `wxt.config.ts` 接入 `__GCB_ENABLE_FLOW__` 与 `google-flow` 本地风味；<br>2) 实测采样 Flow DOM 与 RPC 响应，落地 `flow.content.ts`、`flow-net-hook.content.ts`、`selectors.ts` 与 `inspector.ts` | 真浏览器登录态；<br>**零积分消耗** | 1) 官方 `google` CWS 包构建产物零 Flow 代码、零新增权限；<br>2) `flow_inspect` 准确返回登录态、积分余额、模型列表并能自动关闭 Flow Agent 模式 |
| **Phase 2**<br>单镜生图与受控下载 | 1) 实现 `controller.ts` 文生图填入、`dryRun` 模式与提交确认；<br>2) 实现 `flow-download-router.ts` 三重白名单重命名；<br>3) `gcb-setup` 补充 Drive `FlowStudio` 目录联接辅助校验 | 完成 `Downloads/FlowStudio` 到 Google Drive 的 `mklink /J`；消耗极少测试积分 | 1) Vitest 单测验证普通浏览器下载 100% 不被误拦截；<br>2) 单条宋词首帧图自动生成并精准重命名落入 Google Drive `01_candidates/01_v1.png` |
| **Phase 3**<br>回环传图与图生视频 | 1) Rust `asset_server.rs` 落地本机回环一次性 Token 文件流；<br>2) 扩展实现同项目卡片优先引用与 `DataTransfer` Frames / Ingredients 传图回退 | 使用 `Veo 3.1 Lite / Fast` + `x1` 模式调试 | 从 `02_approved/01.png` 读取定稿首帧图，自动挂载至 Flow Frames 模式并成功导出 `03_clips/01.mp4` |
| **Phase 4**<br>宿主状态机、节流与熔断 | 1) Rust `manifest.rs`、`orchestrator.rs`、`drive_watcher.rs` 落地；<br>2) 接入超过 4 镜自动拆批、6–14s 随机抖动、`paused_needs_human` 熔断与 `flow.restart_tab`；<br>3) 工作台顶栏挂载轻量进度胶囊 | 模拟断网、刷新标签页与 429 响应 | 1) `cargo test` 状态机与断点续传全绿；<br>2) `02_approved/` 凑齐图片后自动触发阶段 2 队列，中途刷新页面不丢进度、不重复扣费已出片镜头 |
| **Phase 5**<br>宋词后制与全链路首片 | 1) 编写 `scripts/flow-postprod/assemble_poem.py` 并由 `post_prod.rs` 封装为 `flow_assemble_video`；<br>2) 注册 5 个 MCP/RPC 工具，跑通《清平乐·村居》首支完整样片 | 本机具备 Python 3、FFmpeg 与楷体/圆体字体 | 从 Gemini 生成 `manifest.json` 到产出 `05_final/清平乐·村居_启蒙版.mp4` 全链路跑通，多音字拼音 100% 准确、音画同步自然 |

### 6.2 实施跟踪清单

- [x] **Plan 落库**：提交 `docs/plans/GOOGLE_FLOW_ADAPTER_AND_MEDIA_PIPELINE_PLAN.md` 并更新 `docs/README.md` 索引
- [x] **Phase 1**：`__GCB_ENABLE_FLOW__` 编译期风味隔离 + Flow 双世界 DOM/RPC 只读观测 + `flow_inspect` 只读健康探测
- [x] **Phase 2**：`FlowAdapter` 文生图 / `dryRun` 执行器 + `flow-download-router.ts` 白名单落盘至 Google Drive + `gcb-setup init-flow-studio`
- [x] **Phase 3**：`gcb-host` 本机回环一次性 Token 图片流服务（60s TTL / 读后即焚）+ 同项目卡片直引与 `DataTransfer` 首帧挂载生视频
- [x] **Phase 4**：`jobs.json` 断点账本、超过 4 镜拆批随机抖动节流、`paused_needs_human` 熔断续跑、标签页自愈与 Drive 目录监听
- [x] **Phase 5**：`assemble_poem.py`（亲子原声/TTS + 环境音闪避 + 双层拼音 `.ass` 字幕 + FFmpeg）、5 个 MCP/RPC 工具注册与《清平乐·村居》全链路验收
- [ ] **Phase 6**：儿童古诗词故事剧场版升级——`manifest.rs` 与 `assemble_poem.py` 支持 `narration_text` / `speaker` / `subtitle_mode`（白话故事对白与古诗拼音分离、双角色音色切换），详见 [儿童古诗词动画创作风格与分镜配方指南](../recipes/CHILDREN_POEM_STORY_GUIDE.md)
