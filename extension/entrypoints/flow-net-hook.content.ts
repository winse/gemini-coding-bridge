import { defineContentScript } from 'wxt/sandbox';
import {
  COMPILE_ENABLE_FLOW,
  FLOW_MATCH_PATTERNS,
} from '../src/platform/build-config';
import {
  FLOW_NET_HANDSHAKE_EVENT,
  FLOW_NET_MESSAGE_SOURCE,
  FlowNetHookEvent,
  FlowNetHookEventKind,
  FlowNetPostMessageEnvelope,
} from '../src/adapter/flow/types';

const FLOW_RPC_PATH_RE =
  /\/fx\/api\/|batchexecute|aisandbox|flowMedia|video:generate|image:generate|v1beta\/models|flow\.google\.com|labs\.google/i;

const MAX_INSPECTED_RESPONSE_BYTES = 2 * 1024 * 1024;

function isFlowRpcEndpoint(rawUrl: string, pageOrigin: string): boolean {
  if (!rawUrl) return false;
  try {
    const resolved = new URL(rawUrl, pageOrigin);
    if (
      resolved.origin !== pageOrigin &&
      resolved.hostname !== 'flow.google.com' &&
      resolved.hostname !== 'labs.google' &&
      !resolved.hostname.endsWith('.googleapis.com') &&
      !resolved.hostname.endsWith('.google.com')
    ) {
      return false;
    }
    return FLOW_RPC_PATH_RE.test(`${resolved.hostname}${resolved.pathname}${resolved.search}`);
  } catch {
    return FLOW_RPC_PATH_RE.test(rawUrl);
  }
}

/**
 * Normalizes Google `batchexecute` double-JSON-escaped payloads (`\"`, `\/`, `\u0026`, `\u003d`, `\u002f`)
 * so signed GCS media URLs and nested asset IDs are extracted cleanly without truncating query strings.
 */
function normalizeRpcBodyForInspection(rawBody: string): string {
  if (!rawBody.includes('\\')) {
    return rawBody;
  }
  return rawBody
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u002f/gi, '/')
    .replace(/\\u003f/gi, '?')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"');
}

export function classifyFlowRpcPayload(
  status: number,
  endpoint: string,
  bodyText: string,
): FlowNetHookEvent | null {
  const now = Date.now();
  const normalizedBody = normalizeRpcBodyForInspection(bodyText);
  if (status === 429) {
    return {
      kind: 'rate_limited',
      status,
      endpoint,
      errorDetail: 'HTTP 429 Too Many Requests',
      timestampMs: now,
    };
  }
  if (status === 401 || status === 403) {
    if (/INSUFFICIENT_CREDITS|QUOTA_EXCEEDED|RESOURCE_EXHAUSTED/i.test(normalizedBody)) {
      return {
        kind: 'quota_exhausted',
        status,
        endpoint,
        errorDetail: 'Flow AI credits or quota exhausted',
        timestampMs: now,
      };
    }
    return {
      kind: 'auth_expired',
      status,
      endpoint,
      errorDetail: `HTTP ${status} authentication/authorization rejected`,
      timestampMs: now,
    };
  }

  if (/RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|TOO_MANY_REQUESTS/i.test(normalizedBody)) {
    const isQuota = /INSUFFICIENT_CREDITS|CREDIT_BALANCE|QUOTA_EXCEEDED/i.test(normalizedBody);
    return {
      kind: isQuota ? 'quota_exhausted' : 'rate_limited',
      status,
      endpoint,
      errorDetail: isQuota
        ? 'Flow RPC payload reported quota/credits exhausted'
        : 'Flow RPC payload reported rate limit exceeded',
      timestampMs: now,
    };
  }

  if (status < 200 || status >= 300 || !normalizedBody) {
    return null;
  }

  const mediaUrls: string[] = [];
  const urlMatches = normalizedBody.matchAll(
    /https:\/\/(?:storage\.googleapis\.com|lh\d+\.googleusercontent\.com|aisandbox-[a-z0-9-]+\.googleapis\.com)\/[^\s"'\\<>]+/gi,
  );
  for (const m of urlMatches) {
    if (m[0] && !mediaUrls.includes(m[0])) {
      mediaUrls.push(m[0]);
    }
  }

  const inProjectAssetIds: string[] = [];
  const assetMatches = normalizedBody.matchAll(/"(?:assetId|mediaGenerationId|mediaKey)"\s*:\s*"([A-Za-z0-9_-]{6,128})"/g);
  for (const m of assetMatches) {
    if (m[1] && !inProjectAssetIds.includes(m[1])) {
      inProjectAssetIds.push(m[1]);
    }
  }

  let rpcBatchId: string | undefined;
  const batchMatch = normalizedBody.match(/"(?:batchId|operationName|jobId|taskId)"\s*:\s*"([A-Za-z0-9_/-]{6,160})"/);
  if (batchMatch?.[1]) {
    rpcBatchId = batchMatch[1];
  }

  let creditsRemaining: number | undefined;
  const creditMatch = normalizedBody.match(/"(?:remainingCredits|creditsRemaining)"\s*:\s*(\d+)/);
  if (creditMatch?.[1]) {
    creditsRemaining = Number(creditMatch[1]);
  }

  if (mediaUrls.length === 0 && inProjectAssetIds.length === 0 && !rpcBatchId && creditsRemaining === undefined) {
    return null;
  }

  const kind: FlowNetHookEventKind =
    mediaUrls.length > 0 || inProjectAssetIds.length > 0
      ? 'generation_completed'
      : 'rpc_submitted';

  return {
    kind,
    status,
    endpoint,
    ...(rpcBatchId ? { rpcBatchId } : {}),
    ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
    ...(inProjectAssetIds.length > 0 ? { inProjectAssetIds } : {}),
    ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
    timestampMs: now,
  };
}

/**
 * Installs a strictly READ-ONLY passive observer around `window.fetch` and `XMLHttpRequest`
 * in the page's MAIN world. Never alters outgoing headers, cookies, URLs, or payloads.
 */
export function installFlowReadOnlyNetworkHook(win: Window & typeof globalThis): () => void {
  let activeNonce: string | null = null;

  const onHandshake = (evt: Event): void => {
    const custom = evt as CustomEvent<{ nonce?: unknown }>;
    const candidate = custom.detail?.nonce;
    if (typeof candidate === 'string' && /^[0-9a-f]{32}$/i.test(candidate)) {
      // Lock to the first valid Isolated-World handshake nonce for this document lifecycle.
      if (!activeNonce) {
        activeNonce = candidate;
      }
    }
  };
  win.addEventListener(FLOW_NET_HANDSHAKE_EVENT, onHandshake);

  const emitToIsolatedWorld = (payload: FlowNetHookEvent): void => {
    if (!activeNonce) return;
    const envelope: FlowNetPostMessageEnvelope = {
      source: FLOW_NET_MESSAGE_SOURCE,
      nonce: activeNonce,
      payload,
    };
    try {
      const targetOrigin = win.location?.origin && win.location.origin !== 'null' ? win.location.origin : '*';
      win.postMessage(envelope, targetOrigin);
    } catch {
      // Never disrupt host page execution
    }
  };

  const origFetch = win.fetch?.bind(win);
  if (typeof origFetch === 'function') {
    win.fetch = async function gcbFlowReadOnlyFetchObserver(
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> {
      // Pass exact untouched arguments straight through to native fetch
      const response = await origFetch(input, init);
      try {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input?.url ?? '';
        if (isFlowRpcEndpoint(rawUrl, win.location.origin)) {
          const status = response.status;
          if (status === 429 || status === 401 || status === 403) {
            const cloned = response.clone();
            void cloned
              .text()
              .then((txt) => {
                const ev = classifyFlowRpcPayload(
                  status,
                  rawUrl,
                  txt.slice(0, MAX_INSPECTED_RESPONSE_BYTES),
                );
                if (ev) emitToIsolatedWorld(ev);
              })
              .catch(() => {
                const ev = classifyFlowRpcPayload(status, rawUrl, '');
                if (ev) emitToIsolatedWorld(ev);
              });
          } else {
            const ct = (response.headers.get('content-type') ?? '').toLowerCase();
            const lenHeader = Number(response.headers.get('content-length') ?? '0');
            if (
              (ct.includes('json') || ct.includes('text/plain') || ct.includes('batchexecute') || !ct) &&
              (!Number.isFinite(lenHeader) || lenHeader <= MAX_INSPECTED_RESPONSE_BYTES)
            ) {
              const cloned = response.clone();
              void cloned
                .text()
                .then((txt) => {
                  if (txt.length > MAX_INSPECTED_RESPONSE_BYTES) return;
                  const ev = classifyFlowRpcPayload(status, rawUrl, txt);
                  if (ev) emitToIsolatedWorld(ev);
                })
                .catch(() => undefined);
            }
          }
        }
      } catch {
        // Passive observer must never throw into host page caller
      }
      return response;
    };
  }

  const OrigXhr = win.XMLHttpRequest;
  const origOpen = OrigXhr?.prototype?.open;
  const origSend = OrigXhr?.prototype?.send;
  const xhrEndpointMap = new WeakMap<XMLHttpRequest, string>();

  if (OrigXhr && typeof origOpen === 'function' && typeof origSend === 'function') {
    OrigXhr.prototype.open = function gcbFlowXhrOpenObserver(
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ): void {
      try {
        xhrEndpointMap.set(this, typeof url === 'string' ? url : url.toString());
      } catch {
        // ignore
      }
      return (origOpen as (...args: unknown[]) => void).apply(this, [method, url, ...rest]);
    };

    OrigXhr.prototype.send = function gcbFlowXhrSendObserver(
      body?: Document | XMLHttpRequestBodyInit | null,
    ): void {
      try {
        const rawUrl = xhrEndpointMap.get(this) ?? '';
        if (isFlowRpcEndpoint(rawUrl, win.location.origin)) {
          this.addEventListener('loadend', () => {
            try {
              const status = this.status;
              if (!status) return;
              const respText =
                this.responseType === '' || this.responseType === 'text'
                  ? (this.responseText ?? '').slice(0, MAX_INSPECTED_RESPONSE_BYTES)
                  : '';
              const ev = classifyFlowRpcPayload(status, rawUrl, respText);
              if (ev) emitToIsolatedWorld(ev);
            } catch {
              // ignore
            }
          });
        }
      } catch {
        // ignore
      }
      return origSend.call(this, body);
    };
  }

  return () => {
    win.removeEventListener(FLOW_NET_HANDSHAKE_EVENT, onHandshake);
    if (typeof origFetch === 'function') {
      win.fetch = origFetch;
    }
    if (OrigXhr && typeof origOpen === 'function' && typeof origSend === 'function') {
      OrigXhr.prototype.open = origOpen;
      OrigXhr.prototype.send = origSend;
    }
  };
}

export default defineContentScript({
  exclude: COMPILE_ENABLE_FLOW ? [] : ['chrome'],
  matches: [...FLOW_MATCH_PATTERNS],
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: false,

  main() {
    if (!COMPILE_ENABLE_FLOW) return;
    if (window.top !== window) return;
    // Background keep-alive shim is owned by `keepalive.content.ts`; keep this MAIN script purely read-only RPC observation.
    installFlowReadOnlyNetworkHook(window);
  },
});
