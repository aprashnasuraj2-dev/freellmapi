# Experimental inference qualification

## Spending policy

The experimental desktop now defaults to `FREELLMAPI_COST_POLICY=legacy` so all normally configured providers, including keyless providers, remain eligible. The following strict modes are optional, explicitly selected experiments; no mandatory account-level verification applies in ordinary routing. Free catalog membership does not guarantee zero billing. Explicitly enable free-only or consent mode only if desired. Core chat, Messages and Responses routes enforce the policy before route allocation and at generic provider transport. A local-only request cannot downgrade to cloud. Unqualified auxiliary endpoints are denied; model listing under free-only is metadata, not authorization.

Strict cloud admission is intentionally narrow: an explicitly enabled ordinary OpenRouter account (no BYOK, presets or paid overrides), exact `:free` model, complete authenticated zero-price catalog preview, fresh account quota observation, and a declared shared quota group covering every stored OpenRouter key. Evidence expires after five minutes, is process-local, and is invalidated by credential changes or a replacement preview. Refresh via Official Connections. Other providers are unknown rather than assumed free. An admitted generic request uses the exact official endpoint with a single-use permit, no redirects and zero prompt/completion/request/image price ceilings. No policy increases upstream quotas. Provider-side pricing, account overrides, network egress outside the guarded transport, and multi-process reservation safety require separate qualification.

Consent mode allows a supported authenticated request to send `X-FreeLLM-Cost-Consent: allow-billable`. This permits potentially billable eligible fallback routes for that request. It is not a dollar budget. The server operator must choose consent mode; a header alone cannot override free-only or local-only. Unconsented generic background transport is blocked except for listed official metadata GETs. Keep provider-side spending caps enabled.

## Playground

Experiment Lab accepts one or two text cases, with model and prompt variants, three protocol envelopes, a restrictive policy, and bounded output. The read-only preflight reports cost/capability candidates and exclusion reasons, never selects a key or reserves a provider lease. It is advisory, not a live route prediction. Responses show requested model, reported route, HTTP status, elapsed time, raw JSON and optional case-sensitive substring scoring. Results are local UI state; no evaluation persistence or subjective quality judge is claimed.

## Endurance

Run `node --test scripts/qualify-agent-endurance.test.mjs` for the deterministic 100-turn fixture contract across three protocols. This measures history handling and scoring, not model quality or wall-clock endurance.

On an actual Windows/Ollama or authorized restricted gateway host, verify the policy before submitting a prompt. Do not run this harness against an older gateway that ignores the policy header; even the first request could be routed elsewhere.

```powershell
$env:FREEAPI_BENCH_ACK = 'verified-restricted-gateway'
$env:FREEAPI_BENCH_BASE = 'http://127.0.0.1:31416'
$env:FREEAPI_BENCH_KEY = Read-Host 'Local gateway key'
$env:FREEAPI_BENCH_MODEL = 'auto'
$env:FREEAPI_BENCH_POLICY = 'local-only'
$env:FREEAPI_BENCH_PROTOCOL = 'messages'
$env:FREEAPI_BENCH_TURNS = '100'
$env:FREEAPI_BENCH_REPORT = 'candidate-100.json'
node scripts/qualify-agent-endurance.mjs
```

For a one-hour or four-hour run, set `FREEAPI_BENCH_DURATION_MS` to 3600000 or 14400000 and `FREEAPI_BENCH_TURNS` to 10000. Set a suitable bounded pacing interval and history cap for both runs. The duration is a ceiling, not a promise: report whether context, request, turn or duration limits stopped the run. Do not count an early exit as a passed soak.

Use the exported compareReports function on reports with identical workload parameters. Independently verify hardware, provider allowances, catalog, model revision, context, network conditions and gateway configuration. Correct turns per hour is one metric, not an agent coding benchmark. A genuine 2x productive-task claim also needs a fixed external coding-task suite with correctness checks, actual Claude Desktop/Code sessions, no unauthorized spending, and measured baseline/candidate results. No provider tokens or raw prompts are written to the benchmark report.

## Manual gates still required

- Real ChatGPT official SDK sign-in, grant, inference, refresh, revoke/disconnect with an eligible user's interactive authorization.
- Claude Desktop and Code: ordinary conversation, streamed tools, cancellation, context continuity, and user-performed tool execution.
- Independent Windows installation, coexistence and rollback according to experimental-windows.md.
- Actual 100-turn, one-hour and four-hour runs with comparable baseline; report failures, no extrapolation from fixture timing.
- Verify actual provider account entitlement and billing behavior with the operator's consent. No free or paid inference is triggered by CI fixtures.
