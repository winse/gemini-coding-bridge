import { COMPILE_ENABLE_FLOW, COMPILE_INCLUDE_FLOW_CODE } from '../platform/build-config';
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

export interface ActiveCapabilityPackOptions {
  readonly enableFlowTools?: boolean;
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
  if (enableFlow && GOOGLE_FLOW_CAPABILITY_PACK) {
    packs.push(GOOGLE_FLOW_CAPABILITY_PACK);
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
  if (options.readOnlyOnly) {
    return [
      '[按需扩展能力目录（先 tool_lookup 检索，再调用）]',
      `- 内置能力包：${summaryList}`,
      '- 涉及上述专项能力只读巡检（如检查 Google Flow 浏览器标签页、登录态、积分或项目状态）时，先调用 tool_lookup({query:"..."}) 获取对应工具（如 flow_inspect / flow_get_status）与规范（1ms 返回），切勿在未调 tool_lookup 前断言缺少该能力，严禁扫描本机其他磁盘目录。',
    ];
  }
  return [
    '[按需扩展能力目录（先 tool_lookup 检索，再调用）]',
    `- 内置能力包：${summaryList}`,
    '- 涉及上述专项能力（如检查 Google Flow 浏览器标签页/登录态/积分、FlowStudio 制片或生图/生视频等）时，首轮必须先调用 tool_lookup({query:"..."}) 获取对应工具清单（如 flow_inspect / flow_get_status 等）、参数与执行规范（需完整字段时再调 get_tool_schema），切勿在未调 tool_lookup 前断言无可用工具，严禁直接用 run_command 跨盘搜本地素材或用本地脚本/FFmpeg 替代专项能力。',
  ];
}
