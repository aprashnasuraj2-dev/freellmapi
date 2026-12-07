# Experimental local-only requests

Send `X-FreeLLM-Routing-Policy: local-only` on POST /v1/chat/completions, /v1/messages, /v1/responses or /v1/messages/count_tokens. Register and warm an explicitly selected downloaded model in Keys → Ollama on this computer. Use `auto`, `auto:<existing-profile>` or an exact installed tag. A named profile must contain the managed model. Claude-family aliases are not interpreted as exact local tags.

Managed Ollama allows one gateway-owned inference or warm-up per local endpoint at a time. A competing request is rejected rather than queued; the slot is held through stream completion or cancellation. This does not control other processes using the daemon.

The gateway rejects unsupported endpoints and Fusion, skips non-managed candidates before ranking and before key selection, rejects generic provider transport, disables response cache/idempotency/session reuse, compression and decision-model calls. Managed transport validates tag/digest and current resident context before dispatch; the initial policy supports text/tool history, not media. It does not forward a provider bearer credential or follow redirects.

This policy is **request-scoped**. It does not disable unrelated background jobs, dashboard calls, or normal requests without the header. It is not an OS/network sandbox and does not attest the Ollama daemon's behavior. A model tag could change in the interval between validation and inference; for stronger isolation run Ollama in an environment with outbound networking disabled and do not mutate its inventory during requests. No automatic cloud fallback is permitted inside the supported local-only inference routes. Full isolation and live hardware qualification remain release gates.

## Gateway-wide inference requirement

Set `FREELLMAPI_LOCAL_ONLY=1` in the gateway process environment to require this policy on the public inference ingress even if clients omit the header. This does not sandbox management/background work. Unsupported endpoints (including model listings until qualified), server-executed search tools, Fusion and unqualified media are refused; function tools remain client-executed. Cache reads/writes and replay are disabled in the local-only scope. If an idempotency key is supplied, the gateway explicitly returns `X-FreeLLM-Idempotency: OFF`; clients must not assume replay protection. WebSocket and generic HTTP provider transports are denied independently of routing.
