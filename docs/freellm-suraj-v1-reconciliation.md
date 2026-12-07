# freellm-suraj v1 — release reconciliation

## Accepted architecture

The experimental default is normal configured-provider routing. Do not impose the earlier OpenRouter-only strict policy or mandatory account-level cost verification on the ordinary pool. Preserve optional explicit restrictions for operators who request them. No unauthorized account creation, subscription relay, quota bypass, or hidden paid inference. The free-oriented inherited catalog and advertised prices are advisory; configured paid/unknown routes can incur charges.

## Concrete failures and corrective changes

- Previous candidate 058105ca Node 24 CI: 6,889 server tests passed, one failed, six skipped. The repeated replay isolation fixture reused identical prompt/idempotency values across policy cases. Corrected fixture identities while retaining exact upstream-dispatch assertions. This is a reasoned fixture correction, not a confirmed new green suite.
- Previous candidate f460593c Windows build failed with EBUSY copying client-dist assets. Removed duplicate inherited resource declaration, guarded the compiled channel marker, cleaned the isolated output and added artifact/resource verification. Duplicate copy is a plausible cause; a new successful package run is needed to establish the fix.
- Catalog refresh is serialized; forced refresh follows an in-flight conditional request; changed license credentials cause stale responses to be discarded. Accepted catalog/model changes and experimental enrollment/cached version commit together. Cached catalog reapplication reconciles experimental enrollment. No signature or tier checks removed.
- Keyless ledger is initialized from the previously accepted catalog, not the incoming document. Newly listed chat providers can be enrolled; deleted/disabled/dismissed choices remain respected by automatic enrollment.
- Custom model synchronization coalesces scheduled and manual passes; explicit advertised paid rows are skipped in the experiment; staged or rotated credentials cannot silently register from a stale pass. Existing catalog and configured remote inference remain intact.
- Dashboard refresh shows actual sync errors and timestamp, includes manual custom-source sync, and invalidates query caches after writes.
- Native user-approved browser selection and local SearXNG port persist in experimental desktop settings. Public page reads retain standard non-stealth browser behavior and obey robots directives. No arbitrary script evaluation, form submission, cookie extraction or private-network overrides. Search output is bounded, cancellation releases the slot, and explicit remote engine selection is preserved.
- Managed cold-model recovery regression fixture checks exact model digest, active inference slot, residency and no repeated loading.
- Installer packaging rejects a stable bundle marker, checks exact artifacts and resources, and records both built source commit and requested PR head in its SHA256 manifest.

## Verification evidence

Independently copied and verified the Git blob for server/src/services/local-search.ts (7783c97742ff20b0c61192d814bd6af457e1b095). Node 22.16.0 local HTTP fixtures: five subtests plus parent, six passed, zero failures. Cases: query handling/deduplication, redirect rejection, oversized response cleanup, cancellation/concurrency recovery, non-loopback configuration rejection. No public network or paid APIs contacted by the fixtures. Repository regression fixtures added for local search, keyless enrollment, custom sync and Ollama cold-start behavior; full CI qualification remains pending.

## Final release gates

A source candidate is not a distributable release. Require green exact-revision CI and successful isolated Windows artifacts with manifest and packaged resources. Retain draft PR and stable main. User-authorized live ChatGPT login, Windows install/coexistence/rollback, actual local browser dependencies, actual Qwen hardware and Claude workflows remain manual qualification, not established by deterministic tests. Do not claim a four-hour or 2x productive endurance result without measurements. No public release publication or stable merge in this checkpoint.
