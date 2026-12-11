import test from "node:test";
import assert from "node:assert/strict";

import { APIConnectionError, APIConnectionTimeoutError, APIError } from "openai";

import { NearAiE2eeAdapter, NearAiE2eeError } from "../lib/index.js";

process.env.NEARAI_API_KEY = "test-key-not-real";

const MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017";

function options(overrides = {}) {
  return {
    provider: "nearai-e2ee",
    model: MODEL,
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    ...overrides,
  };
}

function streamChunks({
  id = "cmpl_1",
  reasoning = "",
  text = "hello",
  toolCalls = [],
  finishReason = "stop",
  usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
} = {}) {
  const chunks = [];
  if (reasoning) {
    chunks.push({
      id,
      choices: [{ delta: { reasoning_content: reasoning }, finish_reason: null }],
    });
  }
  if (text) {
    chunks.push({ id, choices: [{ delta: { content: text }, finish_reason: null }] });
  }
  for (const [index, call] of toolCalls.entries()) {
    chunks.push({
      id,
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index,
                id: call.id,
                function: { name: call.name, arguments: call.arguments },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  }
  chunks.push({ id, choices: [{ delta: {}, finish_reason: finishReason }] });
  if (usage) chunks.push({ id, choices: [], usage });
  return (async function* generate() {
    for (const chunk of chunks) yield chunk;
  })();
}

function fakeClient({ stream, verify, onCreate } = {}) {
  let created = 0;
  return {
    get created() {
      return created;
    },
    chat: {
      completions: {
        create: async (body, requestOptions) => {
          created += 1;
          onCreate?.(body, requestOptions);
          return stream ?? streamChunks({});
        },
      },
    },
    verifyResponse: async (id) => {
      if (verify !== undefined) return verify(id);
      return { signatureKind: "provider_tee" };
    },
  };
}

function adapter(client, config = {}, deps = {}) {
  return new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY", ...config },
    { createClient: () => client, ...deps },
  );
}

async function drain(instance, request = options(), sink = []) {
  let error;
  try {
    for await (const chunk of instance.stream(request)) sink.push(chunk);
  } catch (caught) {
    error = caught;
  }
  return { chunks: sink, error };
}

function tick(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("live text flows before verification; tool calls wait for provider_tee", async () => {
  let releaseVerification;
  const pending = new Promise((resolve) => {
    releaseVerification = resolve;
  });
  const client = fakeClient({
    stream: streamChunks({
      reasoning: "plan",
      text: "hello",
      toolCalls: [
        { id: "call_a", name: "read", arguments: '{"path":"a.txt"}' },
        { id: "call_b", name: "write", arguments: '{"path":"b.txt"}' },
      ],
      finishReason: "tool_calls",
    }),
    verify: () => pending,
  });

  const chunks = [];
  const running = drain(adapter(client), options(), chunks);

  await tick();
  assert.ok(chunks.some((chunk) => chunk.type === "reasoning-delta"));
  assert.ok(chunks.some((chunk) => chunk.type === "text-delta"));
  assert.equal(chunks.some((chunk) => chunk.type === "tool-call-delta"), false);
  assert.equal(chunks.some((chunk) => chunk.type === "usage"), false);
  assert.equal(chunks.some((chunk) => chunk.type === "finish"), false);

  releaseVerification({ signatureKind: "provider_tee" });
  const { error } = await running;
  assert.equal(error, undefined);

  const calls = chunks
    .filter((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call")
    .map((chunk) => chunk.block);
  assert.deepEqual(calls, [
    { type: "tool-call", id: "call_a", name: "read", arguments: '{"path":"a.txt"}' },
    { type: "tool-call", id: "call_b", name: "write", arguments: '{"path":"b.txt"}' },
  ]);
  assert.deepEqual(chunks.at(-1).reason, { kind: "tool-calls" });
  assert.equal(client.created, 1);
});

test("gateway receipt is rejected after live text, and latches a lockout", async () => {
  const client = fakeClient({ verify: async () => ({ signatureKind: "gateway" }) });
  const instance = adapter(client);

  const first = await drain(instance);
  assert.ok(first.chunks.some((chunk) => chunk.type === "text-delta"));
  assert.equal(first.chunks.some((chunk) => chunk.type === "tool-call-delta"), false);
  assert.ok(first.error instanceof NearAiE2eeError);
  assert.equal(first.error.code, "GATEWAY_SIGNATURE_REJECTED");

  const second = await drain(instance);
  assert.equal(second.error.code, "VERIFICATION_LOCKOUT");
  assert.equal(second.chunks.length, 0);
  assert.equal(client.created, 1);
});

test("a failed signature is not retried and latches a lockout", async () => {
  let verifyCalls = 0;
  const client = fakeClient({
    verify: async () => {
      verifyCalls += 1;
      const failure = new Error("signature mismatch");
      failure.failure = { code: "signature.invalid" };
      throw failure;
    },
  });
  const instance = adapter(client);

  const first = await drain(instance);
  assert.ok(first.chunks.some((chunk) => chunk.type === "text-delta"));
  assert.equal(first.error.code, "RESPONSE_VERIFICATION_FAILED");
  assert.equal(client.created, 1);
  assert.equal(verifyCalls, 1);

  const second = await drain(instance);
  assert.equal(second.error.code, "VERIFICATION_LOCKOUT");
  assert.equal(client.created, 1);
});

test("usage arrives immediately before finish", async () => {
  const { chunks, error } = await drain(adapter(fakeClient()));
  assert.equal(error, undefined);
  assert.deepEqual(
    chunks.map((chunk) => chunk.type).slice(-2),
    ["usage", "finish"],
  );
  assert.deepEqual(chunks.at(-1).reason, { kind: "stop" });
});

test("cached prompt tokens are reported as cache reads, not as uncached input", async () => {
  const client = fakeClient({
    stream: streamChunks({
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 10,
        total_tokens: 1010,
        prompt_tokens_details: { cached_tokens: 960 },
      },
    }),
  });

  const { chunks, error } = await drain(adapter(client));
  assert.equal(error, undefined);
  const usage = chunks.find((chunk) => chunk.type === "usage").usage;
  assert.equal(usage.inputTokens, 40);
  assert.equal(usage.cacheReadTokens, 960);
  assert.equal(usage.outputTokens, 10);
  assert.equal(usage.totalTokens, 1010);
});

test("tool calls keep their ids and exact argument strings after verification", async () => {
  const client = fakeClient({
    stream: streamChunks({
      text: "",
      toolCalls: [
        { id: "call_a", name: "read", arguments: '{"path":"a.txt"}' },
        { id: "call_b", name: "write", arguments: '{"path":"b.txt","text":"x"}' },
      ],
      finishReason: "tool_calls",
    }),
  });

  const { chunks, error } = await drain(adapter(client));
  assert.equal(error, undefined);
  const calls = chunks
    .filter((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call")
    .map((chunk) => chunk.block);
  assert.deepEqual(calls, [
    { type: "tool-call", id: "call_a", name: "read", arguments: '{"path":"a.txt"}' },
    { type: "tool-call", id: "call_b", name: "write", arguments: '{"path":"b.txt","text":"x"}' },
  ]);
  assert.deepEqual(chunks.at(-1).reason, { kind: "tool-calls" });
});

test("a non-allowlisted model is refused before any provider call", async () => {
  const client = fakeClient();
  let clientsCreated = 0;
  const instance = new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY" },
    {
      createClient: () => {
        clientsCreated += 1;
        return client;
      },
    },
  );

  const { chunks, error } = await drain(
    instance,
    options({ model: "deepseek/deepseek-v4.1-flash" }),
  );
  assert.equal(chunks.length, 0);
  assert.equal(error.code, "INVALID_MODEL");
  assert.equal(client.created, 0);
  assert.equal(clientsCreated, 0);
});

test("system, developer, assistant tool calls, and tool results translate in order", async () => {
  let body;
  const client = fakeClient({ onCreate: (requestBody) => (body = requestBody) });

  const request = options({
    system: "SYS",
    messages: [
      { role: "system", content: [{ type: "text", text: "leading" }] },
      { role: "developer", content: [{ type: "text", text: "DEV" }] },
      { role: "user", content: [{ type: "text", text: "U1" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "A1" },
          { type: "tool-call", id: "call_1", name: "read", arguments: '{"path":"x"}' },
        ],
      },
      { role: "tool", toolCallId: "call_1", content: [{ type: "text", text: "RESULT" }] },
      { role: "user", content: [{ type: "text", text: "U2" }] },
    ],
    tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
  });

  const { error } = await drain(adapter(client), request);
  assert.equal(error, undefined);

  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.messages[0].role, "system");
  assert.match(body.messages[0].content, /SYS/);
  assert.match(body.messages[0].content, /leading/);
  assert.match(body.messages[0].content, /DEV/);
  assert.deepEqual(body.messages[1], { role: "user", content: "U1" });
  assert.equal(body.messages[2].role, "assistant");
  assert.deepEqual(body.messages[2].tool_calls[0], {
    id: "call_1",
    type: "function",
    function: { name: "read", arguments: '{"path":"x"}' },
  });
  assert.deepEqual(body.messages[3], {
    role: "tool",
    tool_call_id: "call_1",
    content: "RESULT",
  });
  assert.deepEqual(body.messages[4], { role: "user", content: "U2" });
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.tools[0].function.name, "read");
});

test("reasoning efforts are advertised as none, low, high, max", async () => {
  const instance = adapter(fakeClient());
  const models = await instance.listModels("nearai-e2ee");
  assert.equal(models.length, 2);

  const resolved = await instance.resolveModel("nearai-e2ee", MODEL);
  assert.deepEqual(
    resolved.reasoning.efforts.map((effort) => effort.id),
    ["none", "low", "high", "max"],
  );
  assert.deepEqual(
    resolved.reasoning.efforts.map((effort) => effort.name),
    ["Off", "Low", "High", "Max"],
  );
});

test("the selected reasoning effort reaches the provider body", async () => {
  let body;
  await drain(
    adapter(fakeClient({ onCreate: (requestBody) => (body = requestBody) })),
    options({ reasoningEffort: "high" }),
  );
  assert.equal(body.reasoning_effort, "high");

  let offBody;
  await drain(
    adapter(fakeClient({ onCreate: (requestBody) => (offBody = requestBody) })),
    options({ reasoningEffort: "none" }),
  );
  assert.equal(offBody.reasoning_effort, "none");

  let defaultBody;
  await drain(
    adapter(fakeClient({ onCreate: (requestBody) => (defaultBody = requestBody) })),
    options(),
  );
  assert.equal("reasoning_effort" in defaultBody, false);
});

test("an unexpected reasoning effort is refused before any provider call", async () => {
  const client = fakeClient();
  const { chunks, error } = await drain(adapter(client), options({ reasoningEffort: "medium" }));
  assert.equal(chunks.length, 0);
  assert.equal(error.code, "UNSUPPORTED_OPTION");
  assert.equal(client.created, 0);
});

test("SDK HTTP and transport failures map to their real classes", async () => {
  const cases = [
    [401, "AUTH"],
    [403, "AUTH"],
    [429, "RATE_LIMIT"],
    [503, "SERVER"],
  ];
  for (const [status, code] of cases) {
    const error = new Error("http failure");
    error.failure = { code: "api.http_status", details: { resource: "chat", status } };
    const { error: mapped } = await drain(
      adapter(fakeClient({ onCreate: () => { throw error; } })),
    );
    assert.equal(mapped.code, code, `status ${status}`);
    assert.equal(mapped.failure.status, status);
  }

  const transport = new Error("network");
  transport.failure = {
    code: "api.transport_failed",
    details: { resource: "chat", reason: "request" },
  };
  const { error: mappedTransport } = await drain(
    adapter(fakeClient({ onCreate: () => { throw transport; } })),
  );
  assert.equal(mappedTransport.code, "TRANSPORT");
});

test("a stored credential is preferred over the launch environment", async () => {
  const previous = process.env.NEARAI_API_KEY;
  process.env.NEARAI_API_KEY = "env-key";

  let key;
  const client = fakeClient();
  const instance = new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY" },
    {
      createClient: (options) => {
        key = options.apiKey;
        return client;
      },
      resolveStoredKey: async () => "stored-key",
    },
  );

  try {
    const { error } = await drain(instance);
    assert.equal(error, undefined);
    assert.equal(key, "stored-key");
  } finally {
    process.env.NEARAI_API_KEY = previous;
  }
});

test("a missing API key fails before a client is created", async () => {
  const previousPrimary = process.env.NEARAI_API_KEY;
  const previousFallback = process.env.NEAR_AI_API_KEY;
  delete process.env.NEARAI_API_KEY;
  delete process.env.NEAR_AI_API_KEY;

  let clientsCreated = 0;
  const instance = new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY" },
    {
      createClient: () => {
        clientsCreated += 1;
        return fakeClient();
      },
    },
  );

  try {
    const { chunks, error } = await drain(instance);
    assert.equal(chunks.length, 0);
    assert.equal(error.code, "MISSING_API_KEY");
    assert.equal(clientsCreated, 0);
  } finally {
    process.env.NEARAI_API_KEY = previousPrimary;
    if (previousFallback !== undefined) process.env.NEAR_AI_API_KEY = previousFallback;
  }
});

test("a timeout that silently ends the stream fails as TIMEOUT, without verifying or latching", async () => {
  // The OpenAI SDK stream returns without an error once its signal aborts, so
  // a mid-stream timeout looks like a normal end of stream to the adapter.
  let verifyCalls = 0;
  let requestSignalSeen;
  const silentlyCut = (async function* generate() {
    yield { id: "cmpl_cut", choices: [{ delta: { content: "partial" }, finish_reason: null }] };
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    // no finish_reason, no [DONE]: the stream just stops, like the SDK does on abort
  })();
  const client = fakeClient({
    stream: silentlyCut,
    onCreate: (_body, requestOptions) => {
      requestSignalSeen = requestOptions?.signal;
    },
    verify: async () => {
      verifyCalls += 1;
      return { signatureKind: "provider_tee" };
    },
  });
  const instance = adapter(client, { requestTimeoutMs: 1_000 });

  const first = await drain(instance);
  assert.ok(requestSignalSeen?.aborted, "the request signal fired");
  assert.equal(first.error.code, "TIMEOUT");
  assert.equal(verifyCalls, 0);

  // No lockout: the next request is sent.
  const second = await drain(adapter(client, { requestTimeoutMs: 1_000 }));
  assert.notEqual(second.error?.code, "VERIFICATION_LOCKOUT");
  const third = await drain(instance, options());
  assert.notEqual(third.error?.code, "VERIFICATION_LOCKOUT");
});

test("requestTimeoutMs accepts up to 30 minutes", () => {
  assert.doesNotThrow(() => adapter(fakeClient(), { requestTimeoutMs: 1_800_000 }));
  assert.throws(() => adapter(fakeClient(), { requestTimeoutMs: 1_800_001 }), /requestTimeoutMs/);
});

// The real OpenAI client (inside the NEAR SDK) is what throws on a chat
// request: an HTTP error is its own APIError with `status`, and whatever the
// SDK's fetch threw comes wrapped in APIConnectionError as `cause`. None of
// these may collapse into the anonymous PROVIDER_ERROR.
test("OpenAI client errors map to their real classes, with the HTTP status", async () => {
  const cases = [
    [APIError.generate(413, { error: { message: "too big" } }, "413", new Headers()), "INVALID_REQUEST", 413, /HTTP 413/],
    [APIError.generate(400, { error: { message: "bad" } }, "400", new Headers()), "INVALID_REQUEST", 400, /HTTP 400/],
    [APIError.generate(502, { error: { message: "bad gateway" } }, "502", new Headers()), "SERVER", 502, /HTTP 502/],
    [APIError.generate(429, undefined, "429", new Headers()), "RATE_LIMIT", 429, /rate limit/],
  ];
  for (const [thrown, code, status, message] of cases) {
    const { error } = await drain(adapter(fakeClient({ onCreate: () => { throw thrown; } })));
    assert.equal(error.code, code, `HTTP ${status}`);
    assert.equal(error.failure.status, status);
    assert.match(error.message, message);
  }

  const sdkTransport = new Error("socket hang up");
  sdkTransport.failure = { code: "api.transport_failed", details: { resource: "completion" } };
  const wrapped = new APIConnectionError({ cause: sdkTransport });
  const { error: transport } = await drain(adapter(fakeClient({ onCreate: () => { throw wrapped; } })));
  assert.equal(transport.code, "TRANSPORT");

  const bare = new APIConnectionError({ cause: new Error("ECONNRESET") });
  const { error: bareTransport } = await drain(adapter(fakeClient({ onCreate: () => { throw bare; } })));
  assert.equal(bareTransport.code, "TRANSPORT");

  const headers = new APIConnectionTimeoutError();
  const { error: slow } = await drain(adapter(fakeClient({ onCreate: () => { throw headers; } })));
  assert.equal(slow.code, "TIMEOUT");
});

test("an error event mid-stream is a SERVER failure naming its type, not PROVIDER_ERROR", async () => {
  const stream = (async function* () {
    yield { id: "cmpl_1", choices: [{ delta: { content: "partial" }, finish_reason: null }] };
    throw new APIError(undefined, { type: "server_error", message: "upstream died" }, undefined, new Headers());
  })();
  const client = fakeClient({ stream });
  const instance = adapter(client);
  const { error } = await drain(instance);
  assert.equal(error.code, "SERVER");
  assert.match(error.message, /mid-response \(server_error\)/);
  assert.doesNotMatch(error.message, /upstream died/, "free text from the body stays out");
  // A server error is not a verification failure: the next request still runs.
  client.chat.completions.create = async () => streamChunks({ id: "cmpl_2" });
  const next = await drain(instance);
  assert.equal(next.error, undefined);
});

test("an E2EE failure wrapped by the OpenAI client mid-stream still latches the lockout", async () => {
  const inner = new Error("decrypt failed");
  inner.failure = { code: "e2ee.decryption_failed" };
  const stream = (async function* () {
    yield { id: "cmpl_1", choices: [{ delta: { content: "x" }, finish_reason: null }] };
    throw new APIConnectionError({ cause: inner });
  })();
  const instance = adapter(fakeClient({ stream }));
  const { error } = await drain(instance);
  assert.equal(error.code, "RESPONSE_VERIFICATION_FAILED");
  const { error: next } = await drain(instance);
  assert.equal(next.code, "VERIFICATION_LOCKOUT");
});

test("an unrecognised error still says what class it was", async () => {
  class WeirdFailure extends Error {}
  const { error } = await drain(adapter(fakeClient({ onCreate: () => { throw new WeirdFailure("x"); } })));
  assert.equal(error.code, "PROVIDER_ERROR");
  assert.match(error.message, /\(WeirdFailure\)/);
});

test("NEAR's HTTP 400 'Upstream request failed' is a SERVER failure, other 400s stay INVALID_REQUEST", async () => {
  const upstream = APIError.generate(
    400,
    { error: { message: "Provider failed for model 'x': Upstream request failed", type: "invalid_request_error" } },
    "400 Provider failed for model 'x': Upstream request failed",
    new Headers(),
  );
  const { error } = await drain(adapter(fakeClient({ onCreate: () => { throw upstream; } })));
  assert.equal(error.code, "SERVER");
  assert.equal(error.failure.status, 400);
  assert.doesNotMatch(error.message, /model 'x'/, "NEAR's text is matched, not copied");

  const plain = APIError.generate(400, { error: { message: "messages: field required" } }, "400", new Headers());
  const { error: invalid } = await drain(adapter(fakeClient({ onCreate: () => { throw plain; } })));
  assert.equal(invalid.code, "INVALID_REQUEST");
});

test("retry policy: none by default, opt-in from config in Harness's own shape", () => {
  const policyOf = (config) => adapter(fakeClient(), config).providerRetryPolicy("nearai-e2ee");

  const off = policyOf({});
  assert.equal(off.mode, "normal");
  assert.equal(off.maxRetries, 0);
  assert.deepEqual([...off.retryableCodes], ["RATE_LIMIT"]);
  assert.equal(off.initialDelayMs, 500);
  assert.equal(off.maxDelayMs, 10_000);
  assert.equal(off.jitterRatio, 0.1);

  const on = policyOf({
    retryPolicy: {
      mode: "normal",
      maxRetries: 3,
      retryableCodes: ["TRANSPORT", "SERVER", "RATE_LIMIT", "SERVER"],
      backoff: { initialDelayMs: 2_000, maxDelayMs: 30_000, jitterRatio: 0.2 },
    },
  });
  assert.equal(on.maxRetries, 3);
  assert.deepEqual([...on.retryableCodes], ["RATE_LIMIT", "SERVER", "TRANSPORT"]);
  assert.equal(on.initialDelayMs, 2_000);
  assert.equal(on.maxDelayMs, 30_000);
  assert.equal(on.jitterRatio, 0.2);
  assert.equal(on.backoff, undefined, "Harness's resolved policy is flat");
  assert.ok(Object.isFrozen(on) && Object.isFrozen(on.retryableCodes));
});

test("retry policy refuses security codes, unbounded mode and unknown keys", () => {
  const build = (retryPolicy) => () => adapter(fakeClient(), { retryPolicy });
  assert.throws(build({ retryableCodes: ["RESPONSE_VERIFICATION_FAILED"] }), /may only contain/);
  assert.throws(build({ retryableCodes: ["VERIFICATION_LOCKOUT"] }), /may only contain/);
  assert.throws(build({ retryableCodes: ["INVALID_REQUEST"] }), /may only contain/);
  assert.throws(build({ mode: "always" }), /must be "normal"/);
  assert.throws(build({ maxRetries: 11 }), /maxRetries must be an integer/);
  assert.throws(build({ retries: 2 }), /not a known setting/);
  assert.throws(build({ backoff: { initialDelayMs: 5_000, maxDelayMs: 1_000 } }), /at least initialDelayMs/);
  assert.throws(build({ backoff: { jitterRatio: 2 } }), /jitterRatio/);
});

// ---- images -------------------------------------------------------------

function imageRef(id, extra = {}) {
  return { attachmentId: `sha256:${id}`, mediaType: "image/png", bytes: 100, width: 4000, height: 3000, name: `${id}.png`, ...extra };
}

function fakeAttachments({ bytes = 10, onRead } = {}) {
  const reads = [];
  return {
    reads,
    async readImageRequest(ref, target, signal) {
      reads.push({ ref, target });
      onRead?.(ref, target, signal);
      return { data: new Uint8Array([1, 2, 3]), mediaType: "image/jpeg", bytes, width: target.width, height: target.height };
    },
    imageHostPath: (ref) => `/host/att/${ref.attachmentId}`,
  };
}

function imageAdapter(client, attachments, config = {}) {
  return new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY", ...config },
    {
      createClient: () => client,
      resolveAttachments: () => attachments,
      resolveImageAccess: (_att, ref) => ({ readonlyPath: `/ro/${ref.name}` }),
    },
  );
}

test("both models advertise image input", async () => {
  const instance = adapter(fakeClient());
  for (const model of await instance.listModels("nearai-e2ee")) {
    assert.deepEqual([...model.inputModalities], ["text", "image"]);
  }
  const resolved = await instance.resolveModel("nearai-e2ee", MODEL);
  assert.deepEqual([...resolved.inputModalities], ["text", "image"]);
});

test("imageRequestTarget fits a 2048x2048 pixel budget and 1 MiB, keeping aspect", () => {
  const instance = adapter(fakeClient());
  const target = instance.imageRequestTarget("nearai-e2ee", MODEL, imageRef("a"));
  assert.ok(target.width * target.height <= 2048 * 2048);
  assert.equal(Math.round((target.width / target.height) * 100), 133);
  assert.equal(target.maxBytes, 1024 * 1024);
  const small = instance.imageRequestTarget("nearai-e2ee", MODEL, imageRef("b", { width: 64, height: 32 }));
  assert.deepEqual(small, { width: 64, height: 32, maxBytes: 1024 * 1024 });
  assert.equal(instance.imageRequestPricing("nearai-e2ee", MODEL), undefined);
});

test("a user image is sent as a handle plus an image_url data URL, after its text", async () => {
  let body;
  const attachments = fakeAttachments();
  const instance = imageAdapter(fakeClient({ onCreate: (b) => { body = b; } }), attachments);
  const { error } = await drain(instance, options({
    messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image", attachment: imageRef("cat") }] }],
  }));
  assert.equal(error, undefined);
  const user = body.messages.at(-1);
  assert.equal(user.role, "user");
  assert.equal(user.content[0].text, "What is this?");
  assert.match(user.content[1].text, /^Image "cat\.png" \(sha256:cat\); request preview \d+x\d+px\. Normalized copy .*"\/ro\/cat\.png"/);
  assert.deepEqual(user.content[2], { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQID" } });
  assert.equal(attachments.reads.length, 1);
  assert.ok(attachments.reads[0].target.width * attachments.reads[0].target.height <= 2048 * 2048);
});

test("the same attachment twice is read once; an offloaded image becomes placeholder text", async () => {
  let body;
  const attachments = fakeAttachments();
  const instance = imageAdapter(fakeClient({ onCreate: (b) => { body = b; } }), attachments);
  await drain(instance, options({
    messages: [
      { role: "user", content: [{ type: "image", attachment: imageRef("old"), offloaded: true }, { type: "text", text: "earlier" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "image", attachment: imageRef("x") }, { type: "image", attachment: imageRef("x") }] },
    ],
  }));
  assert.equal(attachments.reads.length, 1, "offloaded images are never read; repeats share one read");
  const first = body.messages[0];
  assert.equal(first.content.length, 1);
  assert.match(first.content[0].text, /^\[image omitted to fit request image limits; "old\.png" \(sha256:old\)\..*\/ro\/old\.png/);
  assert.match(first.content[0].text, /earlier$/);
  assert.equal(body.messages[2].content.filter((part) => part.type === "image_url").length, 2);
});

test("tool-result images follow the run of tool results in one user message", async () => {
  let body;
  const instance = imageAdapter(fakeClient({ onCreate: (b) => { body = b; } }), fakeAttachments());
  await drain(instance, options({
    messages: [
      { role: "user", content: [{ type: "text", text: "screenshot both" }] },
      { role: "assistant", content: [
        { type: "tool-call", id: "c1", name: "shot", arguments: "{}" },
        { type: "tool-call", id: "c2", name: "shot", arguments: "{}" },
      ] },
      { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "saved" }, { type: "image", attachment: imageRef("s1") }] },
      { role: "tool", toolCallId: "c2", content: [{ type: "image", attachment: imageRef("s2") }] },
    ],
  }));
  const roles = body.messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "tool", "tool", "user"]);
  assert.match(body.messages[2].content, /^saved\n\nImage "s1\.png"/);
  assert.equal(typeof body.messages[3].content, "string");
  const trailing = body.messages[4].content;
  assert.equal(trailing.filter((part) => part.type === "image_url").length, 2);
});

test("too many images fail with IMAGE_OFFLOAD_REQUIRED naming the oldest count, before any request", async () => {
  const client = fakeClient();
  const instance = imageAdapter(client, fakeAttachments());
  const images = Array.from({ length: 23 }, (_, i) => ({ type: "image", attachment: imageRef(`i${i}`) }));
  const { error } = await drain(instance, options({ messages: [{ role: "user", content: images }] }));
  assert.equal(error.code, "IMAGE_OFFLOAD_REQUIRED");
  assert.equal(error.failure.code, "IMAGE_OFFLOAD_REQUIRED");
  assert.equal(error.failure.offloadImages, 3);
  assert.equal(client.created, 0);

  const big = imageAdapter(fakeClient(), fakeAttachments({ bytes: 3 * 1024 * 1024 }));
  const { error: bytes } = await drain(big, options({
    messages: [{ role: "user", content: [0, 1, 2].map((i) => ({ type: "image", attachment: imageRef(`b${i}`) })) }],
  }));
  assert.equal(bytes.code, "IMAGE_OFFLOAD_REQUIRED");
  assert.equal(bytes.failure.offloadImages, 1, "3 x 4 MiB base64 > 8 MiB: drop the oldest one");
});

test("images without the attachment service, or in an assistant message, are refused clearly", async () => {
  const noService = imageAdapter(fakeClient(), undefined);
  const { error } = await drain(noService, options({
    messages: [{ role: "user", content: [{ type: "image", attachment: imageRef("a") }] }],
  }));
  assert.equal(error.code, "UNSUPPORTED_CONTENT");
  assert.match(error.message, /attachment service/);

  const assistant = imageAdapter(fakeClient(), fakeAttachments());
  const { error: misplaced } = await drain(assistant, options({
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "image", attachment: imageRef("a") }] },
    ],
  }));
  assert.equal(misplaced.code, "UNSUPPORTED_CONTENT");
});

test("text-only requests never touch the attachment service and keep string content", async () => {
  let body;
  const attachments = fakeAttachments();
  const instance = imageAdapter(fakeClient({ onCreate: (b) => { body = b; } }), attachments);
  await drain(instance, options());
  assert.equal(attachments.reads.length, 0);
  assert.equal(body.messages.at(-1).content, "Hello");
});

// Mirrors @deepseek-ai/dsh-llm-retry's localDelay(): exponential from
// initialDelayMs, capped at maxDelayMs, with symmetric jitter. Every delay it
// computes from the plugin's policy must be a finite number, or Harness cannot
// serialize its llm/retry event.
test("the retry policy yields finite Harness backoff delays", () => {
  const policy = adapter(fakeClient(), {
    retryPolicy: { maxRetries: 3, retryableCodes: ["SERVER"], backoff: { initialDelayMs: 2_000, maxDelayMs: 30_000, jitterRatio: 0.2 } },
  }).providerRetryPolicy("nearai-e2ee");
  for (const sample of [0, 0.5, 1]) {
    for (let retry = 1; retry <= policy.maxRetries; retry += 1) {
      const exponential = Math.min(policy.initialDelayMs * 2 ** (retry - 1), policy.maxDelayMs);
      const delay = Math.min(exponential * (1 - policy.jitterRatio + 2 * policy.jitterRatio * sample), policy.maxDelayMs);
      assert.ok(Number.isFinite(delay) && delay > 0, `retry ${retry} sample ${sample}: ${delay}`);
      assert.doesNotThrow(() => JSON.parse(JSON.stringify({ delayMs: delay })));
    }
  }
});

// ---- JSON-looking text ------------------------------------------------------
// NEAR's E2EE server cannot tell an encrypted string from an encrypted part
// list (the SDK sends a list as its JSON text), so text that is valid JSON was
// read back as structured content: a tool printing "[]" became an empty part
// list and NEAR failed every later request of that chat.

test("a tool result that is valid JSON goes out as an explicit text part, unchanged", async () => {
  let body;
  const instance = adapter(fakeClient({ onCreate: (b) => { body = b; } }));
  await drain(instance, options({
    messages: [
      { role: "user", content: [{ type: "text", text: "list it" }] },
      { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "bash", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "[]\n" }] },
      { role: "assistant", content: [{ type: "tool-call", id: "c2", name: "bash", arguments: "{}" }] },
      { role: "tool", toolCallId: "c2", content: [{ type: "text", text: "plain output\n" }] },
    ],
  }));
  const tools = body.messages.filter((m) => m.role === "tool");
  assert.deepEqual(tools[0].content, [{ type: "text", text: "[]\n" }]);
  assert.equal(tools[1].content, "plain output\n", "ordinary text stays a plain string");
  // What NEAR's server reconstructs: the decrypted JSON text parses back to a
  // one-part list holding the exact original output.
  assert.deepEqual(JSON.parse(JSON.stringify(tools[0].content)), [{ type: "text", text: "[]\n" }]);
});

test("every role's JSON-parsable text is wrapped; non-JSON text and empty text are not", async () => {
  let body;
  const instance = adapter(fakeClient({ onCreate: (b) => { body = b; } }));
  await drain(instance, options({
    system: "{}",
    messages: [
      { role: "user", content: [{ type: "text", text: "42" }] },
      { role: "assistant", content: [{ type: "text", text: "[1, 2]" }] },
      { role: "user", content: [{ type: "text", text: "null" }] },
      { role: "assistant", content: [{ type: "text", text: "[not json" }] },
      { role: "user", content: [{ type: "text", text: "" }] },
    ],
  }));
  const [system, u1, a1, u2, a2, u3] = body.messages;
  assert.deepEqual(system.content, [{ type: "text", text: "{}" }]);
  assert.deepEqual(u1.content, [{ type: "text", text: "42" }]);
  assert.deepEqual(a1.content, [{ type: "text", text: "[1, 2]" }]);
  assert.deepEqual(u2.content, [{ type: "text", text: "null" }]);
  assert.equal(a2.content, "[not json");
  assert.equal(u3.content, "");
});

test("a JSON-looking tool result beside an image keeps its text in the tool message", async () => {
  let body;
  const attachments = {
    async readImageRequest(ref, target) {
      return { data: new Uint8Array([1]), mediaType: "image/png", bytes: 1, width: target.width, height: target.height };
    },
  };
  const instance = new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY" },
    { createClient: () => fakeClient({ onCreate: (b) => { body = b; } }), resolveAttachments: () => attachments },
  );
  await drain(instance, options({
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "shot", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "[]" }, { type: "image", attachment: { attachmentId: "sha256:i", mediaType: "image/png", bytes: 1, width: 2, height: 2 } }] },
    ],
  }));
  const tool = body.messages.find((m) => m.role === "tool");
  assert.ok(typeof tool.content === "string", "text plus image handle is not itself JSON");
  assert.match(tool.content, /^\[\]\n\nImage sha256:i/);
});

function bindingFailure(code = "binding.spki_fingerprint_mismatch") {
  const error = new Error("SPKI mismatch");
  error.failure = { code };
  return error;
}

test("a binding mismatch re-attests once instead of failing the turn", async () => {
  let clients = 0;
  const instance = new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY" },
    {
      createClient: () => {
        clients += 1;
        const generation = clients;
        return {
          chat: {
            completions: {
              create: async () => {
                if (generation === 1) throw bindingFailure();
                return streamChunks({ text: "ok" });
              },
            },
          },
          verifyResponse: async () => ({ signatureKind: "provider_tee" }),
        };
      },
    },
  );

  const { chunks, error } = await drain(instance);
  assert.equal(error, undefined);
  assert.ok(chunks.some((chunk) => chunk.type === "text-delta"));
  assert.equal(clients, 2, "a re-attest creates exactly one new client");
  assert.deepEqual(
    instance.securityEvents().map((event) => event.kind),
    ["reattest"],
  );
});

test("a persistent binding mismatch is ATTESTATION_BINDING_FAILED, not INVALID_REQUEST, and does not latch", async () => {
  let clients = 0;
  const instance = new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY" },
    {
      createClient: () => {
        clients += 1;
        return fakeClient({
          onCreate: () => {
            throw bindingFailure();
          },
        });
      },
    },
  );

  const first = await drain(instance);
  assert.equal(first.chunks.length, 0);
  assert.equal(first.error.code, "ATTESTATION_BINDING_FAILED");
  assert.notEqual(first.error.code, "INVALID_REQUEST");

  const second = await drain(instance);
  assert.equal(second.error.code, "ATTESTATION_BINDING_FAILED");
  assert.notEqual(second.error.code, "VERIFICATION_LOCKOUT");
  assert.ok(clients >= 2, "each attempt re-attests at most once");
  assert.ok(instance.securityEvents().some((event) => event.kind === "reattest"));
});

test("an E2EE failure in the request phase is a binding failure, not a bad request", async () => {
  const instance = new NearAiE2eeAdapter(
    { apiKeyEnv: "NEARAI_API_KEY" },
    {
      createClient: () =>
        fakeClient({
          onCreate: () => {
            throw bindingFailure("e2ee.model_public_key_mismatch");
          },
        }),
    },
  );

  const { error } = await drain(instance);
  assert.equal(error.code, "ATTESTATION_BINDING_FAILED");
  assert.match(error.message, /e2ee\.model_public_key_mismatch/);
});
