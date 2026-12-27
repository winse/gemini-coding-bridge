# V13 可靠性修复与古诗词视频工作流优化计划

**状态**　截至 2026-12-28，v0.3.34 的 13 项均有本地验证记录。按下列验收条件，01–09、11、12 共 11 项已验收。10 的真实生成与扣费、13 的图形 IDE 与真实网页 Worker 联调仍待实测。范围与证据见[最终审阅记录](#v13-results)。

**本轮可用材料**　[《静夜思》四镜清单](../examples/v13-jing-ye-si.json) 和 [Gemini 分镜、单镜试作与本地合成指南](../recipes/V13_JING_YE_SI.md)。本轮只使用本地素材和模拟生成通道，真实订阅额度与站点结果待核对。

**基线**　2026-12-27，起始 HEAD 为 `f03201c`（v0.3.29）。本地九处版本、已构建扩展、Host 和 Setup 均为 v0.3.30。本轮保留已有 Flow 改动及 `host/tests/flow_stage2_preflight_parity.rs`。

## 实施顺序与验收边界

**第一步**　在 `host/tests/checkpoints.rs` 用相同的操作 ID 前缀构造 47 和 48 字符两条记录，复现恢复失败。第一份修复仅解决旧快照识别和新 ID 生成。保留这个小改动作为可单独验证和回退的起点，再实施跨目录撤销与写入恢复。

保留两条日常使用路径。写代码时，工作台和 `gcb-dock` 如实报告文件、工具和测试结果。制作古诗词视频时，Gemini 负责分镜，Flow 使用已有订阅额度生成素材，本地完成朗诵和字幕。每次调试构建继续递增版本号，给出浏览器实际运行版本的证据。

| 批次 | 实施顺序 | 允许进入下一步的证据 |
| --- | --- | --- |
| 准备 | 保存 HEAD、工作树差异清单和测试基线。先做 07 的受控时钟测试与 08 的用例发现检查，消除环境噪声。 | 能稳定复现会话切换失败，区分业务故障、时序波动和启动失败。 |
| A · P0 | 01 的 ID 修复 → 02 的写入记录 → 01 的连续撤销 → 03。04 和 06 可独立推进。05 与 02 共用错误回执。 | 01–06 的故障注入及恢复用例通过。没有误写、错误的成功状态或不确定时自动重发。 |
| B · P1 | 完成 07–08，09 独立推进，06 后做 10。 | 关键 E2E 在干净环境通过，能区分新旧组件，安装版可离线合成样片。真实站点结果单独登记。 |
| C · P2 | 11 在 08 的回归用例保护下逐步拆分。12 的说明可以先改，最后按实际产物复核。13 复用 08 的环境。 | 官方包、隔离构建、安装说明、Dock 工作区行为都与清单一致。 |

**每项的完成标准**　先在未修复版本记录失败，再保留同一测试验证修复。记录适用的正例、失败、重启恢复和重复请求四类结果。提交前检查变更边界，尤其是多人会改到的 `rpc.rs` 和 `loop.ts`。首轮有失败要保留记录，禁止靠增加超时、重跑到绿或跳过用例验收。分组用于排优先级，与发布版本号独立。

**旧数据与混合版本**　用旧快照、操作日志、扩展检查点和 `jobs.json` 的副本做兼容测试。升级前保存原件，先验证新版读取，迁移用临时文件替换，重复执行结果相同。降级时若旧版无法理解新记录，先用副本验证或转换，再恢复写入。新扩展配旧 Host、旧扩展配新 Host 都要测试。缺少恢复所需字段时保留只读查看，明确提示升级或人工核对，不能猜测工作区、额度状态或成功结论。

### 复现基线与新增证据

| 来源 | 已观察到的行为 | 修复项 |
| --- | --- | --- |
| 上次扩展测试 | 类型检查通过。Vitest 全量 605 / 607，失败文件独跑 14 / 15。切回原会话后仍等待，点击次数断言独跑通过。 | 04、07 |
| 隔离实验 | 48 字符起快照找不到，改名冲突留下部分改动，后台 `git --version` 将待复测改成通过，MCP 报错在结果处理函数中返回成功。 | 01–03、05 |
| 本次 Windows 检查 | `npm.cmd run test:e2e -- --list` 报 `NODE_PATH` 不是命令。单独设置环境变量后发现 9 个文件、11 个用例，仅完成枚举。 | 08 |
| 本次《静夜思》本地预演 | 四镜清单通过本地 Rust 校验。竖屏和横屏副本均返回 24 秒，均覆盖已有字幕，并都给出 1920 × 1080 的字幕和渲染参数。没有生成 MP4。 | 10 |
| 源码追踪，待故障注入 | Flow 选镜丢失、预演与实跑混淆、旧文件冒充新结果、安装版缺后制脚本等仍需在对应入口实测。 | 06、10、11 |

下文保留修复前的观察与验收目标，包括原始文件位置和改动设想。复选框和文末记录反映本轮实际结果。

## A · 先修数据和任务结果

### 01　正确找回快照，按实际写入顺序撤销

- [x] **验收**　47、48、51、64 和超过 64 字符的操作 ID 均可往返。两目录 A、B 有同名文件，先改 A 再改 B，重绑或重启后连按两次 `/undo` 只按 B → A 恢复。逐字节核对 BOM、CRLF、新建、删除与改名。

1. **先修寻址。** `host/src/snapshots.rs` 写入时先截取操作 ID 再加时间前缀，恢复时却截断整个目录名。新快照用独立短 ID，保留原操作 ID。旧快照按完整清单 ID 精确匹配。相同前缀、相同毫秒、同名不同工作区均不可串用。
2. **再修归属。** `loop.ts` 多目录工具使用子会话。写入按 `effective_root`，`host/src/rpc_hub_worktree.rs` 当前恢复却取授权根。记录根任务、执行会话、工作区、实际根和持久化提交序号。Host 按根任务返回可撤销批次，`extension/src/background/ui-actions-workspace.ts` 使用明确的快照 ID。列表与恢复均核对同一归属。原根已移动或工作树已清理时停止，不回退到上层目录。
3. **最后修恢复。** 02 的写后记录就绪后，先校验全部备份、路径和写后内容。旧记录缺写后证据时先展示差异，未经确认不覆盖。发现人工改动或第二份备份损坏，第一份文件也不变。恢复过程复用 02 的补偿逻辑，成功才标已撤销。请求回执丢失后重试同一撤销 ID，不能顺带撤销下一批。

### 02　批量编辑失败后，磁盘和报告一致

- [x] **验收**　`a → c`、`b → c` 在预检失败，`a`、`b` 原样保留且无 `c`。快照失败时零写入。中途失败后逐项核对磁盘、操作日志、Diff、索引和撤销栈。失败或回滚后无虚假的已提交记录。

`host/src/filesystem/edit.rs` 统一预检改名、写入及路径别名冲突，含大小写不敏感文件系统。保留同文件合法多段编辑。所有路径先备份和暂存。写前记录操作 ID、输入摘要、预期前后状态（含“不存在”）及快照 ID。每一步写后核验并记账。失败时只反序补偿实际落盘的步骤，逐项检查结果。第三方在此期间的新改动不得被覆盖。

| 注入故障的位置 | 必须观察到的结果 |
| --- | --- |
| 目标已写入，删除源文件失败 | 两个子步骤分开核对，清理本次新目标，原文件保留。 |
| 第一份文件落盘后进程退出 | 重启先比对现场。能确认归属的部分恢复原状，无法确认的记录残留和快照，暂停该批次。 |
| 全部落盘，最终日志未写成功 | 逐项比对预期写后状态，证据齐全才补记成功。重试同一请求不能再次执行。 |
| 补偿也失败或有外部新改动 | 返回已改、已恢复、残留路径和快照 ID。禁止自动重试，可在重启后查询并按差异人工恢复。 |

普通 RPC、在线 Dock、离线 MCP 分别覆盖 `host/src/rpc.rs`、`host/src/rpc_dock.rs`、`host/src/mcp_server/stdio_proxy.rs`，三处都要拒绝无快照写入并传递部分完成清单。另测 `host/src/worktree.rs` 半途合入失败。多文件操作承诺可恢复或明确告知残留，不承诺所有文件瞬时同时改变。

**与 05 共用的失败回执。** `host/src/error.rs` 现有错误只带代码、消息和可重试标志。增加可选结构化详情，按工具保留文件清单或 MCP 诊断。同步 `journal.rs`、RPC、共享协议和扩展解析。即时返回、同操作 ID 与参数重试、`operation.status` 查询及重启读取都要一致。相同 ID 不同参数拒绝复用。没有持久化请求 ID 的入口不得声称可自动去重，结果不明时先核对。旧端至少能看到摘要和定位 ID。

### 03　只有当前改动上的真实测试才显示通过

- [x] **验收**　修改后运行 `git --version`、`git log -- tests` 或 `cargo check`，均不显示“测试已通过”。真实测试通过只覆盖对应目录和修订。失败、取消、再次编辑、撤销及旧结果晚到都有断言。

在 `host/src/rpc.rs` 和 `host/src/jobs/mod.rs` 统一识别测试、静态检查和普通命令。解析可执行程序及参数，覆盖 `npm test`、`vitest run`、`cargo test` 和 `pytest` 的成功与失败。仅列用例、仅编译、空套件或无法识别的脚本不冒充通过。单项测试注明范围，不展示为全量通过。扩展 `loop.ts` 移除同步与后台两套子串猜测。保留用户原有的完成策略。

- 使用工作区、实际根、编辑修订和作业 ID 关联结果。`run_command`、`start_job`、后台轮询及内联 `verify` 共用判定。旧修订结果只能留在历史里。`running=true` 时等待终态，不能提前触发 `rollbackOnFail`。等待超时或结果未知时提示待核对。
- 测试 A 开始 → 再编辑 A → 旧测试成功，A 仍待复测。A、B 都改过且仅 A 通过时，不显示整体通过。B 同版本通过后方可汇总。重绑不丢修改记录，撤销使受影响范围旧结论失效。核对 `logs.export`、完成卡片、实际磁盘和回滚后的日志。

### 04　切换会话不丢结果、附件，不重复提交

- [x] **验收**　A 派发后切到 B，再回 A。子代理在离开期间或返回后成功、拒答，均只在 A 汇总一次，B 收到零条消息。主任务进入下一轮或明确暂停，不能一直停在 `WAIT_SUBAGENTS`。

`extension/src/agent/loop.ts` 的 `resume()` 递增 `runEpoch`，原回调被 `isBatchAborted()` 丢弃。用会话、任务和批次标识区分暂时离开与真正终止。结果按原会话持久化，返回时只消费一次。停止、新任务和会话替换仍作废旧回调。测试 `WAIT_JOBS`、连续切换、停止后继续、扩展重启和未知结果，断言发送次数、轮次及待处理记录数。

**带图追问。** 当前队列 `shift()` 后图片只留在 `pendingSteerImages`。将队列项转成待发消息时，在同一次持久化操作中保存消息 ID、文字、附件引用和发送状态。收到明确回执才释放附件。分别模拟出队后、等待人工发送、已发送但尚未保存回执时重启。前两者能恢复原图原文，最后一种先核对回执，无证据则明确暂停。附件丢失时不静默发送纯文字。将用例加入 `codex_ux_upgrades.test.ts` 和 `inpage_and_reliability.test.ts`。

### 05　MCP 失败在实时执行和重启恢复时一致

- [x] **验收**　模拟 `isError=true`，工具卡、发给模型的结果、失败计数和重启后的操作状态均显示失败。只读并行、可写调用各测一次，重复查询时工具执行计数保持 1。

在 `host/src/mcp/hub.rs`、`host/src/rpc.rs` 和扩展 `resolveToolResultOutcome` 之间区分“收到响应”和“执行成功”。实时路径与 `recover()` 读取旧 `SUCCEEDED + cachedResult.isError` 时共用判定。使用 02 的回执保留原有脱敏和截断规则处理后的工具诊断。工具报错、等待批准、平台暂停、命令非零退出、结果未知分别有用例，不能统称平台拦截。失败不计作成功，不重置重试预算，未知副作用不自动重放。

新旧端分别回放 `shared/fixtures/contract-cases.json`。协议有变化时同步 `host/src/error.rs`、`extension/src/protocol/schemas.ts`、`shared/schemas/` 和两端契约测试，保留旧端可读的错误摘要。

### 06　Flow 续跑只处理原批次，保护生成额度

- [x] **验收**　镜头 01、02、03 中仅选 02。首次确实可运行时，模拟端必须收到一次 02，不能用“什么都没发”通过测试。双击、重启及自动推进后不多发。已提交或结果不明时新增提交为零。预演不产生真实提交，也不改正式账本或素材。

**入口和范围。** `host/src/flow/mod.rs` 严格校验参数。显式空列表、部分未知镜号、错误类型、相互矛盾的参数全部拒绝，不能降级为全选或实跑。首次明确选择全片时也保存解析后的镜号。`rpc.rs` 区分未提供项目与项目解析失败。旧批次缺范围、项目不明确、分镜已改或批次过期时要求重新选择，禁止退回上一个项目。

**并发和预算。** 在 `jobs.json` 记录项目实际根、批次、清单修订、阶段、选镜、模型、候选数、上限及每次尝试 ID。预演记录与正式账本隔离。按同一项目串行更新，跨进程写入前核对修订。工作台、Agent、`flow.resume` 的同步及异步分支、`drive_watcher.rs` 走同一准入逻辑。先持久化尝试并预留预算，再派发。预留失败则零提交。暂停、重启、切阶段不可重置预算，`force` 仅本次明确重做有效。

| 现场证据 | 恢复动作 | 提交和预算 |
| --- | --- | --- |
| 明确未送达，如派发前校验失败 | 记录原因，修正后才允许重新调度 | 可释放本次预留 |
| 可能已送达，如已点击但回执丢失 | 暂停，对照平台记录和本地文件，展示待核对镜号 | 保留预留，禁止自动重发 |
| 已有提交回执，素材未到 | 等待匹配的产物或人工核对，异步失败退出运行状态 | 只计一次，重复回执不重复计数 |
| 新产物已验证 | 标记该次完成，处理下一个符合条件的镜头 | 续跑跳过已完成项 |
| 用户决定重做 | 明示原任务状态、影响镜头和新增额度风险，创建新尝试 | 按新尝试计入上限，旧成片仍可回退 |

上限分别记录生图请求数、每次候选数和视频请求数，不能从镜头数推断实际扣费。当前阶段或后续视频阶段未获相应预算时停在预览。多进程竞争同一尝试只能有一个提交者。无法从本地确认平台扣费时如实显示未知。

**故障注入。** 用 `host/tests/flow_stage2_preflight_parity.rs` 的模拟通道和 `extension/tests/flow_adapter.test.ts` 统计实际发送事件、尝试 ID 和新增次数。覆盖点击后断线、超时后重启、UI 与自动推进并发、A 项目实跑后 B 项目预演失败、重复和迟到回执。给 `load_or_init_jobs_ledger` 分出只读查询，预演和查状态前后比较正式文件字节。已有旧 MP4 时重做超时，保留旧片且标记本轮待确认，不能以同名非空文件证明本次成功。

## B · 让回归测试和日常调试更可靠

### 07　把点击次数和真实提交分开验证

- [x] **验收**　受控时钟下分别记录按钮点击、Enter、页面实际接受的消息及回执，单次请求最多接受一次。明确各次均未提交且预算充足时测满 3 次点击，时间先耗尽则提前退出。定向用例连续 10 次通过，再跑并行全量。

`extension/tests/inpage_and_reliability.test.ts` 在 350 毫秒内硬断言点击次数。`extension/src/adapter/gemini/sender.ts` 还有 Enter 兜底。分别注入页面尚未就绪、最后一次点击回执迟到、只有键盘能提交、历史消息变化和用户中途改稿。只有确定未提交且草稿仍属于本请求时才允许兜底。真实提交一旦确认立即停止重试。送达不明时按 04 暂停，保留用户新草稿。

### 08　让 CI 证明关键流程真的执行过

- [x] **验收**　干净的 Ubuntu 环境无需真实账号即可执行核心用例。Windows 同一命令能发现并运行测试。缺关键用例、零执行、跳过核心项、使用错版 Host 或断言失败均使检查失败。保留测试报告和失败追踪。

1. 在 `extension/package.json` 改用跨平台 Node 启动器，解析仓库外层 `tests/e2e` 的 Playwright、esbuild 等依赖。新增覆盖 E2E 文件与 `playwright.config.ts` 的独立类型检查。保留自定义浏览器路径，默认使用 Playwright 自带 Chromium。CI 显式安装 Chromium 及其依赖。
2. 将 `bridge.spec.ts`、`setup.spec.ts` 中硬编码的 debug 路径改为可传入同提交的 Host，检查文件和版本，缺失即报错。统一临时目录隔离测试项目、配置、注册信息和浏览器数据。模拟网页接真实 Host 测编辑与复测。给 `subagent_workbench.spec.ts` 补能触发真实编排的切换用例，保留原渲染测试。
3. 按用例名维护核心清单，核对发现数、执行数、跳过原因与报告。现有 9 文件 11 例只作基线。`workbench_share_and_image_splice.spec.ts` 缺外部应用时会直接返回，拆为必跑截图、仓内模拟联动和可选真实联动。后者缺依赖明确标未验，不能计为通过。
4. 在 `.github/workflows/ci.yml` 与 `release.yml` 复用同一提交的九处版本检查和核心 E2E。模拟删除一个核心用例、主动失败与跳过三种情况，确认发布任务被阻止。真实站点测试独立记录，不在 CI 花费额度。

### 09　调试时看清“构建了哪版、加载了哪版”

- [x] **验收**　连续两次调试构建均递增补丁号。分别让扩展、当前标签页和 Host 停留在旧版，准确指出要更新的组件。断联时显示未响应。检查过程不重启 Host、不刷新标签页、不打断任务。

**独立的目标版本。** 沿用双提交顺序。构建前显示上次成功版本、九处源码版本和待提交差异，识别已手动升版的工作树，避免重复递增。`scripts/build-all.mjs` 成功验证两个产物后才更新本地构建记录，打印可复制的目标版本、完整提交号、构建类型和解压目录。失败时保留上次记录，提示本轮未完成。扩展可粘贴脚本输出的目标标识进行比对。时间只供查看，不用时间戳判断不同机器产物是否来自同一版源码。

**实际运行版本。** 后台、工作台、当前内容脚本分别报告编译时标识。结合 `chrome.runtime.getManifest()` 和 `hello.hostVersion`，Host 也报告对应提交。版本相同、提交不同要提示，缺标识只能做部分核对。纯诊断与 `ui-actions-workspace.ts` 中可能断开 Host 的 `checkConnection` 分离。保留手动重连，活动中的 Flow、Dock、草稿或后台任务要先提示。

| 检测结果 | 工作台应给出的建议 |
| --- | --- |
| 磁盘新，后台旧 | 核对解压目录，再重新加载扩展 |
| 后台新，当前页明确报告旧版 | 保存草稿后只刷新该页 |
| 内容脚本未响应 | 提示连接失效或未加载，建议刷新，不能断言它是旧版 |
| 扩展已更新，Host 报告旧版 | 核对当前安装路径，空闲时重连 Host，再核对 |
| 组件彼此相同，目标未知 | 显示“运行组件一致，目标待核对”，禁止声称已经是最新版 |

复制诊断信息只包含版本、构建标识、构建类型和连接状态。检查磁盘产物前应先完成 11 中输出路径与开关解析的小修复，不依赖完整模块拆分。

### 10　用《静夜思》验证从分镜到成片

- [ ] **验收**　支持预演 → 单试 02 → 选定风格与首帧 → 补齐其他三镜 → 仅重做一镜 → 本地合成。编辑字幕或朗诵时，Flow 新提交数为零。分别记录离线验收和真实出片，不能互相代替。

**随计划提供的样例**　`docs/examples/v13-jing-ye-si.json` 是四句四镜清单，每镜 6 秒，默认竖屏，每镜 1 张候选图。用副本将 `defaults.aspect_ratio` 改为 `16:9` 复测横屏。它仅包含分镜数据，未绑定账号、录音或任何真实任务。

#### 10.1　从预览到选镜

让 Gemini 按样例生成原句、核对过的带调拼音、统一画风和角色参考。校验逐字对应，拼音读法另做人工复核。预览显示选中、跳过、缺少首帧、待核对和拟提交各组，以及分阶段预算。无法确认单价时只列数量，扣减以 Flow 为准。

| 在模拟项目中依次执行 | 可量化的预期 |
| --- | --- |
| 对四镜预演，暂不启用自动推进 | 生图与视频为 0 次提交。旧字幕、账本、成片不变。 |
| 仅选 02，先出候选，再人工选定首帧 | 只发生 1 次生图请求。首帧确认前视频为 0，确认并启动后只提交 02 视频 1 次。 |
| 02 完成后选择全片，补齐 01、03、04 | 各新增 3 次生图和视频请求，02 不重复。候选图、已选帧和视频分别落在 `01_candidates/`、`02_approved/`、`03_clips/`。 |
| 只改 03 视频提示或更换其首帧 | 预览仅标 03 视频过期。明确重做后只新增 1 次视频提交，其余镜头产物不变。 |
| 只改拼音、字幕或替换 `04_audio_sub/02_custom.wav` | 仅重新执行本地后制，前两阶段均无新增提交。 |

`host/src/flow/mod.rs` 更新已有清单前先比较差异。为每镜保存生图输入、首帧选择、视频输入、后制输入的版本与产物归属。改全局画风或角色参考时先列出受影响镜头，旧素材可回退。改顺序、增删镜头或覆盖旧清单都不能按同名文件直接继承成功，更不能自动发起新生成。

#### 10.2　预演、安装与成片

- **预演只写临时目录。** `assemble_poem.py` 目前在 `--dry-run` 下也写正式字幕。回归测试预置旧字幕和成片，对其逐字节比较，预览返回独立路径或内容。`post_prod.rs` 查状态和预演也不能改正式 `jobs.json`。
- **交付脚本。** 发布包和安装脚本目前主要复制二进制。建议将对应版本的 `scripts/flow-postprod/assemble_poem.py` 嵌入 Host，按版本释放到应用数据目录，保留显式脚本覆盖。换到无源码、无覆盖变量、含中文和空格的安装路径，验证干净安装及升级。项目预检列出 Python、FFmpeg、ffprobe、字幕滤镜与中文字体，缺项指明补救步骤。
- **离线测试。** 准备 4 段可区分的本地片段和 `01_custom.wav` 至 `04_custom.wav`，含无环境音、短片和较长朗诵。优先使用现有录音。离线测试不调用外部语音服务，缺音轨或静音占位不能按正式成片验收。`04_audio_sub/` 的 ASS 画布和渲染尺寸须匹配，竖屏 1080 × 1920，横屏 1920 × 1080。
- **发布前校验。** 先渲染到本轮临时目录。要求进程成功、有效 JSON 报告、本轮非空且可解码的 MP4、可用音视频流。用 ffprobe 核对画幅与时长，建议与本轮报告的差值不超过 0.25 秒。字幕起止单调且不越界。空报告、坏片、超时、磁盘写入失败都不能报成功或覆盖上次合格文件。校验通过后再更新 `05_final/`、字幕和账本，保留可回退的上一版。
- **真实样片。** 在 `docs/recipes/` 记录 Gemini 提示词和操作步骤。实际生成只用明确选定的镜头与额度范围。人工逐镜检查画风与人物连续性、汉字与拼音、语音清晰度、句尾截断和字幕裁切。记录样片路径、提交次数与可核实的实际额度。缺少账号、素材或预算时标明真实验收待完成。

## C · 缩小维护范围，保留两条使用路径

### 11　按职责拆分，保留单包和独立验证能力

- [x] **验收**　同一组录制事件在重构前后得到相同状态、发送次数和磁盘结果。官方包能走完诗词流程，关闭 Flow 的构建能完成编码流程。无适配器时明确说明能力边界。

**先做可独立合入的验包修复。** `extension/scripts/build-flavor.mjs` 支持 `GCB_ENABLE_FLOW=0` 和 `GCB_OUT_DIR`，而 `scripts/build-all.mjs` 的核验路径固定，且只用两个权限信号判断 Flow。让构建和核验共用编译模式、开关和输出目录解析。每组在独立目录核对固定 ID、版本、权限完整集合、脚本、界面入口和工具列表。让默认目录残留旧产物，或令无 Flow 清单仍带 `debugger`，错误包必须被识别。

| 构建 | 网页适配器 | 预期 Flow 行为 |
| --- | --- | --- |
| `google` 默认 | Gemini、AI Studio | 含 Flow，唯一官方扩展发布包 |
| `google` 加 `GCB_ENABLE_FLOW=0` | Gemini、AI Studio | 无 Flow 脚本、入口和专属权限，仅用于隔离验证 |
| `chatgpt` | ChatGPT | 无 Flow，仅本地开发与 CI |
| `all` | 三个平台 | 含 Flow，仅本地开发与 CI |

运行时隐藏控件不会改变安装权限。`GCB_ENABLE_FLOW=0` 是扩展编译开关，Host 离线整理与本地后制仍可用。缺少在线适配器时，生成工具返回明确的不可用原因，不能进入无限等待或误报已提交。

**再拆职责。** 依次提取 05 工具结果判定、04 会话恢复与交付、工具调度和发送重试。`extension/src/agent/loop.ts` 保留编排，复用 `session-manager.ts`、`job-reactor.ts`、`loop-guard.ts`。按需初始化 Flow 后台协调器，隔离工作台媒体控件，Rust 侧按功能拆分 RPC 处理。每次只迁移一类职责，回放 04–08 的相同事件。迁移中发现行为差异时，只回退该次迁移，单独修正并复测。

### 12　同步权限说明和发布记录

- [x] **验收**　中英文 README、发布页和默认构建产物一致。CI 同时校验 `permissions` 与 `host_permissions`。发布摘要按功能变更汇总，仍能查到每次调试版本对应的提交。

按 `extension/src/platform/build-config.ts` 与 `extension/wxt.config.ts` 核对。默认包的基础权限为 `nativeMessaging`、`storage`、`sidePanel`，Flow 另用 `downloads`、`debugger`。列明 Gemini、AI Studio、`flow.google.com`、`labs.google/fx/*` 和本机 `127.0.0.1` 的访问用途。解释调试权限及何时使用。改动权限时同步 `flow_adapter.test.ts` 并重新加载解压扩展验证。

同步 `README.md`、`README.zh-CN.md`、`.github/workflows/release.yml` 的三步安装流程和可选进阶项。区分“无需额外 API Key”和“使用订阅额度”，准确说明撤销及并发边界。核对 `curl` 和 `irm` 命令中的原始 URL。保留每次构建的版本提交，在变更摘要中合并展示，避免版本提交淹没功能说明。

### 13　用一个真实开发任务验收 gcb-dock

- [ ] **验收**　对临时 Git 项目分别派发只读审查和隔离补测。主目录原有业务文件、未跟踪文件、暂存区和 HEAD 均保持不变，直到用户选择合入。补测返回 Worktree 路径、Diff、实际测试命令及结果。取消后能找回未合并成果，重连不重复执行。

1. 准备含故意失败用例的临时项目，保留一个已暂存修改和一个未跟踪文件。记录内容、暂存区和 HEAD。`host/src/dock/mailbox.rs` 会写 `.gcb-task/`，仅允许本轮预期的邮箱元数据变化，单独列出，不能只凭 `git status` 为空判断。
2. 只读任务指出失败原因。隔离补测在 Worktree 中先失败再通过。模拟中途断线与取消，检查作业停止、租约释放、任务不重复启动。保留尚未合入的修改，明确选择丢弃后才清理。合入时父目录同一文件若有新改动，报告冲突并保留两份内容。
3. 复用 `host/tests/v8_dock_workspace_isolation.rs`、`v8_dock_mailbox.rs`、`concurrency_and_worktree.rs` 和 `docs/recipes/`。模拟与真实 IDE 调用分开登记，真实任务保留可复核的命令结果和文件对照。

## 执行与验收记录

### 按阶段运行

以下 PowerShell 命令从仓库根目录执行，先确认 Rust、Node、扩展依赖和 Python 可用。每项先运行对应行，批次结束运行全量。逐条检查退出码，任一项失败记录原因并修正后再进入下一阶段。临时目录使用独立的项目、数据、日志和测试配置，不操作用户的实际快照、浏览器资料或视频工程。

```powershell
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
node scripts/bump-version.mjs --check
node scripts/build-all.mjs --status
node --check extension/scripts/build-flavor.mjs
node --check scripts/build-all.mjs
node --test extension/scripts/build-profile.test.mjs extension/scripts/verify-e2e.test.mjs scripts/release-summary.test.mjs

Push-Location host
cargo test --test checkpoints --test filesystem_and_edit --test edit_transaction --test edit_recovery --test session_reliability --test v6_p1_search_and_edit
cargo test --test policy_and_jobs --test mcp_hub --test v8_mcp_stdio_proxy --test v7_p2_loopback_mcp_server
cargo test --test flow_media_pipeline --test flow_stage2_preflight_parity --test flow_postprod_preview --test flow_resume_scope
cargo test --test framing_and_contract --test concurrency_and_worktree --test v8_dock_workspace_isolation --test v8_dock_mailbox
cargo test
Pop-Location

Push-Location extension
npm.cmd run typecheck
npm.cmd run typecheck:e2e
npm.cmd run test:e2e -- --list
npm.cmd run test:e2e:core -- --workers=2
npm.cmd run test:e2e -- --workers=2
npm.cmd test -- tests/inpage_and_reliability.test.ts tests/v3_subagent.test.ts tests/stop_then_continue.test.ts tests/codex_ux_upgrades.test.ts
npm.cmd test -- tests/agent_and_recovery.test.ts tests/job_reactor.test.ts tests/v4_mcp.test.ts tests/flow_adapter.test.ts
npm.cmd test -- --maxWorkers=4 --minWorkers=1
Pop-Location
```

**08 的前后对照。** 修复前在 Windows 用以下命令只枚举测试，不启动浏览器。修复启动器后，要求直接运行 `npm.cmd run test:e2e -- --list` 能得到同等或更多的用例，并按核心清单核对名称。具备同提交 Host 和匹配的 Chromium 后再运行 `npm.cmd run test:e2e`，保存真正的执行报告。

```powershell
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Push-Location extension
$priorNodePath = $env:NODE_PATH
try {
  $env:NODE_PATH = (Resolve-Path -LiteralPath node_modules).Path
  & .\node_modules\.bin\playwright.cmd test --list
  if ($LASTEXITCODE -ne 0) { throw "E2E discovery failed" }
} finally {
  $env:NODE_PATH = $priorNodePath
  Pop-Location
}
```

**10 的预演回归**　在新临时目录放入样例副本和带标记的旧字幕。基线版本会覆盖旧字幕并输出错误画幅。修复后要求旧文件不变，四镜顺序与竖屏画幅正确，且不创建 MP4。

```powershell
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$caseDir = Join-Path ([IO.Path]::GetTempPath()) ("V13 预演 " + [guid]::NewGuid())
$subDir = New-Item -ItemType Directory -Path (Join-Path $caseDir '04_audio_sub') -Force
$ass = Join-Path $subDir.FullName 'subtitles.ass'
[IO.File]::WriteAllText($ass, 'prior-subtitles')
Copy-Item -LiteralPath docs/examples/v13-jing-ye-si.json -Destination (Join-Path $caseDir 'manifest.json')
$raw = python -X utf8 scripts/flow-postprod/assemble_poem.py --project-dir $caseDir --dry-run --json-report
if ($LASTEXITCODE -ne 0) { throw "Preview failed" }
$r = $raw | ConvertFrom-Json
if (-not $r.ok -or -not $r.dryRun -or ($r.shots.shotId -join ',') -ne '01,02,03,04') { throw "Invalid preview" }
$problems = @()
if ([IO.File]::ReadAllText($ass) -cne 'prior-subtitles') { $problems += 'Preview changed subtitles' }
if (($r.ffmpegCommand -join ' ') -notmatch 'scale=1080:1920') { $problems += 'Wrong aspect ratio' }
if (Get-ChildItem -LiteralPath $caseDir -Recurse -Filter '*.mp4') { $problems += 'Preview created a movie' }
if ($problems.Count) { throw ($problems -join ' / ') }
```

### 构建与回退

保留 `flow_stage2_preflight_parity.rs` 原有测试，确认与对应实现一起纳入版本管理。代码改动和九处版本若已混在工作树，先按差异分开核对，保留既有改动。实际构建按 `AGENTS.md` 依次完成代码提交、`node scripts/bump-version.mjs patch`、`node scripts/bump-version.mjs --check`、独立版本提交和 `node scripts/build-all.mjs`。检查两端产物后再按 09 核对运行状态。纯文档与样例不触发构建，不自动推送或发布。

出现误写、重发、状态无法核对或新版读不出旧记录时，先暂停对应写入或队列。保存日志、快照、批次记录及原产物。只在验证旧版本能读取副本后回退代码。对不确定的外部提交先核实平台结果，不能把恢复旧账本当作退回额度。

### 证据位置与验收口径

本轮将单元测试、真实进程、隔离浏览器、模拟网页、真实客户端和外部服务分别记录。文末报告以版本和 Git 提交定位，复现脚本、原始日志与 trace 保存在本地工作目录。

<a id="v13-results"></a>

### 最终审阅记录　2026-12-28（本机时间）

本轮以 `v0.3.34@f1de9959bde7a493bfc670ba47e38aa7a38f605d` 为验收目标。版本号单独提交。`6248b82` 修复发送与恢复，`50617ed` 修复诗词任务误暂停，`b56e7de` 拆分后台与 Host 的 Flow 处理。之前的 `1717b73` 实现分阶段预算与后制保护，`e196479` 处理进程中断和工作树，`4fdc803` 补强跨平台 E2E。

勾选只对应各节开头的验收条件。真实服务、已登录个人浏览器、本地客户端和模拟网页分别记录。下表报告名均在交付目录，`V13_TESTS-0.3.34.json` 汇总版本、环境、用例名、状态和耗时。首次失败与修复过程保留在本次工作目录 `work/`，没有把本机路径和测试浏览器资料写进 Git。

| 编号 | 结果 | 证据与覆盖范围 |
| --- | --- | --- |
| 01 | 已验收 | `V13_HOST_RECOVERY-0.3.34.json`、`V13_EDIT_CHECKS-0.3.34.json`、`V13_UNDO_UI-0.3.34.json`。用旧 Host 生成 47、48、51、64、128 字符记录并复现 48 字符恢复失败。新版重启、重绑后按写入顺序恢复。工作台在两个同名文件上连续提交三次 `/undo`，先 B 后 A，第三次空栈，只发出两次恢复请求。另核对独立删除、改名、BOM、CRLF、手改保护与重复恢复。 |
| 02 | 已验收 | `V13_EDIT_CHECKS-0.3.34.json`、`V13_HOST_RECOVERY-0.3.34.json`、`V13_DOCK_LOCAL-0.3.34.json`。改名冲突和快照不可写均零写入。中途锁住目标时反序补偿，对照 Git Diff、搜索索引、日志、撤销栈和重启回执。覆盖普通 RPC、在线 Dock、离线 MCP、工作树合入和五处强杀。`completed` 记录曾执行的步骤，最终以 `rolledBack`、`residualPaths` 和终态为准。 |
| 03 | 已验收 | `V13_HOST_RECOVERY-0.3.34.json`、`verification` 与 `session_reliability`。测试版本查询、Git 历史、编译、空套件、单项和真实测试。核对成功、失败、取消、晚到、目录隔离、再次编辑、撤销和 `logs.export`。 |
| 04 | 已验收 | `subagent_workbench` 双端 E2E 验证离开期间和返回后完成，`inpage_and_reliability` 对应两个拒答时机。B 零消息，A 只汇总一次。带图追问、未知送达、停止后继续和后台重启另有回归。 |
| 05 | 已验收 | `mcp_hub`、`agent_and_recovery` 与 `multi_task_concurrency`。并行两次只读请求一成一败，另测写入失败，模型消息、卡片和失败计数相符。旧版批量恢复误把 `SUCCEEDED + isError` 当成功，现两条恢复路径共用 `operation-recovery.ts`。再次恢复不会执行工具或重复记账。 |
| 06 | 已验收，模拟通道 | `V13_FLOW_LOCAL-0.3.34.json` 与 `flow_resume_scope`。真实双 Host 竞争只向模拟端派发 02 一次。回执前强杀，重启连续续跑零新增，两次强制请求均受预算拦截。预演不改账，任务状态可从运行中转为待人工核对，保留原尝试。真实扣费未知。 |
| 07 | 已验收 | `V13_TESTS-0.3.34.json`。10 个定向用例连续 10 轮通过，然后并行全量。确认浏览器禁用控件阻止提交时，最多尝试三次。普通点击后等回执，首击被接收但延迟 110 毫秒才清空草稿时仅接收一次。点击、Enter 或附件发送后结果不明均暂停，保留草稿，不降级重发全文。 |
| 08 | 已验收，本地双平台 | `V13_TESTS-0.3.34.json`。Windows 和隔离 Ubuntu 24.04.4 各发现 9 个文件 15 项，各通过核心 7 项和全量 15 项。核心包含在全量中。另用实际 Playwright 报告验证删例、零执行、跳过、断言失败均拦截，错版 Host 被拒绝。真实 ImageSplice 使用本机已有静态构建。未运行远程 Actions。 |
| 09 | 已验收，隔离浏览器 | `V13_RUNTIME-0.3.34.json` 与 `V13_RELOAD-0.3.34.json`。连续补丁构建，逐项核对旧扩展、旧页面、旧 Host、无响应和缺少提交标识。诊断期间页面未重载、草稿保留、Host 及作业 PID 未改变。重载另用同一临时资料目录，保持扩展 ID 和存储。未操作个人 Chrome。 |
| 10 | 离线已验，真实出片待实测 | `V13_POEM_EXTENSION-0.3.34.json`、`V13_INSTALL_LOCAL-0.3.34.json`、`V13_CLEAN_INSTALL-0.3.34.json`。模拟通道先试 02、补齐其他三镜、只重做 03，累计生图 4 次和视频 5 次。换字幕或 WAV 零新增。官方包走预演和本地素材合成，安装版横竖屏各 16.967 秒，核对四段朗读、20 组字音、解码、历史备份和锁文件回滚。 |
| 11 | 已验收，本地构建与回放 | `V13_FLAVORS-0.3.34.json`、`V13_CODING_REPLAY-0.3.34.json`、`V13_NO_FLOW-0.3.34.json`、`V13_HOST_PARITY-0.3.34.json` 与官方包诗词记录。六种构建独立核对权限、内容脚本、固定 ID、工具、入口和错误包。旧版、新版和无 Flow 版编码回放比对状态、5 次发送、测试由红转绿和磁盘摘要。官方包用离线页面和现有素材跑通九轮，无需手动继续。实际平台生成归 10。 |
| 12 | 已验收，本地发布模板 | `V13_RELEASE_PREVIEW.md`、`V13_FLAVORS-0.3.34.json` 与两份安装记录。双语说明、发布模板、权限集合、六条安装命令原始网址、发布摘要分组和版本索引均核对。Windows 用便携包和隔离配置，未执行线上安装命令、图形安装器或 GitHub 发布。 |
| 13 | 真实客户端已验，外部联调待实测 | `V13_DOCK_LOCAL-0.3.34.json`、`V13_DOCK_CLIENT-0.3.34.json`。真实 Codex CLI 的 app-server、MCP stdio、回环服务、Git 和 Node 参与。只读定位失败，隔离副本 `node test.cjs` 由 1 变 0，保留 Diff。重连取消、释放租约、冲突和重启找回通过，主目录业务文件、暂存区、未跟踪内容与 HEAD 保持不变。浏览器 Worker 由脚本代替，未从用户的图形 IDE 调用真实模型。 |

#### 本轮测试与构建

- 版本提交前在相同实现上运行 `cargo test --locked --offline --no-fail-fast --jobs 4 -- --test-threads=4`，130 项通过。扩展 `npm.cmd run typecheck`、`npm.cmd run typecheck:e2e` 和 `npm.cmd test -- --maxWorkers=4 --minWorkers=1` 通过，共 74 个文件 652 项。Node 校验 9 项。以上命令退出码均为 0。
- 九处版本检查、`node scripts/build-all.mjs` 和 `node scripts/build-all.mjs --check` 退出码均为 0。Windows release 和本机安装目录的 Host、Setup 各自逐字节一致，Host `hello` 返回协议 1 和完整构建提交。Ubuntu 在隔离容器里从相同提交构建两个 release 二进制并核对握手。
- 两平台分别运行 `npm run test:e2e:core -- --workers=2`、`npm run test:e2e -- --workers=2`。Windows 用 `npm.cmd`，单独指定完整 Chromium 路径。Ubuntu 使用 Playwright 浏览器。两端均指定该平台同一提交的 `GCB_E2E_HOST_PATH`。可选的 ImageSplice 真实联动需要 `GCB_IMAGE_SPLICE_HTML` 指向静态构建。
- 旧 Ubuntu 首轮核心 5/6。长图仍在栅格化时，测试先检查了遮罩消失。改为等待剪贴板实际写入，再验证 PNG 和像素。没有加大超时。旧 trace 在 `work/linux-v13/ubuntu-032-failure-trace.zip`。`work/late-red.log` 和 `work/multi-red.log` 记录了旧版重发、六轮误暂停和多会话误判，修复后见 `work/split-focused.log` 与 `work/vitest-final-034-source.log`。
- 代码按职责拆出工具结果、操作恢复、只读调度、发送对账和重试计算。Flow 协调器按需创建，启动时同步挂接监听。工作台媒体操作与 Rust Flow RPC 独立维护。保留 `loop.ts` 的任务编排和写入顺序。两版行为刻意发生变化的失败用例按修复目标验收。

#### 数据保护和后续实测

1. **恢复旧项目**　先做副本。旧 v0.3.30 读取已撤销的副本仍列出六条记录，不能直接用旧版写回原项目。强制终止测试不涵盖断电或每一个原子替换窗口。Host 重启后可通过 `git worktree list` 找回副本，需按路径接管，旧内存任务不会恢复。
2. **实际生成**　参照四镜指南，先在 Flow 上核对可用额度、模型和候选数。预算按整个项目累计。首次实际生成要提供预算，修改上限和 `force` 需单次批准。回执不明先对账，`chargedCredits: null` 表示未知。替换字幕和录音只做本地后制，上一版保留在 `05_final/.history/`。
3. **仍需外部环境**　记录真实 Gemini 分镜、Flow 单镜试作和全片的请求及额度变化，逐镜核对画风、字幕和朗读。另用真实 IDE 和登录的网页 Worker 实跑同一隔离任务，核对取消、重连和未合入内容。没有授权时不自动执行。
