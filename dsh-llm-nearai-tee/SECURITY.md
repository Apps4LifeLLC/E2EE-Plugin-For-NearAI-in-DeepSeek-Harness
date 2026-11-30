# Security

This plugin adds one model route to DeepSeek Harness: `nearai-e2ee`, which
reaches NEAR AI's attestation-verified, end-to-end-encrypted inference gateway.
This document describes what that route protects, what it does not, and how to
report a problem.

## What the route guarantees

Every request on `nearai-e2ee` goes through these steps, in order:

1. **Attestation.** The SDK verifies the gateway's TEE attestation and TLS
   identity, and the model's TEE attestation, before any prompt is sent. A model
   that is not running inside a verified TEE is refused.
2. **Encryption.** Prompt fields are encrypted for the verified TEE before they
   leave the host. On this route Harness does not send them in plaintext.
3. **Receipt verification.** Every response must carry a `provider_tee` receipt
   that the SDK verifies. Tool calls are withheld until it verifies, so a model
   cannot act on your machine on the strength of an unverified reply.
4. **Lockout.** A missing or failed TEE receipt latches a lockout: further
   requests on this route are refused until Harness restarts. The plugin fails
   closed rather than continuing unverified.

E2EE, attestation and receipt verification are always on. No configuration
field, environment variable or model setting disables them, and the plugin has
no plaintext fallback route. Only two model IDs are allowlisted.

## What it does not protect

- **Content inside the TEE.** The model host decrypts the prompt to produce a
  reply, so whoever operates that host can observe it. End-to-end encryption
  protects data in transit and at the gateway boundary, not from the model
  operator.
- **Other routes.** `near-ai`, the DeepSeek account routes and any other
  provider are separate and are **not** end-to-end encrypted. The composer
  badge reads `Not E2EE` on those routes.
- **Assistant text before verification.** Assistant text and reasoning stream to
  the UI as they arrive, which is earlier than receipt verification. Only tool
  calls wait for the `provider_tee` receipt.
- **Correctness or safety of a reply.** Encrypted transport says nothing about
  whether a response is accurate or safe to act on.
- **Secrets you paste into chat.** A green badge does not make it a good idea.

## Credentials

The API key is read from Harness's credential store, or from the
`NEARAI_API_KEY` / `NEAR_AI_API_KEY` environment variable. It is never written
into configuration, never logged, and never included in an error message. No key
is contained in this repository or in the published package.

## Failure behaviour

Errors carry a code — `AUTH`, `RATE_LIMIT`, `SERVER`, `TRANSPORT`, `TIMEOUT`, and
others — and never include prompt text or response bodies.

A request that runs past its deadline is reported as `TIMEOUT` and does not
latch the verification lockout; only a failed signature does. Optional retries
never retry a verification failure, and the retryable codes are limited to
`EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER` and `TRANSPORT`.

## Delegated work

Subagent delegation is pinned to this route. The bundle enables the subagent
route policy with only the `nearai-e2ee` models allowed. Sessions created after
the plugin is enabled record that policy, and child sessions inherit the record,
so a delegated task cannot fall back to an unencrypted route.

A session created before the plugin was enabled has no recorded policy; for it,
delegation is limited to the parent session's own route. Children therefore stay
on this route while the parent is on it, but follow the parent if the parent is
switched to another provider. Start a new session after installing to get the
strict allowlist.

## Images

Image attachments are re-encoded to at most 2048×2048 pixels and 1 MiB each, and
are included in the encrypted request. As with text, they are decrypted inside
the TEE.

## Supported versions

| Version | Supported |
|---|---|
| 0.3.x | Yes |
| Earlier | No |

## Reporting a vulnerability

Please report suspected vulnerabilities privately, using this repository's
GitHub Security Advisories ("Report a vulnerability"). Do not open a public
issue for a security problem. Include the plugin version, the route and model in
use, and a minimal reproduction. A fix and advisory are published once one is
available.
