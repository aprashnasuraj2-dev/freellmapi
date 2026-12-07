# freellm-suraj v1 — experimental release candidate

Version: **1.0.0-experimental.1**. Independent Windows x64 application derived from FreeLLMAPI. Preserve upstream attribution and license notices. Do not publish using the stable release workflow or its signing identities.

## User setup

1. Obtain the installer or portable ZIP from the experimental Windows workflow for the selected commit. Check the SHA256 values and source commit in release-manifest.json. This is an experimental build; no verified signature or stable production qualification is claimed.
2. Install freellm-suraj alongside the existing application. Open the new dashboard. Its data lives in %APPDATA%\\freellm-suraj. Preferred port 31416 (actual port may differ; see the Long session panel). Stable port 31415 and data are untouched. No automatic stable credential import or auto-updater.
3. For local Qwen: install Ollama from its official distribution, choose an appropriate downloaded Qwen model for your hardware, and use Keys > custom provider > native Ollama discovery. Warm the exact digest with a context your RAM/VRAM can sustain, register the model and enable it in the intended fallback chain. The warm-up panel displays measured prefill/generation rates and load time when Ollama supplies those metrics. It is not a comprehensive performance benchmark.
4. For ChatGPT: Playground > ChatGPT plan > Show Windows setup script. Read and run the bundled PowerShell script manually as a normal user with Git and Node.js 22+. It installs the pinned official, separately licensed DevKit into the experimental data directory. Restart, click Continue with ChatGPT, grant eligible plan usage and load available models. Actual OAuth consent and account entitlement are required. This is a local Playground feature only, never a general-purpose external API or subscription relay.
5. For Claude Code: install the official unmodified client separately. Open Playground > Long session > Show Claude Code launcher. Review and run start-claude-suraj.ps1 from the desired project folder, with the actual gateway port if different. Supply the experimental gateway key at its masked prompt. It uses an isolated CLAUDE_CONFIG_DIR and restores the invoking shell environment after exit. It does not rewrite normal client configuration. Existing project/organization settings and client permissions still apply. For Claude Desktop use its supported third-party gateway configuration only where available; use the bare local origin, not /v1, and back up its prior settings.
6. In Long session, optionally request keep-awake for up to four hours (native confirmation; expires or can be stopped). It does not launch tasks or override manual sleep/shutdown. Individual requests remain bounded: 180s first-response budget, 900s total, 120s custom stream-idle, 2 active gateway requests, 8 waiting, 30s queue deadline unless the operator changes settings. Four-hour session capability is not four-hour benchmark evidence.

## Spending and model selection

Experimental defaults to free-only. Managed local routes must verify the actual tag/digest, residency and allocated context before dispatch. Optional cold-start recovery requires LOCAL_OLLAMA_AUTO_WARM=1 and an explicitly suitable LOCAL_OLLAMA_AUTO_WARM_CONTEXT; default allocation is 4096 when enabled. Configure the daemon keep-alive setting separately if desired. Never assume a downloaded model is fast enough or silently enlarge context.

The strict cloud path is narrow and requires fresh official OpenRouter catalog and account quota evidence, a zero-price exact variant, declared shared account quota, and explicit operator opt-in. Other cloud account/model costs remain unknown until verified. Account/API metadata alone is not entitlement. Explicit consent mode is separate. No quota circumvention, account cycling, subscription relay or automatic paid fallback in the restrictive policy. See experimental-qualification.md.

## Build and artifact handoff

From the repository root:
```powershell
npm ci
npm --prefix desktop ci
npm --prefix desktop run dist:win:experimental
```

The experimental workflow creates the separate NSIS and portable ZIP plus a release-manifest.json containing artifact names, SHA256 and build source commit. It does not publish a GitHub Release. Select only artifacts belonging to a successful run for the intended source revision. Do not substitute ordinary FreeLLMAPI desktop artifacts.

## Known boundaries

This is release preparation, not a production acceptance claim. Actual ChatGPT interactive login/refresh/disconnect, Windows installation and rollback, Qwen performance, Claude Desktop/Code live compatibility and 100-turn/one-hour/four-hour model workloads were not run in the release preparation session. Earlier fixture and build results do not certify this new revision. CI must be read at the exact revision; queued jobs are not passes. Existing advanced Playground supports bounded two-case comparison and literal scoring, not a full statistical evaluation suite. No 2x endurance claim. No paid provider inference performed.

Rollback: close freellm-suraj, uninstall only that product (data is retained), and restore external client settings if changed manually. See experimental-windows.md.
