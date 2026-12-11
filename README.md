# dsh-llm-nearai-tee

A small DeepSeek Harness provider plugin that routes **one** provider route,
`nearai-e2ee`, through NEAR AI's verified, end-to-end-encrypted Chat
Completions transport.

It is intentionally not a proxy: the adapter runs in the Harness Host process
and calls the official `@nearai/inference-sdk` directly.

## Install

Requirements: Node.js 24.22.1 or newer (required by
`@nearai/inference-sdk` 0.3.0), pnpm on `PATH`, and a DeepSeek Harness
installation with the `dsh` CLI.

The packaged build is `dsh-llm-nearai-tee-0.3.2.tgz`, in this folder. Install it
into the profile that runs your Harness:

```sh
dsh plugin --profile web add "file:$PWD/dsh-llm-nearai-tee-0.3.2.tgz"
```

Replace `web` with your profile name — the Desktop app uses `desktop`. The
command installs the package, resolves its dependencies, and adds it to the
profile's bundle list.

Then **restart Harness**. A running Host keeps the previous module generation in
memory, so the new code is only loaded on the next start. Refresh the page
afterwards to load the badge.

Use the tarball rather than the source folder: installing the folder links it
instead of copying it, and a linked folder's dependencies are not installed, so
the adapter fails to start with a missing `@nearai/inference-sdk`. If you want
to run from source instead, run `npm install --omit=dev` in this folder first,
then install it with `link:$PWD`.

Finally, add an API key — see [API key](#api-key-harness-credential-store-recommended).

## What it does

- Verifies the NEAR AI Gateway and the selected model's TEE attestation before
  sending the prompt. `e2ee: true` is hardcoded and cannot be turned off.
- Encrypts the SDK-supported Chat fields to the verified model key (user,
  system/developer, assistant, reasoning, tool calls/arguments, tool results).
- Streams text and reasoning deltas live.
- Buffers tool calls and holds them back until `verifyResponse(completion.id)`
  succeeds and the receipt says `provider_tee`.
- Exposes reasoning-effort choices (Off, Low, High, Max) for the model picker.
- Adds a badge to the composer dock beside the activity and usage pills: a
  verification state on this route, and a red `Not E2EE` warning on any other.
- On a verification failure, rejects the completion and latches a profile-wide
  `VERIFICATION_LOCKOUT`: later requests fail until Harness is restarted or the
  plugin is reloaded.
- Refuses any model outside the allowlist, unsupported options, and missing
  keys. There is no fallback route.

## Allowed models

| Model ID | Notes |
|---|---|
| `deepseek-ai/DeepSeek-V4.1-Flash-1017` | Default |
| `deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated` | Optional variant |

To restrict the route to one model, remove the other entry from `MODELS` in
`src/index.ts` and rebuild.

## Images

Both models accept images (NEAR lists them as text + image input). Images in
user messages and tool results are read from Harness's attachment service,
re-encoded to at most 2048×2048 pixels and 1 MiB each, and sent as
`image_url` data URLs. The SDK encrypts a message's whole content list, so an
image is end-to-end encrypted exactly like text. Each image is preceded by the
same text handle Harness's own routes use (name, size, and the read-only path
the model's tools can open).

A tool result's images follow the run of tool results in one user message
(Chat Completions tool messages are text-only). A request carries at most 20
images and 8 MiB of base64 image data; over that it fails with
`IMAGE_OFFLOAD_REQUIRED` and Harness swaps the oldest images for text
placeholders and retries. Images in assistant messages are refused.

## Reasoning effort

The picker offers one row per distinct wire value:

| Picker row | Sent as `reasoning_effort` |
|---|---|
| Off | `none` |
| Low | `low` |
| High | `high` |
| Max | `max` |

NEAR AI maps its own `medium` onto `high`, so Medium is not offered as a fifth
row — it would send the same value as High. The selection is per session and
applies to the next request; a running step keeps the effort it started with.
With no selection the field is omitted and the provider default applies.

## API key: Harness credential store (recommended)

The plugin resolves, in order:

1. the `NEARAI_API_KEY` credential reference,
2. the `NEAR_AI_API_KEY` credential reference (the existing profile convention),
3. the same names in the launch environment.

The local store is a YAML file at `~/.dsh/.credentials.yaml` (or
`$DSH_HOME/.credentials.yaml`) by default. It is created owner-only and refuses
to load if another user can read it.

Edit it directly:

```yaml
version: 1

refs:
  NEARAI_API_KEY: sk-…
```

Then:

```sh
chmod 600 ~/.dsh/.credentials.yaml
```

The store watches the file and reloads automatically; no restart is needed for
a key change. A stored value takes precedence over the environment. If you
prefer not to edit the file, enter the key in the Models/credentials UI for the
NEAR AI provider; it writes the same reference space.

Security note: the file is plaintext YAML with owner-only permissions. Any
process running as your OS user can read it. It is not the macOS Keychain. It
is still better than a session-wide `launchctl` variable because it is
persistent, scoped to Harness, and not visible to every GUI app.

## Build

```sh
npm install
npm run build
```

`typescript` 5.9.3 and `@types/node` 24.19.2 (the Node 24 line) are pinned in
`devDependencies`; `npm install` installs them, then `npm run build` runs
`tsc -p tsconfig.json`. The committed runtime entry is `lib/index.js`. Rebuild
after changing `src/index.ts`. The browser half is the plain-JavaScript
`client.js`, which needs no build step.

## Tests

```sh
node --test test/adapter.test.mjs
```

The tests use a fake SDK client and assert, among other things, that text may
flow before verification but **no** tool-call chunk is released before
`provider_tee` verification, that a Gateway receipt is rejected and latches a
lockout, that a failed signature is not retried, and that tool-call IDs and
argument strings survive translation.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxOutputTokens` | `128000` | Cap per reply when the caller names none (max `131072`) |
| `maxConcurrentRequests` | `25` | In-flight request limit |
| `requestTimeoutMs` | `1800000` | Whole-request timeout, 30 min (max `1800000`). A reply still streaming when it fires fails as `TIMEOUT`, with no lockout |
| `attestationCacheTimeToLiveMs` | `3600000` | SDK attestation cache; `0` verifies every request |
| `responseCacheTimeToLiveMs` | `3600000` | Retention of response bytes for `verifyResponse` |
| `contextWindow` | `1000000` | Advisory context metadata for Harness |
| `apiKeyEnv` | `NEARAI_API_KEY` | Preferred credential reference/env name |

These are the values this bundle applies. The adapter's own fallbacks are lower
(`2048` and `300000`) and are used only when a field is omitted, so an override
that restates the config should restate every field it wants to keep.

No configuration can disable E2EE, model attestation, or response
verification.

## Failure codes

A request that fails before verification reports what NEAR actually did:
`AUTH` (HTTP 401/403), `RATE_LIMIT` (429), `SERVER` (HTTP 5xx, or an error
event NEAR sent mid-response, with its type), `INVALID_REQUEST` (other HTTP
4xx, with the status), `TRANSPORT` (connection failed), `TIMEOUT`. The OpenAI
client inside the SDK throws its own `APIError` for HTTP errors and wraps
fetch failures in `APIConnectionError`; both are read through, including the
cause chain, so an E2EE/signature failure raised inside fetch still latches
the lockout. `PROVIDER_ERROR` is left only for errors of an unknown class,
and names that class. NEAR's HTTP 400 "Provider failed for model …: Upstream
request failed" is an outage of the model host behind the gateway, so it maps
to `SERVER`.

## Text that is valid JSON

The SDK encrypts a string content as that string and a content-part list as
its JSON text, so NEAR's E2EE server cannot tell them apart after decryption
and reads valid-JSON content back as structured content. A tool that prints
`[]` arrived as an empty part list; the model host rejected the request
(HTTP 400 "Provider failed …: Upstream request failed") and every later turn
of that chat failed the same way. The plugin therefore sends any text that
parses as JSON as an explicit one-part list (`[{"type":"text","text":…}]`),
which decodes back to exactly the original text. Other text is unchanged.

## Retries

Off by default. Opt in with Harness's own `retryPolicy` shape inside this
route's config (normal mode only):

```yaml
retryPolicy:
  mode: normal
  maxRetries: 3
  retryableCodes: [EMPTY_RESPONSE, RATE_LIMIT, SERVER, TRANSPORT]
  backoff: { initialDelayMs: 2000, maxDelayMs: 30000, jitterRatio: 0.2 }
```

Only `EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER`, `TIMEOUT` and `TRANSPORT` can be
listed; a verification failure can never be retried. Harness discards a failed
attempt's partial output and runs none of its tool calls, so a retry starts
clean — but each retry is a new paid request.

## Selecting it in Harness

After the bundle is installed and enabled, the model picker shows the provider
**NEAR AI — Verified Private TEE (E2EE)** under the route `nearai-e2ee`. This
bundle makes it the default route for new sessions, so a fresh chat starts on
it; a model selection saved elsewhere in the profile still takes precedence.
Choose an effort from the same menu once a model is selected.

## E2EE badge

The composer dock shows a shield badge beside the activity and usage pills. It
is present in every session: on this route it reports verification, and on any
other route it warns that the session is not encrypted.

| Badge | Meaning |
|---|---|
| `Not E2EE` | the session is on another route; requests are not end-to-end encrypted |
| `E2EE · ready` | the route is selected; no turn has completed on it yet |
| `E2EE · working` | a turn is running; nothing is verified yet and tool calls are withheld |
| `E2EE · verified` | every turn since the route was selected carried a verified `provider_tee` receipt |
| `E2EE · not verified` | a turn completed on this route without passing verification |

The badge reads only shipped client state — the session's model-selection
projection, its running flag, and the kind of its last chat node. It adds no
transcript rows, so nothing enters model context, and it is a status display,
not cryptographic proof: the proof is the `provider_tee` check in the adapter.
Green is deliberately conservative: switching a session onto this route after
turns have already run on another route shows `ready`, not `verified`, until a
turn completes on the E2EE route.

The pre-existing `near-ai` route (pi-ai) is a separate, non-E2EE route. It is
not changed by this plugin; on it the badge reads `Not E2EE`.

## Verified vs. not verified

**Verified by the SDK on each request**

- Gateway TEE attestation and TLS identity (Node entry point).
- Model deployment TEE attestation for the selected model.
- E2EE model-key binding to that attestation.
- Authenticated decryption of supported response fields.
- Response receipt bound to the exact encrypted request/response bytes.
- Receipt signer equals the attested model signer (`provider_tee`).

**Not verified by this plugin**

- A local allowlist of approved deployment measurements or image digests. The
  SDK verifies attestation but does not compare measurements to an allowlist
  unless a `deploymentPolicy` is supplied. This plugin does not supply one.
- HTTP metadata, headers, authentication metadata, URL/query parameters, or
  Chat fields outside the SDK's E2EE table. Those may remain visible.
- Data after decryption inside the Harness process. Prompt and completion
  plaintext necessarily exists there, and is subject to any logging performed
  elsewhere in Harness.
- Text shown live before `verifyResponse` succeeds. Tool calls are held back,
  but the operator explicitly chose live text.

## Troubleshooting: `binding.spki_fingerprint_mismatch`

This code means the TLS peer served a key that does not match the SPKI bound in
the gateway attestation. It is fail-closed: no prompt is sent.

The usual benign cause is a multi-instance gateway. `cloud-api.near.ai` can
resolve to more than one backend, and each may serve its own certificate. The
SDK attests on one connection and pins later requests on new connections, so a
request that lands on another node fails the binding. The plugin re-attests once
with a fresh nonce; if that also fails, the turn fails with
`ATTESTATION_BINDING_FAILED`.

Do not disable TLS binding (`gatewayVerification.includeSpkiFingerprint: false`)
or clear the pin as a workaround. Either accepts an unattested certificate,
which is the exact case the check exists to catch. Report the mismatch to NEAR
AI: the durable fix is a shared certificate across the fleet, or attestation and
request on the same TLS connection.

## Stopping requests

Disable or remove this bundle in the Harness plugin manager, or change the
selected model away from `nearai-e2ee`. There is no paid-request retry and no
automatic fallback.

## Updating the SDK

The plugin pins `@nearai/inference-sdk` to `0.3.0`, which implements E2EE v3.
SDK `0.4.0` makes E2EE v4 the default (whole-payload encryption, timestamps,
replay protection). v4 changes the E2EE payload format, **not** the TLS/SPKI
attestation binding, so it does not by itself fix
`binding.spki_fingerprint_mismatch`.

To update:

1. Review the new SDK's `InferenceClient`, `verifyResponse`, and E2EE/attestation
   docs.
2. Update the exact version in `package.json`.
3. Run `npm install` to sync `package-lock.json` and install the pinned
   `typescript` and `@types/node` devDependencies.
4. Run `npm run build` to regenerate `lib/index.js`, then rerun
   `node --test test/adapter.test.mjs`.
5. Re-run one minimal live verification before relying on it.
