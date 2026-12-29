# Command Code provider

This page is the provider's own source of truth: what is copied, what is adapted, and what a sync of that
code must keep. The fork's overview is [FORK.md](../../../../../FORK.md).

Vendored from [`patlux/pi-commandcode-provider`](https://github.com/patlux/pi-commandcode-provider),
under the MIT license in `LICENSE`. The catalog, the prices, and the session header are upstream 0.8.14
(commit `eed8c30`); the key lookup and the account's endpoints are 0.8.8 (commit `7d71cc7`); `generate/` is upstream
0.7.12 (commit `0f568ff`), where the `/alpha/generate` client still shipped.

**What a sync must keep.**

- The `/alpha/generate` fallback for the Go plan, in `generate/` and `generate/router.ts`, pinned by
  `test/commandcode-generate.test.ts`.
- Both Responses wirings. The body repairs go through Pi's `onPayload`; the frame repairs go through the
  transport's `fetch`. The vendored copy includes the 2026-12-16 DeepSeek V4.1 Flash repair: it rejects
  untagged message items and sends plaintext reasoning in `encrypted_content` (upstream 0.8.14 has
  neither).
- Zero data retention is off by default, with `CMD_ZDR` deciding first. It stays opt-in because, on
  DeepSeek, Command Code serves a ZDR request from a third-party upstream rather than DeepSeek's
  official API, and a report in Command Code's Discord measured about half the throughput with it on.
  The discussion: [message 1](https://discord.com/channels/1255220079029653626/1255220079029653629/1582561064145657967),
  [message 2](https://discord.com/channels/1255220079029653626/1255220079029653629/1582561800279433267).
- The session header, `CommandCode-Session-Id`, on every Provider API request through Pi's transports: the
  conversation's `options.sessionId` (which Pi Durable and Pi Pocket's summaries and titles pass even with
  `cacheRetention: "none"`), a cached temporary UUID when a call has none, and never over an existing header.
  Upstream's `session-id.ts` tracks the active Pi session manager id from its hooks; Pi Pocket has no session
  manager, so each request uses its own conversation id. The `/alpha/generate` fallback gets no such header.
- API keys only: the fork removed upstream's sign-in, and a sync must not bring it back (see below).

Copied: `models.ts` (the catalog, its cache, each model's wire and thinking levels),
`api-key.ts` (the stored key, and the cleanup of a pasted one), `pricing.ts` (display prices; dated promotions
carry an `expiresAt` instant), `commandcode-catalog.ts` with `commandcode-catalog-overrides.ts` (Pi's image input,
reasoning, and output limits per model, from Command Code's CLI catalog at
`command-code@1.100.3`), `session-id.ts` (the `CommandCode-Session-Id` header, its temporary bootstrap id, and
the option merging), `responses-compat.ts` (the Responses body repairs that
`zai-org/GLM-5.3`, `deepseek/deepseek-v4.1-flash`, and `mistral/mistral-large-4` need, and the
stream traits of the models whose thinking arrives as plaintext `encrypted_content`),
`responses-stream.ts` (the Responses reasoning-frame adapter), `zdr.ts` (the zero-data-retention
opt-in, its settings file, and its header), and `quota.ts`, `quota-format.ts` and `quota-types.ts`
(the account's credits and usage windows, with `overflow.ts` for its error text).

Pi Pocket adapts it in `../extensions/commandcode.ts`:

- It registers through `host.registerModelProvider`, not Pi's extension API, under one api
  of its own, `commandcode`, which it also puts in Pi's api registry. The stream behind that
  api hands each request to Pi's own Chat Completions, Responses, or Anthropic Messages
  transport, chosen by the model's `supported_endpoints` (`wires` says which), and falls back
  to the generate client when Command Code answers `403 upgrade_required`.
- **The Go plan stays usable, and a sync keeps it that way.** Upstream 0.8.0 stops at `403 upgrade_required`, because the Go
  plan has no Provider API access; it removed the `/alpha/generate` client, the request
  serializers, and their retries. Pi Pocket keeps that client (`generate/`) instead: an
  account the Provider API refuses is served by Command Code's own endpoint, as it was through
  0.7.12. Once a key falls back, later requests with it go straight there; a key change probes
  the Provider API again. `generate/router.ts` holds that decision, and `test/commandcode-generate.test.ts`
  pins it: `403 upgrade_required` falls back, any other 403 does not. A `403 MODEL_NOT_IN_PLAN`
  names one model the account's plan leaves out, explains itself as 0.8.8 does, and does not fall
  back: it is a refusal of that model, not a sign-in failure.
- **There is no sign-in beyond an API key.** The fork deletes upstream's sign-in (its `oauth.ts`) and the
  local callback server it opened (its `auth-server.ts`), so Menu → Providers shows one **API key** button and
  nothing else: Pi takes the key, keeps it as the provider's API key credential, and hands it to every request,
  the `/alpha/generate` fallback included. `COMMAND_CODE_API_KEY` (or `COMMANDCODE_API_KEY`) in the server's
  environment still works without one. The account's own endpoints need that key too, so before one is stored,
  `/commandcode-quota` and the sheet say so instead of asking Command Code.
- Zero data retention is off by default: no Provider API request carries `x-cmd-zdr: 1` unless
  `/commandcode-zdr on` writes `commandcode.enableZDR` into Pi's `settings.json`, as 0.8.7 does, or
  `CMD_ZDR=1` (or its `COMMANDCODE_ZDR` alias) sets it in the environment, which still decides first;
  a setting that could not take effect is refused. It stays opt-in because, on DeepSeek, Command Code
  serves a ZDR request from a third-party upstream rather than DeepSeek's official API, and a report in
  Command Code's Discord measured about half the throughput with it on. The discussion:
  [message 1](https://discord.com/channels/1255220079029653626/1255220079029653629/1582561064145657967),
  [message 2](https://discord.com/channels/1255220079029653626/1255220079029653629/1582561800279433267). While it
  is on, every Provider API inference request and the account reads behind `/commandcode-quota` carry
  the header, and a model with no ZDR-capable upstream fails with `422 cmd_zdr_no_providers` instead of
  reaching a non-ZDR provider. The `/alpha/generate` fallback is Command Code's own endpoint, not the
  Provider API: it gets no such header, and its taste learning stays off while ZDR is on.
- A model's compat also sends Pi's session-affinity headers: Responses keeps Pi's default `session-id` header,
  and Chat Completions and Anthropic Messages set `sendSessionAffinityHeaders: true`. These are separate from
  `CommandCode-Session-Id` and, as upstream 0.8.14 has it, are not sent when `cacheRetention: "none"` turns
  caching off.
- A model on the Responses wire gets two body repairs through Pi's `onPayload`, from
  `responses-compat.ts`, where upstream repairs the body at `fetch`: GLM-5.3 and DeepSeek V4.1
  Flash refuse Pi's untagged message items, and GLM-5.3 and Mistral Large 4 refuse
  `reasoning.effort: "none"`.
- The same wire gets its response frames through `fetch`, from `responses-stream.ts`: Command
  Code's non-standard `response.reasoning.delta` becomes the canonical reasoning-text delta,
  and GLM-5.3's and DeepSeek V4.1 Flash's plaintext `encrypted_content` becomes thinking just
  before its reasoning item completes, only for the models `modelWireTraits` names (for OpenAI
  models that field is real ciphertext). Both run only for `/responses` models, on top of any
  `fetch` the caller passed.
- Command Code's Provider API accepts only PNG and JPEG inline images on the Responses wire: a
  WebP or GIF data URL gets `400 invalid_request_error` ("The provider rejected this request"),
  and every later request in that conversation fails too because the image stays in its
  history. `commandcode/response-images.ts` converts those images to JPEG with Photon before
  sending, through the same `onPayload` hook, and keeps the converted data URL in memory. A
  sync must keep this conversion; the vendored copy does not have it.
- Command Code refuses any request body over 32 MiB (`413 request_too_large`). A conversation
  resends every inline image in its history as base64, so enough images add up past that limit.
  `commandcode/request-images.ts` keeps every wire's body (Responses, Chat Completions, Anthropic
  Messages, and the `/alpha/generate` fallback) under a 30 MiB budget by replacing the oldest
  inline images with a short text note before sending; newer images stay. A sync must keep this
  cap; the vendored copy does not have it.
- The catalog refreshes from Menu → Providers → **Refresh models**, and once in the background after the API
  key is saved, as Pi's own clients refresh a provider's catalog after a sign-in; the last good catalog
  stays at `<agent-dir>/commandcode-models.json`. A refresh also forgets which path the key
  took, so an account that changed plan asks the Provider API again instead of keeping the
  fallback until it changes keys or restarts. Upstream's `/commandcode-refresh` does the same.
- The usage sheet and `/commandcode-quota` say where the account's requests go: the Provider
  API, the Go fallback (`/alpha/generate`), or not tried since the last refresh or restart.
- `/commandcode-quota` (the owner's) reads `/alpha/whoami`, `billing/credits`,
  `billing/subscriptions`, and `usage/summary`, and shows them as a card. The card leaves
  out the account's login, because everyone in the session sees it.
- Menu → **Command Code usage** (the owner's too) opens a sheet with the same numbers,
  a bar for the credits and for each window, and Refresh; its hint shows the rest. A key
  typed into it is read for that one answer and kept nowhere: its numbers show under the
  account's, and they never replace the account's cached answer. The browser module is
  `extensions/commandcode/` (`index.js`, `style.css`), served by two owner-only routes,
  `GET usage` and `POST usage` (`{ fresh: true }` skips a 30-second cached answer;
  `{ apiKey }` reads that key instead of the stored one, and returns the key's own name
  when Command Code gives one).

Not included: upstream's `/commandcode-refresh`, `/commandcode-status`, `/commandcode-endpoint`,
and `/commandcode-diagnostics` commands (the Providers sheet has the refresh), and the
request-time DeepSeek peak rates on the Provider API path (Pi shows the table's rates; the
generate path does apply them). The wire repairs of 0.8.3, the stream repairs of 0.8.6, and the
2026-12-16 DeepSeek V4.1 Flash repair are included: body repairs through `onPayload`, stream repairs
through `fetch`.

The sign-in is gone, not hidden: Pi signs in for a provider with no `oauth` config through its own API-key
prompt, and the provider registers none. That also ends upstream's key validation at sign-in (the `whoami`
check with its 15-second deadline) and its `401 invalid_token` refresh, which a key that never expires has no
use for; a key that Command Code refuses now fails on the request that carries it. A sync that restores either
file would restore the browser flow with it, so it must not.
