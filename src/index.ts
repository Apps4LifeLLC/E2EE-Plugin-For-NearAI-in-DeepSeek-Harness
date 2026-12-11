/**
 * dsh-llm-nearai-tee — a small DeepSeek Harness LLM adapter that routes one
 * provider (`nearai-e2ee`) through NEAR AI's verified, end-to-end-encrypted
 * Chat Completions transport.
 *
 * Security boundary (after the streaming change):
 *  - `e2ee: true` is hardcoded; there is no configuration that disables it.
 *  - The SDK verifies Gateway and model TEE attestation before the request is
 *    sent, and refuses Incognito models when E2EE is enabled.
 *  - Text and reasoning deltas are shown live, as requested by the operator.
 *  - Tool calls are buffered and never emitted until `verifyResponse(id)`
 *    succeeds and the receipt says `provider_tee`. A failed verification
 *    latches a profile-wide lockout for subsequent requests.
 *  - No fallback provider, model, or plaintext request path exists.
 *
 * The adapter intentionally has no runtime import from `@deepseek-ai/dsh-llm`:
 * it implements the adapter shape structurally and raises errors carrying the
 * host's `failure`/`code` fields. That keeps the bundle self-contained.
 */

import { InferenceClient } from "@nearai/inference-sdk/node";

const PROVIDER = "nearai-e2ee";
const DISPLAY_NAME = "NEAR AI — Verified Private TEE (E2EE)";
const BASE_URL = "https://cloud-api.near.ai/v1";
const USER_AGENT = "dsh-llm-nearai-tee/0.3.2";

/** The only model IDs this route will ever send. */
const MODELS = [
  {
    id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
    name: "DeepSeek V4.1 Flash — Private TEE, E2EE",
  },
  {
    id: "deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated",
    name: "DeepSeek V4.1 Flash Abliterated — Private TEE, E2EE",
  },
] as const;

/**
 * Reasoning-effort choices advertised to Harness, with the exact NEAR AI wire
 * value each one sends. NEAR AI's "medium" maps onto "high", so it is not
 * offered separately: one picker row per distinct wire value.
 */
const REASONING_EFFORTS = [
  {
    id: "none",
    wire: "none",
    name: "Off",
    description: "Disable reasoning (sends \"none\").",
  },
  { id: "low", wire: "low", name: "Low", description: "Favor shorter reasoning." },
  { id: "high", wire: "high", name: "High", description: "Favor deeper reasoning." },
  { id: "max", wire: "max", name: "Max", description: "Maximum reasoning depth." },
] as const;

function wireEffort(effort: string): string | undefined {
  return REASONING_EFFORTS.find((candidate) => candidate.id === effort)?.wire;
}

/* ------------------------------------------------------------------ */
/* Harness-facing structural types (no runtime dependency on dsh-llm)  */
/* ------------------------------------------------------------------ */

type ToolCallId = string & { readonly __toolCallId?: never };
type StreamIndex = number;
type CredentialRef = string & { readonly __credentialRef?: never };

interface TextBlock {
  type: "text";
  text: string;
}
interface ReasoningBlock {
  type: "reasoning";
  text: string;
}
interface ToolCallBlock {
  type: "tool-call";
  id: ToolCallId;
  name: string;
  arguments: string;
}
interface ToolAdditionBlock {
  type: "tool-addition";
  toolName: string;
}
interface ToolRemovalBlock {
  type: "tool-removal";
  toolName: string;
}
/** Harness's durable image reference (`@deepseek-ai/dsh-attachment` ImageAttachmentRef). */
interface ImageAttachmentRef {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}
interface ImageBlock {
  type: "image";
  attachment: ImageAttachmentRef;
  /** Harness offloaded this occurrence to fit image limits: send placeholder text. */
  offloaded?: true;
}
/** Target the attachment service re-encodes a request image to. */
interface ImageRequestTarget {
  width: number;
  height: number;
  maxBytes: number;
}
/** One prepared request image (`RequestImageAttachment`). */
interface RequestImage {
  data: Uint8Array;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
}
/** The slice of Harness's attachment service this plugin uses. */
interface AttachmentStoreLike {
  readImageRequest(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImage>;
  imageHostPath?(ref: ImageAttachmentRef): string | undefined;
}
interface ImageAccess {
  readonlyPath: string;
}
interface FileBlock {
  type: "file";
}
type ContentBlock =
  | TextBlock
  | ReasoningBlock
  | ToolCallBlock
  | ToolAdditionBlock
  | ToolRemovalBlock
  | ImageBlock
  | FileBlock;

interface RequestMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content: readonly ContentBlock[];
  toolCallId?: ToolCallId;
  isError?: boolean;
}

interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  deferLoading?: true;
}

interface GenerateOptions {
  provider: string;
  model: string;
  reasoningEffort?: string;
  messages: readonly RequestMessage[];
  system?: string;
  tools?: readonly ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  stop?: string[];
  signal?: AbortSignal;
}

interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

type FinishReason =
  | { kind: "stop" }
  | { kind: "tool-calls" }
  | { kind: "max-tokens" }
  | { kind: "aborted"; failure: { message: string; code: string } }
  | { kind: "error"; failure: { message: string; code: string } };

type StreamChunk =
  | { type: "block-start"; index: StreamIndex; blockType: "text" | "reasoning" | "tool-call" }
  | { type: "text-delta"; index: StreamIndex; text: string }
  | { type: "reasoning-delta"; index: StreamIndex; text: string }
  | {
      type: "tool-call-delta";
      index: StreamIndex;
      id: ToolCallId;
      name?: string;
      argumentsDelta: string;
    }
  | { type: "block-end"; index: StreamIndex; block: ContentBlock }
  | { type: "usage"; usage: TokenUsage }
  | { type: "finish"; reason: FinishReason };

interface LlmModelInfo {
  provider: string;
  id: string;
  name: string;
  inputModalities?: readonly ("text" | "image")[];
}

interface LlmReasoningEffortInfo {
  id: string;
  name: string;
  description?: string;
}

interface LlmModelReasoningInfo {
  efforts: readonly LlmReasoningEffortInfo[];
}

interface LlmResolvedModelInfo extends LlmModelInfo {
  context?: { contextWindow: number };
  defaultMaxTokens?: number;
  reasoning?: LlmModelReasoningInfo;
}

interface ProviderInfo {
  id: string;
  name: string;
}

interface PreparedCall {
  model: LlmResolvedModelInfo;
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/**
 * Error shape the host understands: an own `code` plus an own `failure`
 * snapshot. The host adopts `failure` only when its code equals `code`, so
 * both are set to the same stable machine code.
 */
export class NearAiE2eeError extends Error {
  readonly code: string;
  readonly failure: Readonly<{
    message: string;
    code: string;
    status?: number;
    offloadImages?: number;
  }>;

  constructor(message: string, code: string, options: FailOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "NearAiE2eeError";
    this.code = code;
    this.failure = Object.freeze({
      message,
      code,
      ...(options.status === undefined ? {} : { status: options.status }),
      ...(options.offloadImages === undefined ? {} : { offloadImages: options.offloadImages }),
    });
  }
}

interface FailOptions {
  cause?: unknown;
  status?: number;
  /** With IMAGE_OFFLOAD_REQUIRED: how many oldest images Harness must offload. */
  offloadImages?: number;
}

function fail(
  code: string,
  message: string,
  options: FailOptions = {},
): NearAiE2eeError {
  return new NearAiE2eeError(message, code, options);
}

function aborted(cause?: unknown): NearAiE2eeError {
  return fail("ABORTED", "NEAR AI request was cancelled.", { cause });
}

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

export interface NearAiE2eeConfig {
  /** Default output cap when the caller names none. */
  maxOutputTokens?: number;
  /** Requests that may be in flight at once. */
  maxConcurrentRequests?: number;
  /** Whole-request timeout. */
  requestTimeoutMs?: number;
  /** SDK attestation cache TTL; 0 verifies before every request. */
  attestationCacheTimeToLiveMs?: number;
  /** SDK response-record retention, needed until verifyResponse succeeds. */
  responseCacheTimeToLiveMs?: number;
  /** Advertised context window (advisory to Harness; not cryptographic). */
  contextWindow?: number;
  /** Credential reference/env name holding the NEAR AI key. */
  apiKeyEnv?: string;
  /**
   * Harness retry policy for this route, in Harness's own `retryPolicy`
   * shape. Normal mode only, and only transient codes may be listed — a
   * verification failure is never retried. Default: no retries.
   */
  retryPolicy?: {
    mode?: unknown;
    maxRetries?: unknown;
    retryableCodes?: unknown;
    backoff?: { initialDelayMs?: unknown; maxDelayMs?: unknown; jitterRatio?: unknown };
  };
}

interface ResolvedRetryPolicy {
  mode: "normal";
  maxRetries: number;
  retryableCodes: readonly string[];
  backoff: { initialDelayMs: number; maxDelayMs: number; jitterRatio: number };
}

interface ResolvedConfig {
  maxOutputTokens: number;
  maxConcurrentRequests: number;
  requestTimeoutMs: number;
  attestationCacheTimeToLiveMs: number;
  responseCacheTimeToLiveMs: number;
  contextWindow: number;
  apiKeyEnv: string;
  retryPolicy: ResolvedRetryPolicy;
}

/**
 * Codes a retry may be configured for: failures where NEAR produced no
 * accepted response. Security codes (RESPONSE_VERIFICATION_FAILED,
 * VERIFICATION_LOCKOUT) are deliberately absent and cannot be configured.
 */
const RETRYABLE_CODES = ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"] as const;

function resolveRetryPolicy(raw: NearAiE2eeConfig["retryPolicy"]): ResolvedRetryPolicy {
  const policy = raw ?? {};
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) {
    throw new Error("nearai-e2ee: retryPolicy must be an object.");
  }
  for (const key of Object.keys(policy)) {
    if (!["mode", "maxRetries", "retryableCodes", "backoff"].includes(key)) {
      throw new Error(`nearai-e2ee: retryPolicy.${key} is not a known setting.`);
    }
  }
  if (policy.mode !== undefined && policy.mode !== "normal") {
    throw new Error('nearai-e2ee: retryPolicy.mode must be "normal" (unbounded retries are not offered).');
  }
  let codes: readonly string[] = ["RATE_LIMIT"];
  if (policy.retryableCodes !== undefined) {
    if (!Array.isArray(policy.retryableCodes)) {
      throw new Error("nearai-e2ee: retryPolicy.retryableCodes must be a list.");
    }
    for (const code of policy.retryableCodes) {
      if (!(RETRYABLE_CODES as readonly unknown[]).includes(code)) {
        throw new Error(
          `nearai-e2ee: retryPolicy.retryableCodes may only contain ${RETRYABLE_CODES.join(", ")}; got ${JSON.stringify(code)}.`,
        );
      }
    }
    codes = [...new Set(policy.retryableCodes as string[])].sort();
  }
  const backoff = policy.backoff ?? {};
  if (typeof backoff !== "object" || backoff === null || Array.isArray(backoff)) {
    throw new Error("nearai-e2ee: retryPolicy.backoff must be an object.");
  }
  for (const key of Object.keys(backoff)) {
    if (!["initialDelayMs", "maxDelayMs", "jitterRatio"].includes(key)) {
      throw new Error(`nearai-e2ee: retryPolicy.backoff.${key} is not a known setting.`);
    }
  }
  const initialDelayMs = integer(backoff.initialDelayMs, 500, 0, 60_000, "retryPolicy.backoff.initialDelayMs");
  const maxDelayMs = integer(backoff.maxDelayMs, 10_000, 0, 300_000, "retryPolicy.backoff.maxDelayMs");
  if (maxDelayMs < initialDelayMs) {
    throw new Error("nearai-e2ee: retryPolicy.backoff.maxDelayMs must be at least initialDelayMs.");
  }
  const jitterRatio = backoff.jitterRatio ?? 0.1;
  if (typeof jitterRatio !== "number" || !(jitterRatio >= 0 && jitterRatio <= 1)) {
    throw new Error("nearai-e2ee: retryPolicy.backoff.jitterRatio must be a number from 0 through 1.");
  }
  return {
    mode: "normal",
    maxRetries: integer(policy.maxRetries, 0, 0, 10, "retryPolicy.maxRetries"),
    retryableCodes: codes,
    backoff: { initialDelayMs, maxDelayMs, jitterRatio },
  };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function integer(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new Error(
      `nearai-e2ee: ${name} must be an integer from ${min} through ${max}.`,
    );
  }
  return value as number;
}

function resolveConfig(raw: NearAiE2eeConfig): ResolvedConfig {
  const apiKeyEnv = raw.apiKeyEnv ?? "NEARAI_API_KEY";
  if (typeof apiKeyEnv !== "string" || !ENV_NAME.test(apiKeyEnv)) {
    throw new Error("nearai-e2ee: apiKeyEnv must be an environment variable name.");
  }
  return {
    maxOutputTokens: integer(raw.maxOutputTokens, 2_048, 1, 131_072, "maxOutputTokens"),
    maxConcurrentRequests: integer(raw.maxConcurrentRequests, 25, 1, 64, "maxConcurrentRequests"),
    requestTimeoutMs: integer(raw.requestTimeoutMs, 300_000, 1_000, 1_800_000, "requestTimeoutMs"),
    attestationCacheTimeToLiveMs: integer(
      raw.attestationCacheTimeToLiveMs,
      3_600_000,
      0,
      86_400_000,
      "attestationCacheTimeToLiveMs",
    ),
    responseCacheTimeToLiveMs: integer(
      raw.responseCacheTimeToLiveMs,
      3_600_000,
      60_000,
      86_400_000,
      "responseCacheTimeToLiveMs",
    ),
    contextWindow: integer(raw.contextWindow, 1_000_000, 1, 10_000_000, "contextWindow"),
    apiKeyEnv,
    retryPolicy: resolveRetryPolicy(raw.retryPolicy),
  };
}

/* ------------------------------------------------------------------ */
/* SDK client seam (injectable for tests)                              */
/* ------------------------------------------------------------------ */

interface ChatCompletionChunk {
  id?: unknown;
  choices?: unknown;
  usage?: unknown;
}

interface SdkFailureLike {
  code?: unknown;
  status?: unknown;
  details?: unknown;
  retryable?: unknown;
}

/** Read a field from the SDK's typed `failure.details` without trusting it. */
function failureDetail(failure: SdkFailureLike | undefined, field: string): unknown {
  const details = failure?.details;
  if (typeof details !== "object" || details === null) return undefined;
  return (details as Record<string, unknown>)[field];
}

interface InferenceClientLike {
  chat: {
    completions: {
      create(
        body: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ): Promise<AsyncIterable<ChatCompletionChunk>>;
    };
  };
  verifyResponse(id: string): Promise<{ signatureKind?: string }>;
}

interface ClientOptions {
  apiKey: string;
  baseUrl: string;
  e2ee: true;
  attestationCacheTimeToLiveMs: number;
  responseCacheTimeToLiveMs: number;
  headers: Record<string, string>;
}

type CreateClient = (options: ClientOptions) => InferenceClientLike;

const createSdkClient: CreateClient = (options) =>
  new InferenceClient(options) as unknown as InferenceClientLike;

interface CredentialServiceLike {
  resolve(ref: CredentialRef): Promise<{ value: string } | undefined>;
}

type StoredKeyResolver = () => Promise<string | undefined>;

/* ------------------------------------------------------------------ */
/* API key                                                             */
/* ------------------------------------------------------------------ */

const KEY_PATTERN = /^[\x21-\x7E]+$/;

function checkedKey(value: string, source: string): string {
  const trimmed = value.trim();
  if (!KEY_PATTERN.test(trimmed)) {
    throw fail(
      "INVALID_API_KEY",
      `The NEAR AI key from ${source} contains characters that cannot be sent in an HTTP header.`,
    );
  }
  return trimmed;
}

/* ------------------------------------------------------------------ */
/* Concurrency + timeout                                               */
/* ------------------------------------------------------------------ */

class SlotQueue {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw aborted();
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = this.waiting.indexOf(wake);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(aborted());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(wake);
    });
    this.active += 1;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.waiting.shift()?.();
  }
}

interface RequestSignal {
  signal: AbortSignal;
  timedOut(): boolean;
}

function callerAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): RequestSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (signal === undefined) {
    return { signal: timeout, timedOut: () => timeout.aborted };
  }
  return {
    signal: AbortSignal.any([signal, timeout]),
    timedOut: () => timeout.aborted,
  };
}

/* ------------------------------------------------------------------ */
/* Error mapping — never include response bodies or prompt text        */
/* ------------------------------------------------------------------ */

/**
 * The SDK's typed failure, found on the error OR down its cause chain: the
 * OpenAI client wraps whatever the SDK's fetch threw in an
 * `APIConnectionError` with the original as `cause`, so a transport,
 * attestation or E2EE failure raised inside fetch arrives one level down.
 */
function sdkFailureOf(error: unknown): SdkFailureLike | undefined {
  let current = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== "object" || current === null) return undefined;
    const failure = (current as { failure?: unknown }).failure;
    if (typeof failure === "object" && failure !== null) return failure as SdkFailureLike;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** An OpenAI `APIError`'s HTTP status (set for non-2xx chat responses). */
function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

/**
 * The error's class name. OpenAI's error classes leave `.name` as "Error",
 * so the constructor name is what tells `APIConnectionError` from `APIError`.
 */
function errorNameOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  for (const name of [error.constructor?.name, (error as { name?: unknown }).name]) {
    if (typeof name === "string" && name !== "Error" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) {
      return name;
    }
  }
  return undefined;
}

const UPSTREAM_FAILED = /upstream request failed/i;

/** NEAR's error message, matched against — never copied into a user-visible message. */
function serverMessageOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const body = (error as { error?: unknown }).error;
  const inner =
    typeof body === "object" && body !== null ? (body as { message?: unknown }).message : undefined;
  if (typeof inner === "string") return inner;
  const outer = (error as { message?: unknown }).message;
  return typeof outer === "string" ? outer : "";
}

/**
 * A short machine label (`code` / `type`) from an error event NEAR sent in
 * the stream. Only identifier-shaped values — never free text from the body.
 */
function streamErrorLabel(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const body = (error as { error?: unknown }).error;
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const own = error as Record<string, unknown>;
  for (const value of [own.code, own.type, record.code, record.type]) {
    if (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value)) return value;
    if (typeof value === "number" && Number.isInteger(value)) return String(value);
  }
  return undefined;
}

/**
 * SDK codes that mean "the endpoint could not prove it is the attested TEE".
 * These are security failures, not malformed requests. Keeping the list in one
 * place stops a future code from silently falling through to INVALID_REQUEST.
 */
const SECURITY_FAILURE_PREFIXES = [
  "binding.",
  "quote.",
  "policy.",
  "measurement.",
  "gpu.",
  "provenance.",
  "e2ee.",
  "signature.",
] as const;

function isSecurityFailureCode(code: string): boolean {
  return SECURITY_FAILURE_PREFIXES.some((prefix) => code.startsWith(prefix));
}

/** The SDK's typed security code, found on the error or down its cause chain. */
function securityFailureCode(error: unknown): string | undefined {
  const code = sdkFailureOf(error)?.code;
  return typeof code === "string" && isSecurityFailureCode(code) ? code : undefined;
}

function mapSdkError(
  error: unknown,
  phase: "request" | "verify",
  timedOut: boolean,
  callerAborted: boolean,
): NearAiE2eeError {
  if (callerAborted) return aborted(error);
  if (timedOut) return fail("TIMEOUT", "NEAR AI request timed out.", { cause: error });

  const failure = sdkFailureOf(error);
  const sdkCode = typeof failure?.code === "string" ? failure.code : undefined;
  // The SDK carries an HTTP status inside `failure.details.status` on
  // `api.http_status`; `failure.status` is not populated by this version.
  const detailStatus = failureDetail(failure, "status");
  // A non-2xx chat response is not seen by the SDK: it reaches the OpenAI
  // client, which throws its own `APIError` carrying `status`.
  const status =
    typeof failure?.status === "number"
      ? failure.status
      : typeof detailStatus === "number"
        ? detailStatus
        : httpStatusOf(error);
  const name = errorNameOf(error);

  if (sdkCode === "api.transport_failed") {
    return fail("TRANSPORT", "Could not reach NEAR AI.", { cause: error });
  }

  if (phase === "verify") {
    return fail(
      "RESPONSE_VERIFICATION_FAILED",
      `NEAR AI response verification failed${sdkCode === undefined ? "" : ` (${sdkCode})`}.`,
      { cause: error },
    );
  }

  // A failed attestation/E2EE/TLS binding is a security event. The old fallback
  // reported it as INVALID_REQUEST ("NEAR AI rejected the request"), which told
  // the user their prompt was malformed when the endpoint could not be proven.
  const securityCode = securityFailureCode(error);
  if (securityCode !== undefined) {
    return fail(
      "ATTESTATION_BINDING_FAILED",
      `NEAR AI could not prove this endpoint is the attested TEE (${securityCode}).`,
      { cause: error },
    );
  }

  if (sdkCode !== undefined && sdkCode.includes("completion_not_found")) {
    return fail(
      "RESPONSE_VERIFICATION_FAILED",
      "NEAR AI no longer retains the verification record for this response.",
      { cause: error },
    );
  }
  if (status === 401 || status === 403) {
    return fail("AUTH", "NEAR AI rejected the API key.", { cause: error, status });
  }
  if (status === 429) {
    return fail("RATE_LIMIT", "NEAR AI rate limit reached.", { cause: error, status });
  }
  if (status !== undefined && status >= 500) {
    return fail("SERVER", `NEAR AI returned a server error (HTTP ${status}).`, {
      cause: error,
      status,
    });
  }
  if (sdkCode !== undefined) {
    return fail(
      "INVALID_REQUEST",
      `NEAR AI rejected the request (${sdkCode}${status === undefined ? "" : `, HTTP ${status}`}).`,
      { cause: error, status },
    );
  }
  // NEAR answers an outage of the model host behind its gateway with HTTP 400
  // "Provider failed for model …: Upstream request failed". That is a server
  // failure, not a malformed request — the same request succeeds later.
  if (status === 400 && UPSTREAM_FAILED.test(serverMessageOf(error))) {
    return fail("SERVER", "NEAR AI's model host failed (HTTP 400, upstream request failed).", {
      cause: error,
      status,
    });
  }
  if (status !== undefined && status >= 400) {
    return fail("INVALID_REQUEST", `NEAR AI rejected the request (HTTP ${status}).`, {
      cause: error,
      status,
    });
  }
  if (name === "APIConnectionTimeoutError") {
    return fail("TIMEOUT", "NEAR AI did not start responding in time.", { cause: error });
  }
  if (name === "APIConnectionError" || error instanceof TypeError) {
    return fail("TRANSPORT", "Could not reach NEAR AI.", { cause: error });
  }
  // An `error` event inside the stream: an APIError with no HTTP status.
  if (name === "APIError") {
    const label = streamErrorLabel(error);
    return fail(
      "SERVER",
      `NEAR AI reported an error mid-response${label === undefined ? "" : ` (${label})`}.`,
      { cause: error },
    );
  }
  return fail(
    "PROVIDER_ERROR",
    `NEAR AI request failed${name === undefined ? "" : ` (${name})`}.`,
    { cause: error },
  );
}

/* ------------------------------------------------------------------ */
/* Images                                                              */
/* ------------------------------------------------------------------ */

/**
 * Request-image limits (same defaults as Harness's generic OpenAI-style route,
 * with a tighter total: E2EE expands the encrypted body). Over budget, the
 * request fails with IMAGE_OFFLOAD_REQUIRED and Harness replaces the oldest
 * images with text placeholders, then retries.
 */
const IMAGE_PIXEL_BUDGET = 2048 * 2048;
const IMAGE_MAX_BYTES = 1024 * 1024;
const MAX_REQUEST_IMAGES = 20;
const MAX_REQUEST_IMAGE_BASE64_BYTES = 8 * 1024 * 1024;
const IMAGE_OFFLOAD_REQUIRED = "IMAGE_OFFLOAD_REQUIRED";

/** Aspect-preserving integer dimensions within a pixel budget (Harness's own projection). */
function requestImageDimensions(
  width: number,
  height: number,
  maxPixels: number,
): { width: number; height: number } {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)));
  if (scale === 1) return { width, height };
  if (width >= height) {
    let w = Math.max(1, Math.floor(width * scale));
    let h = Math.max(1, Math.round((w * height) / width));
    while (w * h > maxPixels && w > 1) {
      w -= 1;
      h = Math.max(1, Math.round((w * height) / width));
    }
    return { width: w, height: h };
  }
  let h = Math.max(1, Math.floor(height * scale));
  let w = Math.max(1, Math.round((h * width) / height));
  while (w * h > maxPixels && h > 1) {
    h -= 1;
    w = Math.max(1, Math.round((h * width) / height));
  }
  return { width: w, height: h };
}

function imageTarget(image: ImageAttachmentRef): ImageRequestTarget {
  return {
    ...requestImageDimensions(image.width, image.height, IMAGE_PIXEL_BUDGET),
    maxBytes: IMAGE_MAX_BYTES,
  };
}

function imageIdentity(ref: ImageAttachmentRef): string {
  return ref.name === undefined
    ? String(ref.attachmentId)
    : `${JSON.stringify(ref.name)} (${ref.attachmentId})`;
}

function imageExtension(mediaType: string): string {
  switch (mediaType) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    default:
      return "";
  }
}

function imageAccessText(ref: ImageAttachmentRef, access: ImageAccess): string {
  return (
    ` Normalized copy (read-only; may be resized or re-encoded): ${JSON.stringify(access.readonlyPath)}` +
    ` (${ref.width}x${ref.height}px, ${ref.mediaType}).` +
    " Source dimensions, format, and byte size may differ." +
    ` Copy to a writable path ending in ${imageExtension(ref.mediaType)} before editing.`
  );
}

/** The text handle Harness's own routes send beside each request image. */
function imageHandleText(
  ref: ImageAttachmentRef,
  version: RequestImage,
  access: ImageAccess | undefined,
): string {
  const preview = `Image ${imageIdentity(ref)}; request preview ${version.width}x${version.height}px.`;
  return access === undefined
    ? `${preview} It may be resized or re-encoded; source dimensions, format, and byte size may differ.`
    : preview + imageAccessText(ref, access);
}

/** The placeholder Harness's own routes send for an offloaded image. */
function offloadedImageText(ref: ImageAttachmentRef, access: ImageAccess | undefined): string {
  const identity = `image omitted to fit request image limits; ${imageIdentity(ref)}.`;
  return access === undefined
    ? `[${identity} No local normalized image path is available; ask the user to attach it again if needed.]`
    : `[${identity}${imageAccessText(ref, access)}]`;
}

function liveImages(message: RequestMessage): ImageBlock[] {
  return message.content.filter(
    (block): block is ImageBlock => block.type === "image" && block.offloaded !== true,
  );
}

/** Oldest-first count of images to offload so the rest fit the budget (Harness's rule, quanta 1). */
function imagesToOffload(base64Lengths: readonly number[]): number {
  const total = base64Lengths.reduce((sum, bytes) => sum + bytes, 0);
  const removeCount = Math.max(0, base64Lengths.length - MAX_REQUEST_IMAGES);
  const removeBytes = Math.max(0, total - MAX_REQUEST_IMAGE_BASE64_BYTES);
  if (removeCount === 0 && removeBytes === 0) return 0;
  let count = 0;
  let removed = 0;
  for (const bytes of base64Lengths) {
    if (count >= removeCount && removed >= removeBytes) break;
    removed += bytes;
    count += 1;
  }
  return count;
}

/** Prepared images for one request: bytes per attachment, plus path access for handles. */
interface PreparedImages {
  versions: ReadonlyMap<string, RequestImage>;
  access(ref: ImageAttachmentRef): ImageAccess | undefined;
}

function dataUrl(version: RequestImage): string {
  return `data:${version.mediaType};base64,${Buffer.from(version.data).toString("base64")}`;
}

/* ------------------------------------------------------------------ */
/* Request translation                                                 */
/* ------------------------------------------------------------------ */

function textOf(message: RequestMessage): string {
  return message.content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function reasoningOf(message: RequestMessage): string {
  return message.content
    .filter((block): block is ReasoningBlock => block.type === "reasoning")
    .map((block) => block.text)
    .join("");
}

function toolCallsOf(
  message: RequestMessage,
): Array<{ id: string; name: string; arguments: string }> {
  return message.content
    .filter((block): block is ToolCallBlock => block.type === "tool-call")
    .map((block) => {
      if (typeof block.id !== "string" || block.id.length === 0) {
        throw fail("INVALID_REQUEST", "An assistant tool call is missing its id.");
      }
      return { id: block.id, name: block.name, arguments: block.arguments };
    });
}

/**
 * Message content as it must go on the wire to NEAR's E2EE endpoint.
 *
 * The SDK encrypts a string content as that string, and a content-part list
 * as its JSON text — so after decryption NEAR's server cannot tell the two
 * apart and reads any content that is valid JSON back as structured content.
 * A tool that prints `[]` therefore arrives as an EMPTY part list; the model
 * host rejects the whole request ("Provider failed …: Upstream request
 * failed", HTTP 400) and every later turn of that chat fails the same way.
 *
 * Text that parses as JSON goes out as an explicit one-part list instead:
 * its JSON text decodes back to exactly that list, carrying the original text
 * unchanged. Everything else stays a plain string, as before.
 */
function wireText(text: string): string | Record<string, unknown>[] {
  try {
    JSON.parse(text);
  } catch {
    return text;
  }
  return [{ type: "text", text }];
}

function reminder(text: string): string {
  return `<system-reminder>\n${text.replaceAll("</system-reminder>", "<\\/system-reminder>")}\n</system-reminder>`;
}

/**
 * User/tool content with images: text parts, and per image its text handle
 * then an `image_url` data URL. Offloaded images become placeholder text.
 * Returns undefined when the message has no image block (plain string path).
 */
function imageParts(
  message: RequestMessage,
  images: PreparedImages | undefined,
): { text: string; images: Record<string, unknown>[] } | undefined {
  if (!message.content.some((block) => block.type === "image")) return undefined;
  const textParts: string[] = [];
  const imageParts: Record<string, unknown>[] = [];
  for (const block of message.content) {
    if (block.type === "text") {
      if (block.text.length > 0) textParts.push(block.text);
      continue;
    }
    if (block.type !== "image") continue;
    const access = images?.access(block.attachment);
    if (block.offloaded === true) {
      textParts.push(offloadedImageText(block.attachment, access));
      continue;
    }
    const version = images?.versions.get(block.attachment.attachmentId);
    if (version === undefined) {
      throw fail("UNSUPPORTED_CONTENT", "An image in this request was not prepared.");
    }
    imageParts.push({ type: "text", text: imageHandleText(block.attachment, version, access) });
    imageParts.push({ type: "image_url", image_url: { url: dataUrl(version) } });
  }
  return { text: textParts.join("\n\n"), images: imageParts };
}

function translateMessages(
  options: GenerateOptions,
  images?: PreparedImages,
): Record<string, unknown>[] {
  const systemParts: string[] = [];
  if (typeof options.system === "string" && options.system.trim().length > 0) {
    systemParts.push(options.system);
  }

  // Leading system/developer messages belong to the prompt, not the turn.
  let cursor = 0;
  while (
    cursor < options.messages.length &&
    (options.messages[cursor].role === "system" || options.messages[cursor].role === "developer")
  ) {
    const text = textOf(options.messages[cursor]);
    if (text.trim().length > 0) systemParts.push(text);
    cursor += 1;
  }

  const out: Record<string, unknown>[] = [];
  if (systemParts.length > 0) {
    out.push({ role: "system", content: wireText(systemParts.join("\n\n")) });
  }

  // Chat Completions tool messages carry text only, so a tool result's images
  // travel in one user message right after the run of tool results (a user
  // message between two tool results would break the tool-call pairing).
  let pendingToolImages: Record<string, unknown>[] = [];
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return;
    out.push({
      role: "user",
      content: [
        { type: "text", text: "Images returned by the tool results above:" },
        ...pendingToolImages,
      ],
    });
    pendingToolImages = [];
  };

  for (; cursor < options.messages.length; cursor += 1) {
    const message = options.messages[cursor];
    if (message.role !== "tool") flushToolImages();

    if (message.role === "system" || message.role === "developer") {
      const text = textOf(message);
      if (text.trim().length > 0) out.push({ role: "user", content: reminder(text) });
      continue;
    }

    if (message.role === "tool") {
      if (typeof message.toolCallId !== "string" || message.toolCallId.length === 0) {
        throw fail("INVALID_REQUEST", "A tool result message is missing its tool call id.");
      }
      const withImages = imageParts(message, images);
      if (withImages !== undefined) {
        const handles = withImages.images
          .filter((part) => part.type === "text")
          .map((part) => part.text as string);
        out.push({
          role: "tool",
          tool_call_id: message.toolCallId,
          content: wireText(
            [withImages.text, ...handles].filter((t) => t.length > 0).join("\n\n") || "(no output)",
          ),
        });
        pendingToolImages.push(...withImages.images);
        continue;
      }
      out.push({
        role: "tool",
        tool_call_id: message.toolCallId,
        content: wireText(textOf(message) || "(no output)"),
      });
      continue;
    }

    if (message.role === "assistant") {
      const text = textOf(message);
      const reasoning = reasoningOf(message);
      const calls = toolCallsOf(message);
      const assistant: Record<string, unknown> = {
        role: "assistant",
        content: text.length > 0 ? wireText(text) : calls.length > 0 ? null : "",
      };
      if (reasoning.length > 0) assistant.reasoning_content = reasoning;
      if (calls.length > 0) {
        assistant.tool_calls = calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      out.push(assistant);
      continue;
    }

    const withImages = imageParts(message, images);
    if (withImages !== undefined) {
      const content: Record<string, unknown>[] = [];
      if (withImages.text.length > 0) content.push({ type: "text", text: withImages.text });
      content.push(...withImages.images);
      out.push({ role: "user", content: content.length > 0 ? content : "" });
      continue;
    }
    out.push({ role: "user", content: wireText(textOf(message)) });
  }
  flushToolImages();

  return out;
}

function buildRequestBody(
  options: GenerateOptions,
  model: string,
  config: ResolvedConfig,
  images?: PreparedImages,
): Record<string, unknown> {
  const messages = translateMessages(options, images);
  const body: Record<string, unknown> = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: options.maxTokens ?? config.maxOutputTokens,
  };

  const tools = (options.tools ?? [])
    .filter((tool) => tool.deferLoading !== true)
    .map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.stop !== undefined) body.stop = [...options.stop];
  if (options.reasoningEffort !== undefined) {
    body.reasoning_effort = options.reasoningEffort;
  }
  return body;
}

/* ------------------------------------------------------------------ */
/* Response parsing                                                    */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

function mapUsage(value: unknown): TokenUsage | undefined {
  const usageRecord = asRecord(value);
  if (usageRecord === undefined) return undefined;
  const prompt = positiveInteger(usageRecord.prompt_tokens) ?? 0;
  const output = positiveInteger(usageRecord.completion_tokens) ?? 0;
  const total = positiveInteger(usageRecord.total_tokens) ?? prompt + output;
  const promptDetails = asRecord(usageRecord.prompt_tokens_details) ?? {};
  const completionDetails = asRecord(usageRecord.completion_tokens_details) ?? {};
  const cacheRead = positiveInteger(promptDetails.cached_tokens);
  const reasoningTokens = positiveInteger(completionDetails.reasoning_tokens);
  // Harness's token meter expects `inputTokens` to be the UNCACHED prompt
  // portion and adds `cacheReadTokens` on top to get the prompt size.
  // `prompt_tokens` already includes the cached prefix, so reporting it here
  // double-counts the cache hit and roughly doubles reported occupancy.
  const inputTokens = cacheRead === undefined ? prompt : Math.max(0, prompt - cacheRead);
  return {
    inputTokens,
    outputTokens: output,
    totalTokens: total,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function finishFor(finishReason: string | null, toolCallCount: number): FinishReason {
  if (finishReason === "length") return { kind: "max-tokens" };
  if (toolCallCount > 0) return { kind: "tool-calls" };
  if (finishReason === "content_filter") {
    return {
      kind: "error",
      failure: { message: "NEAR AI blocked the response.", code: "CONTENT_FILTER" },
    };
  }
  if (finishReason === "tool_calls" || finishReason === "function_call") {
    return {
      kind: "error",
      failure: {
        message: "NEAR AI reported tool calls but returned none.",
        code: "MALFORMED_RESPONSE",
      },
    };
  }
  if (finishReason === "error") {
    return {
      kind: "error",
      failure: { message: "NEAR AI reported an error finish.", code: "PROVIDER_ERROR" },
    };
  }
  return { kind: "stop" };
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

interface BufferedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export class NearAiE2eeAdapter {
  readonly #config: ResolvedConfig;
  readonly #createClient: CreateClient;
  readonly #resolveStoredKey: StoredKeyResolver | undefined;
  readonly #slots: SlotQueue;
  #client: InferenceClientLike | undefined;
  #clientKey: string | undefined;
  #lockout: string | undefined;
  /**
   * Bounded in-memory audit of attestation/binding events. Never contains prompt
   * text, response bodies, or key material. A host logger hook would make this
   * persistent; until then it is the only record of a re-attest.
   */
  readonly #securityEvents: { at: number; kind: string; code: string }[] = [];
  readonly #resolveAttachments: (() => AttachmentStoreLike | undefined) | undefined;
  readonly #resolveImageAccess:
    | ((attachments: AttachmentStoreLike, ref: ImageAttachmentRef) => ImageAccess | undefined)
    | undefined;

  constructor(
    config: NearAiE2eeConfig = {},
    deps: {
      createClient?: CreateClient;
      resolveStoredKey?: StoredKeyResolver;
      /** Harness's attachment service, resolved per request (images). */
      resolveAttachments?: () => AttachmentStoreLike | undefined;
      /** Map an image to the read-only path the model's tools can open. */
      resolveImageAccess?: (
        attachments: AttachmentStoreLike,
        ref: ImageAttachmentRef,
      ) => ImageAccess | undefined;
    } = {},
  ) {
    this.#config = resolveConfig(config);
    this.#createClient = deps.createClient ?? createSdkClient;
    this.#resolveStoredKey = deps.resolveStoredKey;
    this.#resolveAttachments = deps.resolveAttachments;
    this.#resolveImageAccess = deps.resolveImageAccess;
    this.#slots = new SlotQueue(this.#config.maxConcurrentRequests);
  }

  /**
   * Size Harness re-encodes an image to before sending it (used for previews
   * and token estimates as well as the request itself, so they agree).
   */
  imageRequestTarget(provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    if (provider !== PROVIDER) {
      throw fail("INVALID_PROVIDER", `nearai-e2ee does not own provider "${provider}".`);
    }
    return imageTarget(image);
  }

  /** NEAR publishes no per-image token price; Harness falls back to its neutral estimate. */
  imageRequestPricing(provider: string, _model: string): undefined {
    if (provider !== PROVIDER) {
      throw fail("INVALID_PROVIDER", `nearai-e2ee does not own provider "${provider}".`);
    }
    return undefined;
  }

  /**
   * Read every retained image's request bytes, or fail with
   * IMAGE_OFFLOAD_REQUIRED naming how many oldest ones Harness must offload.
   */
  async #prepareImages(
    options: GenerateOptions,
    signal: AbortSignal,
  ): Promise<PreparedImages | undefined> {
    if (!options.messages.some((message) => message.content.some((block) => block.type === "image"))) {
      return undefined;
    }
    for (const message of options.messages) {
      if (message.role !== "user" && message.role !== "tool" && liveImages(message).length > 0) {
        throw fail(
          "UNSUPPORTED_CONTENT",
          `nearai-e2ee sends images only in user messages and tool results, not ${message.role} messages.`,
        );
      }
    }
    const attachments = this.#resolveAttachments?.();
    const access = (ref: ImageAttachmentRef): ImageAccess | undefined => {
      if (attachments === undefined) return undefined;
      try {
        return this.#resolveImageAccess?.(attachments, ref);
      } catch {
        return undefined;
      }
    };
    const occurrences = options.messages.flatMap(liveImages);
    if (occurrences.length === 0) return { versions: new Map(), access };
    if (attachments === undefined || typeof attachments.readImageRequest !== "function") {
      throw fail(
        "UNSUPPORTED_CONTENT",
        "nearai-e2ee image input needs Harness's attachment service, which is not available.",
      );
    }
    const versions = new Map<string, RequestImage>();
    for (const block of occurrences) {
      const ref = block.attachment;
      if (!versions.has(ref.attachmentId)) {
        versions.set(ref.attachmentId, await attachments.readImageRequest(ref, imageTarget(ref), signal));
      }
    }
    const offload = imagesToOffload(
      occurrences.map((block) => {
        const bytes = (versions.get(block.attachment.attachmentId) as RequestImage).bytes;
        return 4 * Math.ceil(bytes / 3);
      }),
    );
    if (offload > 0) {
      throw fail(
        IMAGE_OFFLOAD_REQUIRED,
        `nearai-e2ee request images exceed the route image budget; ${offload} more oldest occurrence(s) must be offloaded.`,
        { offloadImages: offload },
      );
    }
    return { versions, access };
  }

  providerInfo(provider: string): ProviderInfo {
    if (provider !== PROVIDER) {
      throw fail("INVALID_PROVIDER", `nearai-e2ee does not own provider "${provider}".`);
    }
    return { id: PROVIDER, name: DISPLAY_NAME };
  }

  providerRetryPolicy(provider: string): Record<string, unknown> {
    if (provider !== PROVIDER) {
      throw fail("INVALID_PROVIDER", `nearai-e2ee does not own provider "${provider}".`);
    }
    // Default: zero automatic retries — a paid request is not repeated unless
    // the operator opts in with `retryPolicy`. A security failure can never be
    // listed (see RETRYABLE_CODES). Harness discards a failed attempt's partial
    // output and runs no tool from it, so a retry starts clean.
    // Harness's RESOLVED policy is flat: the backoff fields sit beside `mode`
    // (only the config input nests them under `backoff`). Nested here, Harness
    // reads initialDelayMs as undefined, computes a NaN delay and cannot record
    // its `llm/retry` event ("carries non-JSON-serializable data").
    const policy = this.#config.retryPolicy;
    return Object.freeze({
      mode: policy.mode,
      maxRetries: policy.maxRetries,
      retryableCodes: Object.freeze([...policy.retryableCodes]),
      initialDelayMs: policy.backoff.initialDelayMs,
      maxDelayMs: policy.backoff.maxDelayMs,
      jitterRatio: policy.backoff.jitterRatio,
    });
  }

  listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider !== PROVIDER) {
      throw fail("INVALID_PROVIDER", `nearai-e2ee does not own provider "${provider}".`);
    }
    return Promise.resolve(
      MODELS.map((model) => ({
        provider: PROVIDER,
        id: model.id,
        name: model.name,
        inputModalities: ["text", "image"] as const,
      })),
    );
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (provider !== PROVIDER) {
      throw fail("INVALID_PROVIDER", `nearai-e2ee does not own provider "${provider}".`);
    }
    const known = MODELS.find((candidate) => candidate.id === model);
    if (known === undefined) {
      throw fail(
        "INVALID_MODEL",
        `nearai-e2ee only serves the allowlisted NEAR AI DeepSeek models; refusing "${model}".`,
      );
    }
    return {
      provider: PROVIDER,
      id: known.id,
      name: known.name,
      inputModalities: ["text", "image"],
      context: { contextWindow: this.#config.contextWindow },
      defaultMaxTokens: this.#config.maxOutputTokens,
      reasoning: {
        efforts: REASONING_EFFORTS.map(({ id, name, description }) => ({
          id,
          name,
          description,
        })),
      },
    };
  }

  async prepareCall(provider: string, model: string): Promise<PreparedCall> {
    return {
      model: await this.resolveModel(provider, model),
      stream: (options: GenerateOptions) => this.stream(options),
    };
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.#lockout !== undefined) {
      throw fail("VERIFICATION_LOCKOUT", this.#lockout);
    }
    if (options.provider !== PROVIDER) {
      throw fail("INVALID_PROVIDER", `nearai-e2ee does not own provider "${options.provider}".`);
    }
    if (
      options.reasoningEffort !== undefined &&
      wireEffort(options.reasoningEffort) === undefined
    ) {
      throw fail(
        "UNSUPPORTED_OPTION",
        `nearai-e2ee does not support reasoning effort "${options.reasoningEffort}"; ` +
          `use ${REASONING_EFFORTS.map((effort) => effort.id).join(", ")}.`,
      );
    }
    if (!MODELS.some((model) => model.id === options.model)) {
      throw fail(
        "INVALID_MODEL",
        `nearai-e2ee only serves the allowlisted NEAR AI DeepSeek models; refusing "${options.model}".`,
      );
    }

    const apiKey = await this.#resolveApiKey();
    let client = this.#clientFor(apiKey);

    await this.#slots.acquire(options.signal);
    try {
      const { signal, timedOut } = requestSignal(options.signal, this.#config.requestTimeoutMs);
      const images = await this.#prepareImages(options, signal);
      const body = buildRequestBody(options, options.model, this.#config, images);

      let stream: AsyncIterable<ChatCompletionChunk>;
      let reattested = false;
      for (;;) {
        try {
          stream = await client.chat.completions.create(body, { signal });
          break;
        } catch (error) {
          const rawCode = sdkFailureOf(error)?.code;
          const code = typeof rawCode === "string" ? rawCode : undefined;
          // Documented multi-instance case: the attestation connection and this
          // request landed on different backend nodes, so the pinned SPKI does
          // not match. Re-attest once with a fresh nonce and let the SDK pin the
          // key it observes now. This never relaxes the check: a real
          // substitution is unbound and fails again on the retry.
          if (
            code === "binding.spki_fingerprint_mismatch" &&
            !reattested &&
            !timedOut() &&
            !callerAborted(options.signal)
          ) {
            reattested = true;
            this.#recordSecurityEvent("reattest", code);
            this.#resetClient();
            client = this.#clientFor(apiKey);
            continue;
          }
          throw mapSdkError(
            error,
            "request",
            timedOut(),
            callerAborted(options.signal),
          );
        }
      }

      let completionId: string | undefined;
      let finishReason: string | null = null;
      let usage: TokenUsage | undefined;
      let sawUsage = false;
      let nextIndex = 0;
      let reasoningIndex: StreamIndex | undefined;
      let textIndex: StreamIndex | undefined;
      let reasoningText = "";
      let textText = "";
      const toolCalls = new Map<number, BufferedToolCall>();

      try {
        for await (const chunk of stream) {
          if (signal.aborted) throw aborted();
          if (
            completionId === undefined &&
            typeof chunk.id === "string" &&
            chunk.id.length > 0
          ) {
            completionId = chunk.id;
          }

          if (chunk.usage !== undefined) {
            const mapped = mapUsage(chunk.usage);
            if (mapped !== undefined) {
              usage = mapped;
              sawUsage = true;
            }
          }

          const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
          const choice = asRecord(choices[0]);
          if (choice === undefined) continue;

          const delta = asRecord(choice.delta) ?? {};

          const reasoningDelta =
            typeof delta.reasoning_content === "string"
              ? delta.reasoning_content
              : typeof delta.reasoning === "string"
                ? delta.reasoning
                : "";
          if (reasoningDelta.length > 0) {
            if (reasoningIndex === undefined) {
              reasoningIndex = nextIndex;
              nextIndex += 1;
              yield {
                type: "block-start",
                index: reasoningIndex,
                blockType: "reasoning",
              };
            }
            reasoningText += reasoningDelta;
            yield {
              type: "reasoning-delta",
              index: reasoningIndex,
              text: reasoningDelta,
            };
          }

          const contentDelta = typeof delta.content === "string" ? delta.content : "";
          if (contentDelta.length > 0) {
            if (textIndex === undefined) {
              textIndex = nextIndex;
              nextIndex += 1;
              yield { type: "block-start", index: textIndex, blockType: "text" };
            }
            textText += contentDelta;
            yield { type: "text-delta", index: textIndex, text: contentDelta };
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const raw of delta.tool_calls) {
              const record = asRecord(raw);
              if (record === undefined) continue;
              const index =
                typeof record.index === "number" ? record.index : toolCalls.size;
              let accumulated = toolCalls.get(index);
              if (accumulated === undefined) {
                accumulated = { id: "", name: "", arguments: "" };
                toolCalls.set(index, accumulated);
              }
              if (
                typeof record.id === "string" &&
                record.id.length > 0 &&
                accumulated.id.length === 0
              ) {
                accumulated.id = record.id;
              }
              const fn = asRecord(record.function);
              if (fn !== undefined) {
                if (
                  typeof fn.name === "string" &&
                  fn.name.length > 0 &&
                  accumulated.name.length === 0
                ) {
                  accumulated.name = fn.name;
                }
                if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
                  accumulated.arguments += fn.arguments;
                }
              }
            }
          }

          if (typeof choice.finish_reason === "string") {
            finishReason = choice.finish_reason;
          }
        }
      } catch (error) {
        if (callerAborted(options.signal)) throw aborted(error);
        const securityCode = securityFailureCode(error);
        if (securityCode !== undefined) {
          this.#recordSecurityEvent("stream_security", securityCode);
          this.#latch(`the response stream failed ${securityCode}`);
          throw fail(
            "RESPONSE_VERIFICATION_FAILED",
            `NEAR AI stream security check failed (${securityCode}).`,
            { cause: error },
          );
        }
        throw mapSdkError(error, "request", timedOut(), false);
      }

      if (callerAborted(options.signal)) throw aborted();
      // The OpenAI stream ends SILENTLY when its signal aborts, so a timeout
      // mid-stream looks like a normal end here. Report it as a timeout —
      // never verify a truncated response (that misreports it as a
      // verification failure and latches the lockout).
      if (timedOut()) throw fail("TIMEOUT", "NEAR AI request timed out.");

      if (completionId === undefined) {
        this.#latch("the completion had no verification id");
        throw fail(
          "RESPONSE_VERIFICATION_FAILED",
          "NEAR AI returned a completion without a verification id.",
        );
      }

      let signatureKind: string | undefined;
      try {
        const verified = await client.verifyResponse(completionId);
        signatureKind = verified.signatureKind;
      } catch (error) {
        if (callerAborted(options.signal)) throw aborted(error);
        const receiptCode = sdkFailureOf(error)?.code;
        this.#recordSecurityEvent(
          "receipt",
          typeof receiptCode === "string" ? receiptCode : "receipt_unverified",
        );
        this.#latch("the receipt could not be verified");
        throw mapSdkError(error, "verify", false, false);
      }
      if (callerAborted(options.signal)) throw aborted();

      if (signatureKind !== "provider_tee") {
        this.#latch("the receipt was not a model TEE receipt");
        throw fail(
          "GATEWAY_SIGNATURE_REJECTED",
          "NEAR AI returned a Gateway receipt, not a model TEE receipt; refusing the completion.",
        );
      }

      // The model signature is verified. Close the live blocks, then release
      // the buffered tool calls.
      if (reasoningIndex !== undefined) {
        yield {
          type: "block-end",
          index: reasoningIndex,
          block: { type: "reasoning", text: reasoningText },
        };
      }
      if (textIndex !== undefined) {
        yield {
          type: "block-end",
          index: textIndex,
          block: { type: "text", text: textText },
        };
      }

      const orderedCalls = [...toolCalls.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, call]) => call);

      if (textText.length === 0 && reasoningText.length === 0 && orderedCalls.length === 0) {
        throw fail("EMPTY_RESPONSE", "NEAR AI returned a completed response with no content.");
      }

      for (const call of orderedCalls) {
        if (call.id.length === 0 || call.name.length === 0) {
          throw fail("MALFORMED_RESPONSE", "NEAR AI returned an incomplete tool call.");
        }
        const index = nextIndex;
        nextIndex += 1;
        yield { type: "block-start", index, blockType: "tool-call" };
        yield {
          type: "tool-call-delta",
          index,
          id: call.id as ToolCallId,
          name: call.name,
          argumentsDelta: call.arguments,
        };
        yield {
          type: "block-end",
          index,
          block: {
            type: "tool-call",
            id: call.id as ToolCallId,
            name: call.name,
            arguments: call.arguments,
          },
        };
      }

      yield {
        type: "usage",
        usage: sawUsage && usage !== undefined
          ? usage
          : { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      };
      yield {
        type: "finish",
        reason: finishFor(finishReason, orderedCalls.length),
      };
    } finally {
      this.#slots.release();
    }
  }

  #latch(reason: string): void {
    if (this.#lockout === undefined) {
      this.#lockout =
        `A previous NEAR AI response failed verification (${reason}). ` +
        "Refusing further requests until Harness is restarted or this plugin is reloaded.";
    }
  }

  /**
   * Bounded audit of attestation/binding events. Each entry is a timestamp, a
   * machine kind, and the SDK code — never prompt, response, or key material.
   * Intended for tests and a future host-facing diagnostics surface.
   */
  securityEvents(): readonly { at: number; kind: string; code: string }[] {
    return this.#securityEvents.map((event) => ({ ...event }));
  }

  #recordSecurityEvent(kind: string, code: string): void {
    this.#securityEvents.push({ at: Date.now(), kind, code });
    if (this.#securityEvents.length > 32) this.#securityEvents.shift();
  }

  /**
   * Drop the cached SDK client so the next call re-runs attestation with a fresh
   * nonce. This clears the *cache*, never the *check*: the new client still
   * pins and verifies the SPKI it observes.
   */
  #resetClient(): void {
    this.#client = undefined;
    this.#clientKey = undefined;
  }

  async #resolveApiKey(): Promise<string> {
    if (this.#resolveStoredKey !== undefined) {
      try {
        const stored = await this.#resolveStoredKey();
        if (typeof stored === "string" && stored.trim().length > 0) {
          return checkedKey(stored, "the Harness credential store");
        }
      } catch {
        // Fall through to the environment; the store may be unavailable.
      }
    }

    const names = [
      ...new Set([this.#config.apiKeyEnv, "NEARAI_API_KEY", "NEAR_AI_API_KEY"]),
    ];
    for (const name of names) {
      const value = process.env[name]?.trim();
      if (value !== undefined && value.length > 0) return checkedKey(value, name);
    }

    throw fail(
      "MISSING_API_KEY",
      `NEAR AI API key is not configured. Add it to the Harness credential store as ` +
        `${this.#config.apiKeyEnv} (or NEAR_AI_API_KEY), or set ${this.#config.apiKeyEnv} ` +
        "in the environment that launches Harness.",
    );
  }

  #clientFor(apiKey: string): InferenceClientLike {
    if (this.#client !== undefined && this.#clientKey === apiKey) return this.#client;
    const client = this.#createClient({
      apiKey,
      baseUrl: BASE_URL,
      e2ee: true,
      attestationCacheTimeToLiveMs: this.#config.attestationCacheTimeToLiveMs,
      responseCacheTimeToLiveMs: this.#config.responseCacheTimeToLiveMs,
      headers: { "user-agent": USER_AGENT },
    });
    this.#client = client;
    this.#clientKey = apiKey;
    return client;
  }
}

/* ------------------------------------------------------------------ */
/* Plugin entry                                                       */
/* ------------------------------------------------------------------ */

interface PluginContext {
  llm: {
    registerAdapter(providers: string[], adapter: NearAiE2eeAdapter): unknown;
  };
  get?: {
    (name: "credentials"): CredentialServiceLike | undefined;
    (name: "attachments"): AttachmentStoreLike | undefined;
    (name: "fs"): { processPathFromHostPath?(hostPath: string): string | undefined } | undefined;
  };
}

export const inject = ["llm"];

export function apply(ctx: PluginContext, config: NearAiE2eeConfig = {}): void {
  const names = [
    ...new Set([config.apiKeyEnv ?? "NEARAI_API_KEY", "NEARAI_API_KEY", "NEAR_AI_API_KEY"]),
  ];
  const resolveStoredKey: StoredKeyResolver = async () => {
    const live = ctx.get?.("credentials");
    if (live === undefined) return undefined;
    for (const name of names) {
      try {
        const hit = await live.resolve(name as CredentialRef);
        if (typeof hit?.value === "string" && hit.value.trim().length > 0) {
          return hit.value;
        }
      } catch {
        continue;
      }
    }
    return undefined;
  };

  const adapter = new NearAiE2eeAdapter(config, {
    resolveStoredKey,
    // Same wiring as Harness's own DeepSeek route: the attachment service
    // holds image bytes; the fs service maps its host path into the path the
    // model's tools see, so the image's text handle names a readable copy.
    resolveAttachments: () => ctx.get?.("attachments"),
    resolveImageAccess: (attachments, ref) => {
      const hostPath = attachments.imageHostPath?.(ref);
      if (hostPath === undefined) return undefined;
      const readonlyPath = ctx.get?.("fs")?.processPathFromHostPath?.(hostPath);
      return readonlyPath === undefined ? undefined : { readonlyPath };
    },
  });
  ctx.llm.registerAdapter([PROVIDER], adapter);
}
