import { COMPILE_ENABLE_FLOW, COMPILE_INCLUDE_FLOW_CODE } from '../platform/build-config';
import { isActiveBrowserControlEnabled } from './bootstrap-config';
import type { BuiltinToolName } from './schemas';

export interface BuiltinCapabilityToolSpec {
  readonly name: BuiltinToolName;
  readonly packId: string;
  readonly readOnly: boolean;
  readonly compactSignature: string;
  readonly description: string;
  readonly keywords: readonly string[];
  readonly inputSchema: Record<string, unknown>;
}

export interface BuiltinCapabilityPack {
  readonly packId: string;
  readonly title: string;
  readonly summary: string;
  readonly keywords: readonly string[];
  readonly guidelines: readonly string[];
  readonly readOnlyGuidelines: readonly string[];
  readonly tools: readonly BuiltinCapabilityToolSpec[];
}

const GOOGLE_FLOW_CAPABILITY_PACK: BuiltinCapabilityPack | null = COMPILE_INCLUDE_FLOW_CODE
  ? {
      packId: 'google_flow',
      title: 'Google Flow',
      summary: 'Google Flow 浏览器标签页/登录态/积分探测、生图/生视频与 FlowStudio 专有目录制片',
      keywords: [
        'flow',
        'google',
        'google_flow',
        'google-flow',
        'veo',
        'nano',
        'banana',
        'video',
        'image',
        'media',
        'animation',
        'flowstudio',
        'browser',
        'tab',
        'inspect',
        'check',
        'login',
        'credits',
        '视频',
        '动画',
        '生图',
        '生视频',
        '绘本',
        '朗读',
        '制片',
        '浏览器',
        '标签页',
        '检查',
        '检测',
        '巡检',
        '探测',
        '登录',
        '积分',
        '状态',
      ],
      guidelines: [
        '视频与画面必须由 Google Flow 网页端（通过内置 flow_* 工具）真实生成；严禁使用本地 Python/PIL/FFmpeg 拼图、做幻灯片或剪片子来替代 Google Flow 生成视频。本地 ffmpeg/ffprobe 仅用于校验 Flow 产出文件的分辨率、时长与音画参数（仅当用户明确要求后期多段拼接、外挂朗诵或压制拼音字幕时，才按需调用 flow_assemble_video）。',
        '严禁使用 run_command 或脚本扫描本机其他磁盘或用户常见目录（如 C/D/E/F/G/H 盘、Downloads、Videos 等）寻找现成素材或进程；仅在授权专有 FlowStudio/ 目录内通过内置 flow_* 工具推进。',
        '标准流程：先调用 flow_inspect({ensureTabOpen:true}) 自动打开或复用 https://flow.google.com/ 并探测登录态、积分、模型、选择器健康度与 Downloads/FlowStudio 联接状态 -> 再调用 flow_init_project 在专有 FlowStudio/ 目录初始化 5 层结构与 manifest.json/jobs.json -> 先预演，再按用户批准的项目累计 budget 调用 flow_batch_run({stage:"images",budget}) -> 审片确认 02_approved/ -> flow_batch_run({stage:"videos",budget}) 由 Google Flow 生成视频。',
        '若 flow_inspect 返回的 activeRoute 仍停留在首页 "/"、"/projects" 或 "/chat"（而非具体项目直出画布 "/project/<id>"），请先通过 type="ask" 引导用户在 Flow 窗口点进具体项目画布并关闭 Agent 对话模式再跑批（Flow 首页与 0 积分模式会触发前端 event.isTrusted 真实点击校验）。',
        '若 flow_inspect 或 flow_batch_run 返回未登录、验证码、积分耗尽、TRUSTED_CLICK_REQUIRED、选择器异常或 Downloads/FlowStudio 未联接，立即通过 type="ask" 向用户明确说明原因与处理方式并暂停等待，切勿擅自切回本地搜盘拼凑或用本地 FFmpeg 剪片替代。',
      ],
      readOnlyGuidelines: [
        '查询 Google Flow 登录态、积分、选择器健康度或制片进度时，直接调用 flow_inspect / flow_get_status，严禁扫描本机其他磁盘目录。',
      ],
      tools: [
        {
          name: 'flow_inspect',
          packId: 'google_flow',
          readOnly: true,
          compactSignature: 'flow_inspect({ensureTabOpen?, autoDisableAgentMode?})',
          description:
            '零积分探测 Google Flow 网页登录态、剩余 AI 积分、可用模型、选择器健康度与 Downloads/FlowStudio 联接状态（自动打开/复用 https://flow.google.com/ 并关闭 Agent 对话模式）',
          keywords: [
            'inspect',
            'login',
            'credits',
            'health',
            'tab',
            'browser',
            'check',
            '探测',
            '检查',
            '检测',
            '巡检',
            '浏览器',
            '标签页',
            '登录',
            '积分',
            '状态',
          ],
          inputSchema: {
            type: 'object',
            properties: {
              ensureTabOpen: {
                type: 'boolean',
                description: '未打开 Flow 标签页时是否自动打开 https://flow.google.com/（默认 true）',
              },
              autoDisableAgentMode: {
                type: 'boolean',
                description: '是否自动关闭 Flow Agent 对话模式以切回媒体生成界面（默认 true）',
              },
            },
          },
        },
        {
          name: 'flow_init_project',
          packId: 'google_flow',
          readOnly: false,
          compactSignature:
            'flow_init_project({manifest, projectDirName?, overwriteManifest?, autoAdvanceVideos?, folder?})',
          description:
            '在专有 FlowStudio/ 目录初始化 5 层制片目录（01_candidates..05_final）并原子落盘 manifest.json 与 jobs.json（已联接 Downloads/FlowStudio 时自动路由到专有目录）',
          keywords: ['init', 'project', 'manifest', 'jobs', '初始化', '分镜', '项目'],
          inputSchema: {
            type: 'object',
            required: ['manifest'],
            properties: {
              manifest: {
                type: 'object',
                required: ['schema_version', 'project_id', 'title', 'shots'],
                properties: {
                  schema_version: { type: 'string', description: '固定填 "1.0"' },
                  project_id: { type: 'string', description: '项目唯一 ID（安全单段文件名）' },
                  title: { type: 'string', description: '作品标题' },
                  author: { type: 'string', description: '可选作者' },
                  defaults: {
                    type: 'object',
                    properties: {
                      aspect_ratio: { type: 'string', enum: ['16:9', '9:16'] },
                      image_model: { type: 'string', description: '如 nano-banana-2' },
                      video_model: { type: 'string', description: '如 veo-3.1-fast' },
                      candidates_per_shot: { type: 'integer', minimum: 1, maximum: 2 },
                    },
                  },
                  style_lock: { type: 'string', description: '全局统一画风锁（英文提示词）' },
                  negative_constraints: { type: 'string', description: '全局负向约束' },
                  characters: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['id', 'ref_path', 'prompt_desc'],
                      properties: {
                        id: { type: 'string' },
                        ref_path: { type: 'string', description: '相对于项目目录的安全路径，如 ../_assets/char.png' },
                        prompt_desc: { type: 'string' },
                      },
                    },
                  },
                  shots: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['shot_id', 'line_cn', 'image_prompt', 'video_prompt'],
                      properties: {
                        shot_id: { type: 'string', description: '如 "01", "02"' },
                        line_cn: { type: 'string', description: '对应文本/诗句' },
                        pinyin_tokens: {
                          type: 'array', description: '诗句非空时须提供逐字核对过的带调拼音',
                          items: {
                            type: 'object', required: ['char', 'py'],
                            properties: { char: { type: 'string' }, py: { type: 'string' } },
                          },
                        },
                        target_duration_sec: { type: 'number' },
                        image_prompt: { type: 'string' },
                        video_prompt: { type: 'string' },
                        audio_prompt: { type: 'string' },
                        character_refs: { type: 'array', items: { type: 'string' } },
                      },
                    },
                  },
                },
              },
              projectDirName: { type: 'string', description: 'FlowStudio 下的项目子目录名（默认同 project_id）' },
              overwriteManifest: { type: 'boolean', description: '已有清单默认保留。核对受影响的镜头后显式传 true 才可覆盖。' },
              autoAdvanceVideos: { type: 'boolean' },
              folder: { type: 'string', description: '可选显式工作区名；未传时自动路由到已联接的专有 FlowStudio 目录' },
            },
          },
        },
        {
          name: 'flow_batch_run',
          packId: 'google_flow',
          readOnly: false,
          compactSignature:
            'flow_batch_run({stage:"images"|"videos", projectDir?|projectId?, shotIds?, budget?, dryRun?, force?, autoAdvanceVideos?})',
          description:
            '按阶段批量驱动 Google Flow 网页端真实生首帧图（images）或生视频（videos），自动拆批抖动、白名单下载落盘并遇 429/验证码熔断暂停',
          keywords: ['batch', 'run', 'generate', 'images', 'videos', 'veo', '生图', '生视频', '批量'],
          inputSchema: {
            type: 'object',
            required: ['stage'],
            properties: {
              stage: { type: 'string', enum: ['images', 'videos'] },
              projectId: { type: 'string' },
              projectDir: { type: 'string' },
              shotIds: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } },
              budget: {
                type: 'object',
                description: '项目累计请求上限，可在后续批次沿用。先请用户批准生图次数、每次候选数和视频次数。未获批准的阶段填 0。禁止擅自提高上限，遇到 STALE_INPUTS 或额度不明先核对。',
                required: ['imageRequests', 'candidatesPerShot', 'videoRequests'],
                additionalProperties: false,
                properties: {
                  imageRequests: { type: 'integer', minimum: 0 },
                  candidatesPerShot: { type: 'integer', minimum: 1, maximum: 2 },
                  videoRequests: { type: 'integer', minimum: 0 },
                },
              },
              dryRun: {
                type: 'boolean',
                description:
                  '零积分预检：执行与真实提交一致的前置门禁（含 stage="videos" 的 02_approved/ 审片图校验与已完成跳过），并验证填词与生成按钮就绪',
              },
              force: { type: 'boolean' },
              autoAdvanceVideos: {
                type: 'boolean',
                description:
                  '启用后仅监听 02_approved/ 全部审片首帧齐备时自动触发 stage="videos"，不会自动拷贝 01_candidates/',
              },
              folder: { type: 'string' },
            },
          },
        },
        {
          name: 'flow_get_status',
          packId: 'google_flow',
          readOnly: true,
          compactSignature: 'flow_get_status({projectDir?|projectId?, folder?})',
          description:
            '离线读取并核对 FlowStudio 项目 jobs.json 与磁盘候选图、审片图、视频片段进度及暂停诊断',
          keywords: ['status', 'progress', 'ledger', 'jobs', '进度', '状态', '账本'],
          inputSchema: {
            type: 'object',
            properties: {
              projectId: { type: 'string' },
              projectDir: { type: 'string' },
              folder: { type: 'string' },
            },
          },
        },
        {
          name: 'flow_assemble_video',
          packId: 'google_flow',
          readOnly: false,
          compactSignature:
            'flow_assemble_video({projectDir?|projectId?, outputFilename?, ttsVoice?, bgmDuckDb?, crossfadeSec?, dryRun?})',
          description:
            '可选后期工具：仅在 Flow 03_clips/ 视频已全部生成且用户明确要求多段拼接、外挂朗诵或双层拼音字幕压制时调用（严禁用于替代 Flow 生视频）',
          keywords: ['assemble', 'postprod', 'subtitle', 'pinyin', 'tts', '后期', '拼接', '字幕'],
          inputSchema: {
            type: 'object',
            properties: {
              projectId: { type: 'string' },
              projectDir: { type: 'string' },
              outputFilename: { type: 'string' },
              ttsVoice: { type: 'string' },
              bgmDuckDb: { type: 'number' },
              crossfadeSec: { type: 'number' },
              dryRun: { type: 'boolean' },
              folder: { type: 'string' },
            },
          },
        },
      ],
    }
  : null;

const BROWSER_CONTROL_CAPABILITY_PACK: BuiltinCapabilityPack | null = COMPILE_INCLUDE_FLOW_CODE
  ? {
      packId: 'browser',
      title: 'Browser Vision & Control',
      summary: '任意网页标签页列举、CDP 截图直传视觉查看、DOM/元素坐标提取与真实点击/输入/调试操控',
      keywords: [
        'browser',
        'web',
        'page',
        'tab',
        'tabs',
        'screenshot',
        'capture',
        'screen',
        'vision',
        'dom',
        'html',
        'selector',
        'element',
        'click',
        'type',
        'input',
        'navigate',
        'scroll',
        'eval',
        'console',
        'debug',
        'inspect',
        '浏览器',
        '网页',
        '页面',
        '标签页',
        '截图',
        '截屏',
        '看图',
        '内容',
        '元素',
        '选择器',
        '坐标',
        '点击',
        '输入',
        '滚动',
        '导航',
        '操控',
        '调控',
        '调试',
        '检查',
        '控制台',
      ],
      guidelines: [
        '先调用 browser_list_tabs() 获取当前打开的网页标签页 tabId/URL，或直接在后续工具中传 urlMatch（如 "localhost:3000"）。',
        '调用 browser_screenshot({tabId/urlMatch, annotate:true}) 后，截图会自动作为原生图片附件随下一轮工具结果直接送给你视觉查看（无需读盘）；配合 annotate:true 可在画面上临时标注 [1][2]... 控件编号并返回完整坐标清单。',
        '排查页面 DOM、选择器失效、弹窗遮挡或前端报错时，先用 browser_screenshot + browser_read_page({includeInteractive:true, includeConsole:true}) 一次性看清画面与真实 DOM 结构（自动穿透 Shadow DOM），避免盲猜 selector。',
        '需要真实用户级点击/输入/按键/滚动/导航验证时调用 browser_act（底层走 CDP Input.* 派发 isTrusted:true 事件，拒绝密码框和 chrome:// 内部页）；仅在需要深度检查前端状态时调用 browser_eval（需用户审批）。',
      ],
      readOnlyGuidelines: [
        '只读排查任意网页或本地 Web 应用时，可调用 browser_list_tabs、browser_screenshot（截图自动直传给你视觉查看）与 browser_read_page（提取正文、可交互元素选择器/坐标与控制台报错）；只读模式禁止使用 savePath 写盘及 browser_act/browser_eval。',
      ],
      tools: [
        {
          name: 'browser_list_tabs',
          packId: 'browser',
          readOnly: true,
          compactSignature: 'browser_list_tabs({urlContains?, includeInternal?})',
          description: '列出当前 Chrome 打开的网页标签页（tabId、title、url、active、windowId、尺寸）',
          keywords: ['tabs', 'list', 'window', 'url', '标签页', '列表', '浏览器', '页面'],
          inputSchema: {
            type: 'object',
            properties: {
              urlContains: { type: 'string', description: '按 URL 或标题子串过滤（忽略大小写）' },
              includeInternal: { type: 'boolean', description: '是否包含 chrome:// 或扩展内部页（默认 false）' },
            },
          },
        },
        {
          name: 'browser_screenshot',
          packId: 'browser',
          readOnly: true,
          compactSignature:
            'browser_screenshot({tabId?, urlMatch?, selector?, fullPage?, annotate?, format?, quality?, maxWidth?, savePath?})',
          description:
            '通过 CDP 截取目标网页标签页（不抢焦点）并自动作为原生图片附件发给你视觉查看；支持局部 selector、整页 fullPage、Set-of-Mark 元素编号标注 annotate 与可选 savePath 落盘',
          keywords: ['screenshot', 'capture', 'image', 'vision', 'annotate', '截图', '截屏', '看图', '画面', '网页'],
          inputSchema: {
            type: 'object',
            properties: {
              tabId: { type: 'integer', description: '目标标签页 ID（来自 browser_list_tabs）' },
              urlMatch: { type: 'string', description: '未传 tabId 时按 URL/标题子串匹配标签页' },
              selector: { type: 'string', description: '可选 CSS 选择器，仅截取该元素区域（支持 Shadow DOM）' },
              fullPage: { type: 'boolean', description: '是否截取超出视口的完整长图（默认 false）' },
              annotate: { type: 'boolean', description: '截图瞬间给可交互控件叠 [1][2]... 编号框并返回坐标清单（默认 false）' },
              format: { type: 'string', enum: ['jpeg', 'png'], description: '图片格式（默认 jpeg）' },
              quality: { type: 'integer', minimum: 20, maximum: 100, description: 'JPEG 质量（默认 72）' },
              maxWidth: { type: 'integer', minimum: 320, maximum: 1920, description: '最大输出像素宽度（默认 1280）' },
              savePath: { type: 'string', description: '可选：同时保存到当前工作区相对路径（只读模式禁用）' },
              folder: { type: 'string', description: '多文件夹项目中使用 savePath 时指定目录名' },
            },
          },
        },
        {
          name: 'browser_read_page',
          packId: 'browser',
          readOnly: true,
          compactSignature:
            'browser_read_page({tabId?, urlMatch?, selector?, includeText?, includeInteractive?, includeHtml?, includeConsole?, maxElements?, maxTextChars?})',
          description:
            '读取目标网页结构化内容：URL/标题/视口、可交互元素编号清单（tag/role/text/aria-label/selector/坐标/Shadow DOM）、页面正文、可选脱敏 HTML 及近期 Console 报错',
          keywords: ['read', 'dom', 'html', 'text', 'elements', 'selector', 'console', '读取', '网页', '内容', '元素', '选择器', '报错'],
          inputSchema: {
            type: 'object',
            properties: {
              tabId: { type: 'integer' },
              urlMatch: { type: 'string' },
              selector: { type: 'string', description: '可选 CSS 选择器，仅读取该子树文本/元素/HTML' },
              includeText: { type: 'boolean', description: '是否返回可见正文（默认 true）' },
              includeInteractive: { type: 'boolean', description: '是否返回带编号 ref 与坐标的可交互元素清单（默认 true）' },
              includeHtml: { type: 'boolean', description: '是否返回脱敏后的 outerHTML 片段（默认 false）' },
              includeConsole: { type: 'boolean', description: '是否返回近期 console.error/pageerror 与可见 alert（默认 true）' },
              maxElements: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回元素数（默认 80）' },
              maxTextChars: { type: 'integer', minimum: 200, maximum: 24000, description: '最多返回正文字符数（默认 8000）' },
            },
          },
        },
        {
          name: 'browser_act',
          packId: 'browser',
          readOnly: false,
          compactSignature:
            'browser_act({action, tabId?, urlMatch?, ref?, selector?, x?, y?, text?, clearFirst?, key?, modifiers?, deltaX?, deltaY?, url?, openNewTab?, waitMs?, timeoutMs?})',
          description:
            '通过 CDP 在目标网页派发真实 isTrusted:true 交互：click / double_click / hover / type / press_key / scroll / navigate / reload / focus_tab / wait_for',
          keywords: ['act', 'click', 'type', 'press', 'scroll', 'navigate', 'control', '点击', '输入', '滚动', '导航', '操控', '调控'],
          inputSchema: {
            type: 'object',
            required: ['action'],
            properties: {
              action: {
                type: 'string',
                enum: ['click', 'double_click', 'hover', 'type', 'press_key', 'scroll', 'navigate', 'reload', 'focus_tab', 'wait_for'],
              },
              tabId: { type: 'integer' },
              urlMatch: { type: 'string' },
              ref: { type: 'integer', minimum: 1, description: '来自 browser_read_page 或 browser_screenshot(annotate:true) 的元素编号' },
              selector: { type: 'string', description: '目标 CSS 选择器（穿透 Shadow DOM）' },
              x: { type: 'number', description: '视口 X 坐标（CSS 像素）' },
              y: { type: 'number', description: '视口 Y 坐标（CSS 像素）' },
              text: { type: 'string', description: 'action="type" 输入文本，或 action="wait_for" 等待出现的文本' },
              clearFirst: { type: 'boolean', description: '输入前先 Ctrl+A 清空（默认 false）' },
              key: { type: 'string', description: 'action="press_key" 按键名（如 Enter、Escape、Tab、Backspace）' },
              modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'alt', 'shift', 'meta'] } },
              deltaX: { type: 'number' },
              deltaY: { type: 'number' },
              url: { type: 'string', description: 'action="navigate" 目标 http(s) 地址' },
              openNewTab: { type: 'boolean', description: 'navigate 时是否新开后台标签页（默认 false）' },
              waitMs: { type: 'integer', minimum: 0, maximum: 10000, description: '操作后等待渲染毫秒数（默认 250）' },
              timeoutMs: { type: 'integer', minimum: 500, maximum: 30000, description: 'wait_for 超时毫秒数（默认 8000）' },
            },
          },
        },
        {
          name: 'browser_eval',
          packId: 'browser',
          readOnly: false,
          compactSignature: 'browser_eval({expression, tabId?, urlMatch?, awaitPromise?})',
          description: '在目标网页上下文执行受控 JS 调试表达式并返回序列化结果（始终需用户审批）',
          keywords: ['eval', 'javascript', 'js', 'debug', 'script', '调试', '脚本', '执行'],
          inputSchema: {
            type: 'object',
            required: ['expression'],
            properties: {
              expression: { type: 'string', description: '待求值的 JS 表达式或 IIFE' },
              tabId: { type: 'integer' },
              urlMatch: { type: 'string' },
              awaitPromise: { type: 'boolean', description: '是否 await Promise 返回值（默认 true）' },
            },
          },
        },
      ],
    }
  : null;

export interface ActiveCapabilityPackOptions {
  readonly enableFlowTools?: boolean;
  readonly enableBrowserTools?: boolean;
}

/**
 * Returns all enabled deferred built-in capability packs for progressive `tool_lookup` discovery.
 * Add future built-in integrations here so Round-1 prompt stays tiny regardless of capability count.
 */
export function getActiveBuiltinCapabilityPacks(
  options: ActiveCapabilityPackOptions = {},
): BuiltinCapabilityPack[] {
  const packs: BuiltinCapabilityPack[] = [];
  const enableFlow = COMPILE_INCLUDE_FLOW_CODE && (options.enableFlowTools ?? COMPILE_ENABLE_FLOW);
  const enableBrowser =
    COMPILE_INCLUDE_FLOW_CODE &&
    (options.enableBrowserTools ?? (enableFlow && isActiveBrowserControlEnabled()));
  if (enableFlow && GOOGLE_FLOW_CAPABILITY_PACK) {
    packs.push(GOOGLE_FLOW_CAPABILITY_PACK);
  }
  if (enableBrowser && BROWSER_CONTROL_CAPABILITY_PACK) {
    packs.push(BROWSER_CONTROL_CAPABILITY_PACK);
  }
  return packs;
}

/**
 * Builds the ultra-compact Round-1 capability index (just 2 lines regardless of how many packs are registered).
 * Detailed tool signatures, JSON schemas, and domain guardrails are fetched on demand via `tool_lookup` / `get_tool_schema`.
 */
export function buildDeferredCapabilitiesPromptSection(
  packs: readonly BuiltinCapabilityPack[],
  options: { readOnlyOnly?: boolean } = {},
): string[] {
  if (packs.length === 0) return [];
  const summaryList = packs.map((p) => `${p.packId}（${p.summary}）`).join(' | ');
  const hasBrowser = packs.some((p) => p.packId === 'browser');
  const hasFlow = packs.some((p) => p.packId === 'google_flow');
  if (options.readOnlyOnly) {
    const scopeText =
      hasBrowser && hasFlow
        ? '如网页截图/读取 DOM 内容，或检查 Google Flow 浏览器标签页、登录态、积分或项目状态'
        : hasBrowser
          ? '如网页截图、列举标签页或读取页面 DOM 内容与控制台报错'
          : '如检查 Google Flow 浏览器标签页、登录态、积分或项目状态';
    const examplesText =
      hasBrowser && hasFlow
        ? 'browser_screenshot / browser_read_page / flow_inspect / flow_get_status'
        : hasBrowser
          ? 'browser_list_tabs / browser_screenshot / browser_read_page'
          : 'flow_inspect / flow_get_status';
    return [
      '[按需扩展能力目录（先 tool_lookup 检索，再调用）]',
      `- 内置能力包：${summaryList}`,
      `- 涉及上述专项能力只读巡检（${scopeText}）时，先调用 tool_lookup({query:"..."}) 获取对应工具（如 ${examplesText}）与规范（1ms 返回），切勿在未调 tool_lookup 前断言缺少该能力，严禁扫描本机其他磁盘目录。`,
    ];
  }
  const scopeText =
    hasBrowser && hasFlow
      ? '如网页截图/读取页面内容/操控浏览器标签页，或检查 Google Flow 浏览器标签页/登录态/积分、FlowStudio 制片或生图/生视频等'
      : hasBrowser
        ? '如网页截图、读取页面 DOM 内容/报错或操控浏览器标签页等'
        : '如检查 Google Flow 浏览器标签页/登录态/积分、FlowStudio 制片或生图/生视频等';
  const examplesText =
    hasBrowser && hasFlow
      ? 'browser_screenshot / browser_read_page / browser_act / flow_inspect 等'
      : hasBrowser
        ? 'browser_list_tabs / browser_screenshot / browser_read_page / browser_act 等'
        : 'flow_inspect / flow_init_project / flow_batch_run / flow_get_status 等';
  return [
    '[按需扩展能力目录（先 tool_lookup 检索，再调用）]',
    `- 内置能力包：${summaryList}`,
    `- 涉及上述专项能力（${scopeText}）时，首轮必须先调用 tool_lookup({query:"..."}) 获取对应工具清单（如 ${examplesText}）、参数与执行规范（需完整字段时再调 get_tool_schema），切勿在未调 tool_lookup 前断言无可用工具，严禁直接用 run_command 跨盘搜本地素材或用本地脚本/FFmpeg 替代专项能力。`,
  ];
}
