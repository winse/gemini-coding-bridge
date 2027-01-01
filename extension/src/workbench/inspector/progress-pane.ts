import {
  APPROVAL_POLICY_OPTIONS,
  getApprovalPolicyMeta,
} from '../../approval/policy-view';
import { OutputFilterSnapshot } from '../../native/client';
import { COMPILE_ENABLE_FLOW } from '../../platform/build-config';
import {
  DEFAULT_WEB_MODEL_PLATFORM,
  listPlatformDescriptors,
} from '../../platform/registry';
import { TurnFeedbackModel } from '../../sidepanel/feedback-model';
import {
  ApprovalPolicy,
  FollowUpBehavior,
  normalizeWorkbenchModeScope,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../../storage/preferences';
import { el } from './dom-helpers';

export interface ProgressSettingsInspectorPaneContext {
  followUpBehavior: FollowUpBehavior;
  currentApprovalPolicy: ApprovalPolicy;
  workbenchModeScope: WorkbenchModeScope | undefined;
  showInPageMinimizeButton?: boolean;
  showSidebarAccountEmail?: boolean;
  browserControlEnabled?: boolean;
  compactNativePageHistory: boolean;
  currentPlatformShort: string;
  activeSessionPlatform: WebModelPlatform | undefined;
  bootstrapIncludeLessonDisciplineRule: boolean;
  bootstrapIncludeGlobalLessons: boolean;
  outFilter: OutputFilterSnapshot | null | undefined;
  feedback: Pick<TurnFeedbackModel, 'activityLine' | 'nextActionHint'> | null;
  compactionText: string | null;
  updatePreferences: (patch: {
    followUpBehavior?: FollowUpBehavior;
    workbenchModeScope?: WorkbenchModeScope;
    showInPageMinimizeButton?: boolean;
    showSidebarAccountEmail?: boolean;
    browserControlEnabled?: boolean;
    compactNativePageHistory?: boolean;
    bootstrapIncludeLessonDisciplineRule?: boolean;
    bootstrapIncludeGlobalLessons?: boolean;
  }) => Promise<void>;
  updateOutputFilter?: (patch: {
    enableBuiltinCompactor?: boolean;
    enableRtk?: boolean;
  }) => Promise<void>;
  onSelectApprovalPolicy: (policy: ApprovalPolicy) => void;
  onRequestCompact: () => void;
  canFailover: boolean;
  onFailoverTo: (targetPlatform: WebModelPlatform) => Promise<void> | void;
  openSetupPage: () => Promise<void>;
  openActivityPage: () => Promise<void>;
  showToast: (message: string) => void;
}

export function patchProgressFeedbackInPlace(
  container: HTMLElement,
  feedback: Pick<TurnFeedbackModel, 'activityLine' | 'nextActionHint'> | null,
): boolean {
  const handoffCard = container.querySelector<HTMLElement>(
    '[data-testid="wb-progress-handoff-card"]',
  );
  if (!handoffCard) return false;
  const activityEl = handoffCard.querySelector<HTMLElement>(
    '[data-role="progress-activity-line"]',
  );
  const hintEl = handoffCard.querySelector<HTMLElement>(
    '[data-role="progress-next-action-hint"]',
  );
  if (!activityEl || !hintEl) return false;

  const hasFeedback = Boolean(feedback);
  const nextActivity = feedback?.activityLine ?? '';
  const nextHint = feedback?.nextActionHint ?? '';
  if (activityEl.hidden !== !hasFeedback) activityEl.hidden = !hasFeedback;
  if (activityEl.textContent !== nextActivity) activityEl.textContent = nextActivity;
  if (hintEl.hidden !== !hasFeedback) hintEl.hidden = !hasFeedback;
  if (hintEl.textContent !== nextHint) hintEl.textContent = nextHint;
  return true;
}

export function renderProgressSettingsInspectorPane(
  container: HTMLElement,
  ctx: ProgressSettingsInspectorPaneContext,
): void {
  // Codex-style Composer & Approval Behavior Preferences Card
  const composerPrefCard = el('div', 'wb-fleet-card');
  composerPrefCard.dataset.testid = 'wb-composer-settings-card';
  composerPrefCard.appendChild(el('strong', undefined, '对话与显示习惯'));

  const followRow = el('div', 'wb-pref-row');
  const followInfo = el('div', 'wb-pref-info');
  followInfo.append(
    el('div', 'wb-pref-title', 'AI 正在干活时发新消息'),
    el(
      'div',
      'wb-muted',
      '默认先排队等它做完，还是直接插队补充要求。按 Ctrl+↵ 可临时使用另一种方式。',
    ),
  );
  const followSeg = el('div', 'wb-mode-seg');
  for (const opt of [
    { id: 'queue', label: '排队' },
    { id: 'steer', label: '插队' },
  ] as const) {
    const fb = el(
      'button',
      `wb-mode-btn ${ctx.followUpBehavior === opt.id ? 'active' : ''}`.trim(),
      opt.label,
    ) as HTMLButtonElement;
    fb.type = 'button';
    fb.dataset.testid = `wb-pref-followup-${opt.id}`;
    fb.addEventListener('click', () => {
      void ctx.updatePreferences({ followUpBehavior: opt.id });
    });
    followSeg.appendChild(fb);
  }
  followRow.append(followInfo, followSeg);
  composerPrefCard.appendChild(followRow);

  const policyRow = el('div', 'wb-pref-row');
  const policyInfo = el('div', 'wb-pref-info');
  policyInfo.append(
    el('div', 'wb-pref-title', '操作前确认方式'),
    el('div', 'wb-muted', getApprovalPolicyMeta(ctx.currentApprovalPolicy).description),
  );
  const policySeg = el('div', 'wb-mode-seg');
  for (const opt of APPROVAL_POLICY_OPTIONS) {
    const pb = el(
      'button',
      `wb-mode-btn ${ctx.currentApprovalPolicy === opt.id ? 'active' : ''} ${opt.danger ? 'is-danger' : ''}`.trim(),
      opt.shortLabel,
    ) as HTMLButtonElement;
    pb.type = 'button';
    pb.dataset.testid = `wb-pref-approval-${opt.id}`;
    pb.addEventListener('click', () => ctx.onSelectApprovalPolicy(opt.id));
    policySeg.appendChild(pb);
  }
  policyRow.append(policyInfo, policySeg);
  composerPrefCard.appendChild(policyRow);

  const workbenchModeScope = normalizeWorkbenchModeScope(ctx.workbenchModeScope);
  const wbScopeRow = el('div', 'wb-pref-row');
  const wbScopeInfo = el('div', 'wb-pref-info');
  wbScopeInfo.append(
    el('div', 'wb-pref-title', '工作台布局记忆（全屏 / 分屏 / 收起）'),
    el(
      'div',
      'wb-muted',
      workbenchModeScope === 'shared'
        ? '所有对话共用同一套布局，改一次其余对话同步生效。'
        : '每个对话各自记住展开、分屏或收起状态，互不影响。',
    ),
  );
  const wbScopeSeg = el('div', 'wb-mode-seg');
  for (const opt of [
    { id: 'per_conversation', label: '每个单独记住' },
    { id: 'shared', label: '全部保持一致' },
  ] as const) {
    const sb = el(
      'button',
      `wb-mode-btn ${workbenchModeScope === opt.id ? 'active' : ''}`.trim(),
      opt.label,
    ) as HTMLButtonElement;
    sb.type = 'button';
    sb.dataset.testid = `wb-pref-workbench-scope-${opt.id}`;
    sb.addEventListener('click', () => {
      void ctx
        .updatePreferences({ workbenchModeScope: opt.id })
        .then(() =>
          ctx.showToast(
            opt.id === 'shared'
              ? '工作台布局已切换为：所有对话保持一致。'
              : '工作台布局已切换为：每个对话单独记住。',
          ),
        )
        .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
    });
    wbScopeSeg.appendChild(sb);
  }
  wbScopeRow.append(wbScopeInfo, wbScopeSeg);
  composerPrefCard.appendChild(wbScopeRow);

  const minimizeButtonRow = el('label', 'wb-pref-row');
  minimizeButtonRow.style.cursor = 'pointer';
  const minimizeButtonInfo = el('div', 'wb-pref-info');
  minimizeButtonInfo.append(
    el('div', 'wb-pref-title', '显示页内工作台最小化按钮'),
    el('div', 'wb-muted', '关闭后只隐藏按钮，最小化功能仍可通过 Alt+Shift+F 快捷键使用。'),
  );
  const minimizeButtonChk = document.createElement('input');
  minimizeButtonChk.type = 'checkbox';
  minimizeButtonChk.checked = ctx.showInPageMinimizeButton === true;
  minimizeButtonChk.dataset.testid = 'wb-toggle-inpage-minimize-button';
  minimizeButtonChk.addEventListener('change', () => {
    void ctx
      .updatePreferences({ showInPageMinimizeButton: minimizeButtonChk.checked })
      .then(() =>
        ctx.showToast(
          minimizeButtonChk.checked
            ? '已显示页内工作台最小化按钮。'
            : '已隐藏最小化按钮，Alt+Shift+F 快捷键仍可用。',
        ),
      )
      .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
  });
  minimizeButtonRow.append(minimizeButtonInfo, minimizeButtonChk);
  composerPrefCard.appendChild(minimizeButtonRow);

  const sidebarEmailRow = el('label', 'wb-pref-row');
  sidebarEmailRow.style.cursor = 'pointer';
  const sidebarEmailInfo = el('div', 'wb-pref-info');
  sidebarEmailInfo.append(
    el('div', 'wb-pref-title', '显示左侧栏底部用户邮箱'),
    el('div', 'wb-muted', '默认隐藏以保护截屏或录屏时的账号隐私，开启后在左侧列表底部展示当前账号邮箱。'),
  );
  const sidebarEmailChk = document.createElement('input');
  sidebarEmailChk.type = 'checkbox';
  sidebarEmailChk.checked = ctx.showSidebarAccountEmail === true;
  sidebarEmailChk.dataset.testid = 'wb-toggle-sidebar-account-email';
  sidebarEmailChk.addEventListener('change', () => {
    void ctx
      .updatePreferences({ showSidebarAccountEmail: sidebarEmailChk.checked })
      .then(() =>
        ctx.showToast(
          sidebarEmailChk.checked
            ? '已开启：在左侧栏底部显示当前账号邮箱。'
            : '已隐藏左侧栏底部用户邮箱以保护隐私。',
        ),
      )
      .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
  });
  sidebarEmailRow.append(sidebarEmailInfo, sidebarEmailChk);
  composerPrefCard.appendChild(sidebarEmailRow);

  if (COMPILE_ENABLE_FLOW) {
    const browserCtrlRow = el('label', 'wb-pref-row');
    browserCtrlRow.style.cursor = 'pointer';
    const browserCtrlInfo = el('div', 'wb-pref-info');
    browserCtrlInfo.append(
      el('div', 'wb-pref-title', '允许 AI 调试与操控其他网页（CDP）'),
      el(
        'div',
        'wb-muted',
        '默认关闭以保护跨标签页隐私；仅在需要让 AI 截图、读取或驱动其他网页时手动开启（不影响 Google Flow）。',
      ),
    );
    const browserCtrlChk = document.createElement('input');
    browserCtrlChk.type = 'checkbox';
    browserCtrlChk.checked = ctx.browserControlEnabled === true;
    browserCtrlChk.dataset.testid = 'wb-toggle-browser-control-enabled';
    browserCtrlChk.addEventListener('change', () => {
      void ctx
        .updatePreferences({ browserControlEnabled: browserCtrlChk.checked })
        .then(() =>
          ctx.showToast(
            browserCtrlChk.checked
              ? '已开启浏览器网页调试与操控（CDP，新对话生效）。'
              : '已关闭浏览器网页调试与操控（CDP，不影响 Google Flow）。',
          ),
        )
        .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
    });
    browserCtrlRow.append(browserCtrlInfo, browserCtrlChk);
    composerPrefCard.appendChild(browserCtrlRow);
  }

  const compactNativePageHistory = ctx.compactNativePageHistory;
  const nativeDisplayRow = el('div', 'wb-pref-row');
  const nativeDisplayInfo = el('div', 'wb-pref-info');
  nativeDisplayInfo.append(
    el('div', 'wb-pref-title', `${ctx.currentPlatformShort} 原生页面显示`),
    el(
      'div',
      'wb-muted',
      compactNativePageHistory
        ? '已开启精简折叠：自动把历史工具记录折叠成小标签，页面更清爽。'
        : `已关闭折叠：保持 ${ctx.currentPlatformShort} 原始页面显示效果，不做折叠处理。`,
    ),
  );
  const nativeDisplaySeg = el('div', 'wb-mode-seg');
  for (const opt of [
    { enabled: true, id: 'on', label: '精简折叠' },
    { enabled: false, id: 'off', label: '保持原样' },
  ] as const) {
    const nb = el(
      'button',
      `wb-mode-btn ${compactNativePageHistory === opt.enabled ? 'active' : ''}`.trim(),
      opt.label,
    ) as HTMLButtonElement;
    nb.type = 'button';
    nb.dataset.testid = `wb-pref-native-compact-${opt.id}`;
    nb.addEventListener('click', () => {
      void ctx
        .updatePreferences({ compactNativePageHistory: opt.enabled })
        .then(() =>
          ctx.showToast(
            opt.enabled
              ? `已开启 ${ctx.currentPlatformShort} 原生页面精简折叠。`
              : `已关闭折叠，恢复 ${ctx.currentPlatformShort} 原始页面显示效果。`,
          ),
        )
        .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
    });
    nativeDisplaySeg.appendChild(nb);
  }
  nativeDisplayRow.append(nativeDisplayInfo, nativeDisplaySeg);
  composerPrefCard.appendChild(nativeDisplayRow);
  container.appendChild(composerPrefCard);

  // Agent Lessons & Protocol Discipline Rule Card
  const lessonPrefCard = el('div', 'wb-fleet-card');
  lessonPrefCard.dataset.testid = 'wb-lessons-settings-card';
  lessonPrefCard.appendChild(el('strong', undefined, '自动记录排错经验'));

  const lessonRuleLabel = el('label', 'wb-subagent-row-title-wrap');
  lessonRuleLabel.style.cursor = 'pointer';
  const lessonRuleChk = document.createElement('input');
  lessonRuleChk.type = 'checkbox';
  lessonRuleChk.dataset.testid = 'wb-toggle-lesson-discipline';
  lessonRuleChk.checked = ctx.bootstrapIncludeLessonDisciplineRule;
  lessonRuleChk.addEventListener('change', () => {
    void ctx
      .updatePreferences({ bootstrapIncludeLessonDisciplineRule: lessonRuleChk.checked })
      .then(() =>
        ctx.showToast(
          lessonRuleChk.checked
            ? '已开启：排错后提醒 AI 记录经验（新对话生效）。'
            : '已关闭排错经验提醒。',
        ),
      )
      .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
  });
  lessonRuleLabel.append(
    lessonRuleChk,
    el('span', undefined, '解决报错后提醒 AI 记录经验（下次遇到同类问题自动避坑）'),
  );
  lessonPrefCard.appendChild(lessonRuleLabel);

  const globalLessonsLabel = el('label', 'wb-subagent-row-title-wrap');
  globalLessonsLabel.style.cursor = 'pointer';
  const globalLessonsChk = document.createElement('input');
  globalLessonsChk.type = 'checkbox';
  globalLessonsChk.dataset.testid = 'wb-toggle-global-lessons';
  globalLessonsChk.checked = ctx.bootstrapIncludeGlobalLessons;
  globalLessonsChk.addEventListener('change', () => {
    void ctx
      .updatePreferences({ bootstrapIncludeGlobalLessons: globalLessonsChk.checked })
      .then(() =>
        ctx.showToast(
          globalLessonsChk.checked
            ? '已开启：新对话自动带上个人经验库。'
            : '已关闭自动带上个人经验库。',
        ),
      )
      .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
  });
  globalLessonsLabel.append(
    globalLessonsChk,
    el('span', undefined, '新对话自动带上个人经验库（~/.gcb/lessons/AGENTS.md）'),
  );
  lessonPrefCard.appendChild(globalLessonsLabel);

  lessonPrefCard.appendChild(
    el(
      'div',
      'wb-muted',
      '开启后，即使你还没建过经验笔记，AI 也会在帮你修好棘手问题后主动建议记下来。',
    ),
  );
  container.appendChild(lessonPrefCard);

  // V5 Output Compaction & RTK Governance Card
  const filterCard = el('div', 'wb-fleet-card');
  filterCard.dataset.testid = 'wb-output-filter-card';
  filterCard.appendChild(el('strong', undefined, '自动精简冗长日志（省流量、防卡顿）'));

  const builtinEnabled = ctx.outFilter?.enableBuiltinCompactor ?? true;
  const rtkEnabled = ctx.outFilter?.enableRtk ?? true;
  const rtkAvailable = ctx.outFilter?.rtk.available ?? false;

  const builtinLabel = el('label', 'wb-subagent-row-title-wrap');
  builtinLabel.style.cursor = 'pointer';
  const builtinChk = document.createElement('input');
  builtinChk.type = 'checkbox';
  builtinChk.dataset.testid = 'wb-toggle-builtin-compactor';
  builtinChk.checked = builtinEnabled;
  builtinChk.disabled = !ctx.updateOutputFilter;
  builtinChk.addEventListener('change', () => {
    void ctx
      .updateOutputFilter?.({ enableBuiltinCompactor: builtinChk.checked })
      .then(() =>
        ctx.showToast(builtinChk.checked ? '已开启日志自动精简。' : '已关闭日志自动精简。'),
      )
      .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
  });
  builtinLabel.append(
    builtinChk,
    el(
      'span',
      undefined,
      '自动折叠刷屏日志（清理乱码和重复成功提示，完整日志仍保留在本地 .gcb/logs）',
    ),
  );
  filterCard.appendChild(builtinLabel);

  const rtkLabel = el('label', 'wb-subagent-row-title-wrap');
  rtkLabel.style.cursor = 'pointer';
  const rtkChk = document.createElement('input');
  rtkChk.type = 'checkbox';
  rtkChk.dataset.testid = 'wb-toggle-rtk';
  rtkChk.checked = rtkEnabled;
  rtkChk.disabled = !ctx.updateOutputFilter;
  rtkChk.addEventListener('change', () => {
    void ctx
      .updateOutputFilter?.({ enableRtk: rtkChk.checked })
      .then(() =>
        ctx.showToast(rtkChk.checked ? '已开启本机 RTK 输出压缩。' : '已关闭本机 RTK 输出压缩。'),
      )
      .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
  });
  rtkLabel.append(
    rtkChk,
    el('span', undefined, '使用本机 RTK 工具进一步压缩命令输出（仅限安全的查看和测试命令）'),
  );
  filterCard.appendChild(rtkLabel);

  filterCard.appendChild(
    el(
      'div',
      'wb-muted',
      rtkAvailable
        ? `● 已检测到本机 RTK (${ctx.outFilter?.rtk.version || ctx.outFilter?.rtk.binaryPath || 'rtk'})`
        : '○ 未安装本机 RTK（不用担心，内置日志精简已自动生效）',
    ),
  );
  container.appendChild(filterCard);

  // Session Progress & Dual-Platform Hot-Standby Handoff Card
  const handoffCard = el('div', 'wb-fleet-card');
  handoffCard.dataset.testid = 'wb-progress-handoff-card';
  handoffCard.appendChild(el('strong', undefined, '当前进度与切换平台'));
  const activityLineEl = el('div', 'wb-muted', ctx.feedback?.activityLine ?? '');
  activityLineEl.dataset.role = 'progress-activity-line';
  activityLineEl.hidden = !ctx.feedback;
  const nextActionHintEl = el('div', 'wb-muted', ctx.feedback?.nextActionHint ?? '');
  nextActionHintEl.dataset.role = 'progress-next-action-hint';
  nextActionHintEl.hidden = !ctx.feedback;
  handoffCard.append(activityLineEl, nextActionHintEl);

  const handoffActions = el('div', 'wb-composer-left');
  handoffActions.style.flexWrap = 'wrap';
  const compactBtn = el('button', 'wb-btn wb-btn-primary', '整理当前进度，方便新开对话继续');
  compactBtn.type = 'button';
  compactBtn.addEventListener('click', () => {
    ctx.onRequestCompact();
  });
  handoffActions.appendChild(compactBtn);

  if (ctx.canFailover) {
    const curPlat = ctx.activeSessionPlatform ?? DEFAULT_WEB_MODEL_PLATFORM;
    const altDesc = listPlatformDescriptors().find((d) => d.id !== curPlat) ?? null;
    if (altDesc) {
      const migrateBtn = el('button', 'wb-btn', `带着进度切换到 ${altDesc.displayName} →`);
      migrateBtn.type = 'button';
      migrateBtn.dataset.testid = 'wb-progress-failover-btn';
      migrateBtn.addEventListener('click', () => {
        void ctx.onFailoverTo(altDesc.id);
      });
      handoffActions.appendChild(migrateBtn);
    }
  }

  handoffCard.appendChild(handoffActions);
  if (ctx.compactionText) {
    handoffCard.appendChild(el('pre', 'wb-pre', ctx.compactionText));
  }
  container.appendChild(handoffCard);

  // System Setup & Activity Audit Console Card
  const toolsCard = el('div', 'wb-fleet-card');
  toolsCard.dataset.testid = 'wb-system-tools-card';
  toolsCard.appendChild(el('strong', undefined, '更多设置与操作记录'));
  toolsCard.appendChild(
    el(
      'div',
      'wb-muted',
      '打开完整设置页管理本地助手和代码文件夹，或查看历史操作与代码修改记录。',
    ),
  );
  const toolsActions = el('div', 'wb-row');
  const setupNavBtn = el('button', 'wb-btn wb-btn-highlight', '完整设置页 ↗');
  setupNavBtn.type = 'button';
  setupNavBtn.dataset.testid = 'wb-btn-open-setup';
  setupNavBtn.addEventListener('click', () => void ctx.openSetupPage());
  const actNavBtn = el('button', 'wb-btn', '操作记录 ↗');
  actNavBtn.type = 'button';
  actNavBtn.dataset.testid = 'wb-btn-open-activity';
  actNavBtn.addEventListener('click', () => void ctx.openActivityPage());
  toolsActions.append(setupNavBtn, actNavBtn);
  toolsCard.appendChild(toolsActions);
  container.appendChild(toolsCard);
}
