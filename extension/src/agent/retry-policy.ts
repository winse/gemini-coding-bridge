/**
 * Codex-inspired stream idle timeout, error retryability classification, server-directed
 * Retry-After parsing, and capped exponential backoff with jitter.
 *
 * Mirrors upstream `openai/codex` engineering practices:
 * - `codex-rs/model-provider-info/src/lib.rs`: `DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000`,
 *   `DEFAULT_REQUEST_MAX_RETRIES = 4`, `MAX_STREAM_MAX_RETRIES = 100`, `MAX_REQUEST_MAX_RETRIES = 100`
 *   (with `DEFAULT_AI_TIMEOUT_MAX_RETRIES = 6` per user requirement: retry 6 times before user confirm).
 * - `codex-rs/async-utils/src/backoff.rs` & `codex-rs/codex-client/src/retry.rs`:
 *   exponential backoff (`2^(attempt - 1)`) with ±10% jitter (`[0.9, 1.1)`), plus a strict
 *   upper delay cap (`DEFAULT_RETRY_MAX_DELAY_MS = 60_000`) to avoid high-attempt overflow.
 * - `codex-rs/protocol/src/error.rs` & `codex-rs/core/src/responses_retry.rs`:
 *   typed retry policy (`never` | `backoff` | `server_directed`), preserving terminal errors
 *   without masking them behind generic idle timeouts, and keeping server `Retry-After` timing
 *   strictly within the configured retry budget without extending `maxRetries`.
 */

import { ConversationSnapshot } from '../adapter/common/types';
import { PLATFORM_BLOCK_KEYWORDS } from '../adapter/common/dom';

/** Default stream idle timeout (Codex `DEFAULT_STREAM_IDLE_TIMEOUT_MS`: 300s / 5 min). */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;
/** Minimum user-configurable preference timeout (30s). */
export const MIN_PREF_AI_TIMEOUT_MS = 30_000;
/** Maximum user-configurable preference timeout (30 min). */
export const MAX_PREF_AI_TIMEOUT_MS = 1_800_000;

/** Default automatic retries on model reply idle timeout before pausing for user confirmation. */
export const DEFAULT_AI_TIMEOUT_MAX_RETRIES = 6;
/** Default automatic retries for transient outbound send failures (Codex `DEFAULT_REQUEST_MAX_RETRIES`). */
export const DEFAULT_REQUEST_MAX_RETRIES = 4;
/** Default consecutive transient poll errors tolerated before pausing/failing `WAIT_AI`. */
export const DEFAULT_POLL_ERROR_MAX_RETRIES = 6;

/** Hard cap for stream/timeout retries (Codex `MAX_STREAM_MAX_RETRIES`). */
export const MAX_STREAM_MAX_RETRIES = 100;
/** Hard cap for request/send retries (Codex `MAX_REQUEST_MAX_RETRIES`). */
export const MAX_REQUEST_MAX_RETRIES = 100;

/** Initial backoff delay for web-model stream/timeout retries (2s -> 4s -> 8s -> 16s -> 32s -> 60s). */
export const DEFAULT_STREAM_RETRY_BASE_DELAY_MS = 2_000;
/** Initial backoff delay for transient outbound DOM send retries (Codex `INITIAL_DELAY_MS = 200`). */
export const DEFAULT_REQUEST_RETRY_BASE_DELAY_MS = 250;
/** Hard upper delay cap matching Codex `MAX_CONNECTION_RETRY_DELAY = 60s`. */
export const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;
/** Maximum server-advised wait before classifying as a terminal cooldown requiring user action. */
export const MAX_SERVER_RETRY_AFTER_MS = 180_000;
/** Delay threshold above which Codex treats a retry wait as long and surfaces timing explicitly. */
export const LONG_RETRY_WAIT_MS = 10_000;

/** Number of initial stuck-`generating` idle timeouts allowed as a passive grace wait before Stop+Retry. */
export const DEFAULT_SOFT_GENERATING_GRACE_RETRIES = 1;

export type RetryPolicyKind = 'never' | 'backoff' | 'server_directed';

export type ClassifiedErrorCategory =
  | 'idle_timeout'
  | 'stream_transient'
  | 'server_overloaded'
  | 'send_transient'
  | 'poll_transient'
  | 'platform_blocked'
  | 'context_window_exceeded'
  | 'auth_required'
  | 'content_policy'
  | 'cooldown_too_long'
  | 'user_rejected'
  | 'session_mismatch'
  | 'terminal_error';

export interface ClassifiedRetryDecision {
  policy: RetryPolicyKind;
  category: ClassifiedErrorCategory;
  reason: string;
  /** Parsed server-directed retry delay in ms when explicitly advertised in an error message. */
  retryAfterMs: number | null;
}

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Optional PRNG returning `[0, 1)` for deterministic tests. */
  randomFn?: () => number;
}

/**
 * Clamp a retry count to `[0, hardCap]` (mirroring Codex `ModelProviderInfo::stream_max_retries()`).
 */
export function clampRetryCount(value: unknown, fallback: number, hardCap: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(hardCap, Math.floor(value)));
}

/**
 * Clamp user preference `aiTimeoutMs` to `[MIN_PREF_AI_TIMEOUT_MS, MAX_PREF_AI_TIMEOUT_MS]`.
 */
export function clampPreferenceAiTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }
  return Math.max(
    MIN_PREF_AI_TIMEOUT_MS,
    Math.min(MAX_PREF_AI_TIMEOUT_MS, Math.round(value)),
  );
}

/**
 * Exponential backoff with ±10% jitter (`[0.9, 1.1)`) and safe upper cap.
 * Attempts 0 and 1 both use `baseDelayMs`, matching Codex `codex-rs/async-utils/src/backoff.rs`.
 * Clamping `base` before jitter prevents `u64` / float overflow at high attempt numbers.
 */
export function computeBackoffDelayMs(attempt: number, opts: BackoffOptions = {}): number {
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? DEFAULT_STREAM_RETRY_BASE_DELAY_MS);
  if (baseDelayMs === 0) return 0;
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS);
  const safeAttempt = Math.max(1, Math.floor(Number.isFinite(attempt) ? attempt : 1));
  const exponent = Math.min(safeAttempt - 1, 30);
  const raw = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  const rand = opts.randomFn ?? Math.random;
  const jitter = 0.9 + Math.max(0, Math.min(0.999999, rand())) * 0.2;
  return Math.min(maxDelayMs, Math.max(0, Math.round(raw * jitter)));
}

/**
 * Parses natural-language or header-style server retry durations (English & Chinese),
 * e.g. `"Please try again in 11.054s"`, `"retry in 2 minutes"`, `"wait 1m 30s"`,
 * `"Retry-After: 45"`, `"请 30 秒后重试"`, `"2 分钟后再试"`.
 * Returns milliseconds, or `null` when no explicit delay hint is present.
 */
export function parseRetryAfterMs(message: string | null | undefined): number | null {
  if (!message) return null;
  const text = message.trim();
  if (!text) return null;

  // Compound English duration: "try again in 1m 30s" / "wait 2h 15m"
  const compoundEn = text.match(
    /(?:try\s+again|retry|wait|available\s+again|back)\s+(?:in|after)\s+(?:(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\s*)?(?:(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\s*)?(?:(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds|ms))?/i,
  );
  if (compoundEn && (compoundEn[1] || compoundEn[2] || compoundEn[3])) {
    const hours = compoundEn[1] ? Number(compoundEn[1]) : 0;
    const mins = compoundEn[2] ? Number(compoundEn[2]) : 0;
    const secsRaw = compoundEn[3] ? Number(compoundEn[3]) : 0;
    const isMs = /\bms\b/i.test(compoundEn[0]) && !hours && !mins;
    const totalMs = isMs ? secsRaw : (hours * 3600 + mins * 60 + secsRaw) * 1000;
    if (Number.isFinite(totalMs) && totalMs > 0) {
      return Math.round(totalMs);
    }
  }

  // Header-style: "Retry-After: 45" (seconds)
  const headerMatch = text.match(/retry[-_\s]after\s*[:=]\s*(\d+(?:\.\d+)?)(?:\s*(ms|s|sec|seconds|m|min|minutes|h|hours))?/i);
  if (headerMatch?.[1]) {
    const val = Number(headerMatch[1]);
    const unit = (headerMatch[2] ?? 's').toLowerCase();
    if (Number.isFinite(val) && val >= 0) {
      if (unit === 'ms') return Math.round(val);
      if (unit.startsWith('m')) return Math.round(val * 60_000);
      if (unit.startsWith('h')) return Math.round(val * 3_600_000);
      return Math.round(val * 1000);
    }
  }

  // Chinese: "30秒后重试" / "请等待 2 分钟" / "1 小时后再试" / "1分30秒后重试"
  const compoundZh = text.match(
    /(?:(\d+(?:\.\d+)?)\s*(?:小时|小時)\s*)?(?:(\d+(?:\.\d+)?)\s*(?:分钟|分鐘|分)\s*)?(?:(\d+(?:\.\d+)?)\s*秒)?\s*(?:后|後)\s*(?:重试|重試|再试|再試|继续|繼續|恢复|恢復)/,
  );
  if (compoundZh && (compoundZh[1] || compoundZh[2] || compoundZh[3])) {
    const hours = compoundZh[1] ? Number(compoundZh[1]) : 0;
    const mins = compoundZh[2] ? Number(compoundZh[2]) : 0;
    const secs = compoundZh[3] ? Number(compoundZh[3]) : 0;
    const totalMs = (hours * 3600 + mins * 60 + secs) * 1000;
    if (Number.isFinite(totalMs) && totalMs > 0) {
      return Math.round(totalMs);
    }
  }

  const waitZh = text.match(
    /(?:请稍等|请等待|等待|稍候|稍等)\s*(\d+(?:\.\d+)?)\s*(毫秒|秒钟|秒|分钟|分鐘|小时|小時)/,
  );
  if (waitZh?.[1] && waitZh[2]) {
    const val = Number(waitZh[1]);
    const unit = waitZh[2];
    if (Number.isFinite(val) && val > 0) {
      if (unit === '毫秒') return Math.round(val);
      if (unit.startsWith('秒')) return Math.round(val * 1000);
      if (unit.startsWith('分')) return Math.round(val * 60_000);
      if (unit.startsWith('小')) return Math.round(val * 3_600_000);
    }
  }

  return null;
}

const CONTEXT_WINDOW_RE =
  /(?:context\s*(?:length|window)|too\s+long|maximum\s+(?:context|token)|exceeds?\s+(?:the\s+)?(?:token|context|input)\s+limit|prompt\s+is\s+too\s+long|消息过长|内容过长|超出.*(?:上下文|长度|字数|token).*限制)/i;

const AUTH_REQUIRED_RE =
  /(?:unauthorized|sign\s+in|log\s+in\s+again|session\s+expired|authentication\s+(?:required|failed)|401\b|403\b|forbidden|请重新登录|登录已过期|身份验证失败|未授权)/i;

const CONTENT_POLICY_RE =
  /(?:content\s+policy|safety\s+(?:policy|settings|filter\s+blocked)|violat(?:ed|es)\s+(?:our\s+)?(?:policy|guidelines|terms)|cyber\s*policy|bio\s*policy|违反.*(?:政策|准则|安全)|安全政策拦截)/i;

const OVERLOAD_OR_TEMP_RATE_RE =
  /(?:too\s+many\s+requests|429\b|server\s+(?:is\s+)?overloaded|capacity\s+unavailable|temporarily\s+unavailable|high\s+demand|busy\s+right\s+now|service\s+unavailable|503\b|502\b|504\b|服务器繁忙|负载过高|服务暂时不可用|请求过于频繁|稍后再试|请稍后重试)/i;

const TRANSIENT_STREAM_ERROR_RE =
  /(?:something\s+went\s+wrong|an\s+error\s+occurred|error\s+generating|response\s+was\s+interrupted|network\s+error|connection\s+(?:lost|reset|closed|failed)|disconnected|timed?\s*out|failed\s+to\s+fetch|internal\s+(?:server\s+)?error|500\b|出了点问题|发生错误|生成(?:失败|中断)|网络(?:异常|中断|错误)|连接(?:断开|失败|超时)|请求超时|请重试)/i;

const PERMANENT_QUOTA_RE =
  /(?:insufficient[_\s]quota|quota\s+exceeded|usage\s+limit\s+reached|spend\s+limit|billing|captcha|recaptcha|verify\s+you\s+are\s+human|unusual\s+traffic|额度已用完|配额已用尽|达到.*上限|验证码|异常流量)/i;

/**
 * Classifies a web-model platform error banner (preventing Codex Issue #43140 error masking,
 * where a terminal upstream error gets overwritten by a generic idle timeout message).
 */
export function classifySnapshotError(
  snap: Pick<ConversationSnapshot, 'platformBlocked' | 'error'>,
  maxServerRetryAfterMs = MAX_SERVER_RETRY_AFTER_MS,
): ClassifiedRetryDecision | null {
  const rawErr = snap.error?.trim() ?? '';
  if (!snap.platformBlocked && !rawErr) {
    return null;
  }

  const retryAfterMs = parseRetryAfterMs(rawErr);

  if (CONTEXT_WINDOW_RE.test(rawErr)) {
    return {
      policy: 'never',
      category: 'context_window_exceeded',
      reason: `上下文超出模型限制：${rawErr}（建议点击「生成 /compact 交接单」压缩上下文后继续）`,
      retryAfterMs: null,
    };
  }

  if (AUTH_REQUIRED_RE.test(rawErr)) {
    return {
      policy: 'never',
      category: 'auth_required',
      reason: `账号登录状态失效或鉴权失败：${rawErr}`,
      retryAfterMs: null,
    };
  }

  if (CONTENT_POLICY_RE.test(rawErr)) {
    return {
      policy: 'never',
      category: 'content_policy',
      reason: `触发平台安全/内容策略限制：${rawErr}`,
      retryAfterMs: null,
    };
  }

  if (retryAfterMs !== null && retryAfterMs > maxServerRetryAfterMs) {
    return {
      policy: 'never',
      category: 'cooldown_too_long',
      reason: `平台限流冷却时间过长 (${formatRetryDelayCompact(retryAfterMs)})：${rawErr}`,
      retryAfterMs,
    };
  }

  if (PERMANENT_QUOTA_RE.test(rawErr)) {
    return {
      policy: 'never',
      category: 'platform_blocked',
      reason: `平台限制 [PLATFORM_BLOCKED]：${rawErr}`,
      retryAfterMs: null,
    };
  }

  // Note: If the banner matched `rate limit` (`platformBlocked=true`) WITHOUT an explicit short
  // server retry hint, keep treating it as terminal `platform_blocked` so existing safety rules hold.
  if (snap.platformBlocked) {
    const lower = rawErr.toLowerCase();
    const isShortTempRateLimit =
      retryAfterMs !== null &&
      retryAfterMs <= maxServerRetryAfterMs &&
      (lower.includes('rate limit') || OVERLOAD_OR_TEMP_RATE_RE.test(rawErr));
    if (isShortTempRateLimit) {
      return {
        policy: 'server_directed',
        category: 'server_overloaded',
        reason: rawErr,
        retryAfterMs,
      };
    }
    const matchedKw = PLATFORM_BLOCK_KEYWORDS.find((kw) => lower.includes(kw));
    return {
      policy: 'never',
      category: 'platform_blocked',
      reason: `平台限制 [PLATFORM_BLOCKED]：${rawErr || matchedKw || 'Platform blocked'}`,
      retryAfterMs: null,
    };
  }

  if (OVERLOAD_OR_TEMP_RATE_RE.test(rawErr)) {
    return {
      policy: retryAfterMs !== null ? 'server_directed' : 'backoff',
      category: 'server_overloaded',
      reason: rawErr,
      retryAfterMs,
    };
  }

  if (TRANSIENT_STREAM_ERROR_RE.test(rawErr)) {
    return {
      policy: retryAfterMs !== null ? 'server_directed' : 'backoff',
      category: 'stream_transient',
      reason: rawErr,
      retryAfterMs,
    };
  }

  // Unknown non-blocking alert text (e.g. minor web toast/notice) does not prevent idle retry,
  // but if it carried a short Retry-After hint, honor it.
  if (retryAfterMs !== null) {
    return {
      policy: 'server_directed',
      category: 'stream_transient',
      reason: rawErr,
      retryAfterMs,
    };
  }

  return null;
}

/**
 * Classifies an outbound `adapter.send()` failure receipt into `never` vs `backoff`
 * (mirroring Codex `codex-client/src/retry.rs` `RetryOn::should_retry`).
 */
export function classifySendFailure(
  error?: { code?: string; message?: string } | null,
): ClassifiedRetryDecision {
  const code = (error?.code ?? 'SEND_ERROR').toUpperCase();
  const message = error?.message?.trim() ?? '请检查输入框草稿或页面状态';

  if (code === 'USER_REJECTED') {
    return {
      policy: 'never',
      category: 'user_rejected',
      reason: message,
      retryAfterMs: null,
    };
  }
  if (code === 'SESSION_MISMATCH') {
    return {
      policy: 'never',
      category: 'session_mismatch',
      reason: message,
      retryAfterMs: null,
    };
  }
  if (code === 'PLATFORM_BLOCKED') {
    return {
      policy: 'never',
      category: 'platform_blocked',
      reason: message,
      retryAfterMs: null,
    };
  }
  if (code === 'SEND_NOT_CONFIRMED' || code === 'TIMEOUT') {
    return {
      policy: 'backoff',
      category: 'send_transient',
      reason: message,
      retryAfterMs: parseRetryAfterMs(message),
    };
  }
  if (
    code === 'INVALID_PROTOCOL' &&
    /(?:send button unavailable|disabled|composer|input not found|cannot locate.*input|prompt input box|receiving end does not exist|message port closed|could not establish connection|timed?\s*out|未就绪|未找到发送按钮|暂不可用)/i.test(
      message,
    )
  ) {
    return {
      policy: 'backoff',
      category: 'send_transient',
      reason: message,
      retryAfterMs: null,
    };
  }

  return {
    policy: 'never',
    category: 'terminal_error',
    reason: message,
    retryAfterMs: null,
  };
}

/**
 * Classifies whether a tab `snapshot()` error is fatal (tab explicitly closed) vs transient
 * (MV3 service worker wakeup / content script hydration / navigation bounce).
 */
export function isFatalTabPollError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:no tab with id|tab was closed|tabs cannot be edited|invalid tab id)/i.test(msg);
}

/**
 * Computes a deterministic streaming progress fingerprint for a snapshot so the idle watchdog
 * only resets when genuine model output / GCB fence / reasoning thoughts progress occurs
 * (preventing stuck `generating: true` spinners from hanging forever).
 */
export function computeStreamActivityFingerprint(
  snap: Pick<
    ConversationSnapshot,
    | 'assistantTurnCount'
    | 'assistantMessageKey'
    | 'text'
    | 'gcbCodeBlocks'
    | 'streamingGcbRaw'
    | 'thinkingTextLength'
    | 'thinkingStatus'
    | 'cloudToolBusy'
  >,
): string {
  const rawLen = snap.streamingGcbRaw?.length ?? 0;
  const gcbLen = snap.gcbCodeBlocks.reduce((acc, b) => acc + b.length, 0);
  const thoughtLen = snap.thinkingTextLength ?? 0;
  const thoughtStatus = (snap.thinkingStatus ?? '').trim();
  const tail = snap.text.length > 0 ? snap.text.slice(-32) : '';
  return [
    snap.assistantTurnCount,
    snap.assistantMessageKey ?? '',
    snap.text.length,
    gcbLen,
    rawLen,
    thoughtLen,
    thoughtStatus,
    snap.cloudToolBusy ? 1 : 0,
    tail,
  ].join('|');
}

export function formatRetryDelayCompact(delayMs: number): string {
  const ms = Math.max(0, Math.round(delayMs));
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return totalSec < 10 && ms % 1000 !== 0
      ? `${totalSec.toFixed(1)} 秒`
      : `${Math.round(totalSec)} 秒`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  if (mins < 60) {
    return remSec > 0 ? `${mins} 分 ${remSec} 秒` : `${mins} 分钟`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs} 小时 ${remMins} 分钟` : `${hrs} 小时`;
}

export interface StreamRetryStepResult {
  shouldRetry: boolean;
  /** Current retry attempt index (`1..maxRetries`) when `shouldRetry` is true; otherwise total retries used. */
  attempt: number;
  maxRetries: number;
  delayMs: number;
  usedServerAdvice: boolean;
  isLongWait: boolean;
}

/**
 * Per-turn stream retry budget tracker (mirrors Codex `ResponsesStreamRetryState`).
 * - Tracks `retries` across the entire sampling wait for a single round (NOT reset by partial
 *   token drips, preventing infinite drip-stall loops).
 * - Resets strictly on: (1) completed turn, (2) new round / task start, or (3) explicit user
 *   confirmation / resume after pause.
 * - Server `Retry-After` advice controls timing WITHOUT extending `maxRetries`.
 */
export class StreamRetryTracker {
  private retries = 0;
  private lastReason: string | null = null;
  private lastRetryAtMs: number | null = null;
  private exhaustedForKey: string | null = null;

  constructor(
    private maxRetries: number = DEFAULT_AI_TIMEOUT_MAX_RETRIES,
    private readonly baseDelayMs: number = DEFAULT_STREAM_RETRY_BASE_DELAY_MS,
    private readonly maxDelayMs: number = DEFAULT_RETRY_MAX_DELAY_MS,
    private readonly randomFn?: () => number,
  ) {
    this.maxRetries = clampRetryCount(
      maxRetries,
      DEFAULT_AI_TIMEOUT_MAX_RETRIES,
      MAX_STREAM_MAX_RETRIES,
    );
  }

  getRetries(): number {
    return this.retries;
  }

  getMaxRetries(): number {
    return this.maxRetries;
  }

  setMaxRetries(next: number): void {
    this.maxRetries = clampRetryCount(
      next,
      DEFAULT_AI_TIMEOUT_MAX_RETRIES,
      MAX_STREAM_MAX_RETRIES,
    );
  }

  getLastReason(): string | null {
    return this.lastReason;
  }

  getLastRetryAtMs(): number | null {
    return this.lastRetryAtMs;
  }

  isExhaustedFor(turnKey: string): boolean {
    return this.exhaustedForKey === turnKey && this.retries >= this.maxRetries;
  }

  reset(): void {
    this.retries = 0;
    this.lastReason = null;
    this.lastRetryAtMs = null;
    this.exhaustedForKey = null;
  }

  /**
   * Restores persisted count when hydrating within the same interrupted turn (clamped to budget).
   */
  restore(retries: number): void {
    this.retries = Math.max(0, Math.min(this.maxRetries, Math.floor(retries || 0)));
  }

  /**
   * Evaluates and consumes 1 retry slot if `retries < maxRetries`.
   * Returns `shouldRetry: false` once all `maxRetries` retries have been exhausted.
   */
  consumeAttempt(opts: {
    turnKey: string;
    reason: string;
    retryAfterMs?: number | null;
    nowMs?: number;
  }): StreamRetryStepResult {
    const now = opts.nowMs ?? Date.now();
    this.lastReason = opts.reason;
    const serverAdvice =
      typeof opts.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0
        ? Math.min(MAX_SERVER_RETRY_AFTER_MS, Math.round(opts.retryAfterMs))
        : null;

    if (this.retries >= this.maxRetries) {
      this.exhaustedForKey = opts.turnKey;
      this.lastRetryAtMs = serverAdvice !== null ? now + serverAdvice : null;
      return {
        shouldRetry: false,
        attempt: this.retries,
        maxRetries: this.maxRetries,
        delayMs: 0,
        usedServerAdvice: false,
        isLongWait: false,
      };
    }

    const nextAttempt = this.retries + 1;
    this.retries = nextAttempt;
    this.exhaustedForKey = null;
    const delayMs =
      serverAdvice !== null
        ? serverAdvice
        : computeBackoffDelayMs(nextAttempt, {
            baseDelayMs: this.baseDelayMs,
            maxDelayMs: this.maxDelayMs,
            randomFn: this.randomFn,
          });
    this.lastRetryAtMs = delayMs > 0 ? now + delayMs : now;
    return {
      shouldRetry: true,
      attempt: nextAttempt,
      maxRetries: this.maxRetries,
      delayMs,
      usedServerAdvice: serverAdvice !== null,
      isLongWait: delayMs >= LONG_RETRY_WAIT_MS,
    };
  }
}
