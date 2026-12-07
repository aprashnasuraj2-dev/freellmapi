# Experimental ChatGPT plan integration (desktop, personal/noncommercial only)

The OpenAI API-key connector and ChatGPT subscription authorization are different. The former can be used by the authorized gateway; the latter is limited to the connected application's local Playground. The official [SIWC terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) expressly prohibit general-purpose API access for other tools (section 3.1). Never add SIWC access or refresh tokens to the key store, custom endpoints, external API routes, Claude configuration, backups, or model fallback profiles.

## freellm-suraj Windows setup

In the installed experimental app, open Playground, expand ChatGPT plan, and choose Show Windows setup script. Review and run the script yourself in PowerShell with Git and Node.js 22+ installed. It checks out the pinned official source into `%APPDATA%\\freellm-suraj\\siwc-devkit`, builds it without signing in, and refuses to overwrite an existing checkout. Restart the app to pick up the runtime. Credentials are still stored separately by the official SDK in protected local storage. The stable desktop does not automatically discover this checkout.

## Developer opt-in

The official [DevKit](https://github.com/openai/sign-in-with-chatgpt-devkit) is a separate dependency with its own **noncommercial license**. It is not bundled or relicensed by this branch. Do not enable it for commercial use without the necessary rights. This integration targets the public SDK interface at revision `0a36fefeb913055c8c7a1a29b63d82b96b2e841a` (reviewed 2026-12-07); it requires Node 22+ to build the DevKit. Review its license and setup guide before installing. In a separate user-controlled checkout:

```sh
git clone https://github.com/openai/sign-in-with-chatgpt-devkit.git
cd sign-in-with-chatgpt-devkit
git checkout 0a36fefeb913055c8c7a1a29b63d82b96b2e841a
npm ci
npm run build -w @siwc/local
```

Set `FREELLMAPI_SIWC_DEVKIT_ENTRY` to the absolute path to that trusted checkout's `packages/local/dist/index.js` **before** starting the FreeLLMAPI desktop process. For PowerShell, for example:

```powershell
$env:FREELLMAPI_SIWC_DEVKIT_ENTRY = 'C:\dev\sign-in-with-chatgpt-devkit\packages\local\dist\index.js'
npm run desktop:dev
```

The second command runs from the FreeLLMAPI checkout. No dependency is downloaded or loaded via the web dashboard. Only a trusted local developer should set this executable module path. Existing standard web/server builds do not expose this bridge. The panel fails closed if the file or OS-backed encryption is unavailable, including Linux's plaintext/basic backend.

## Use

Open Playground and expand ChatGPT plan. Continue with ChatGPT opens the official authorization flow in the system browser after a native confirmation. The SDK handles dynamic client registration, PKCE, identity and permission validation, host ID, token refresh and local credential storage. FreeLLMAPI supplies Electron safeStorage as the required encryption provider. The SDK is used unchanged and keeps its registration across sessions.

Load models only after the account grants plan usage; choose a model and enter a text prompt. Each run displays the exact model and prompt in a native confirmation dialog. The SDK reads the Responses stream through completion; the panel displays the completed text. The panel deliberately supports text only, no tool execution, no model fallback, no external clients, no automatic prompt submissions, no server-side conversation persistence. Cancel aborts the current operation; closing the dashboard or quitting also cancels. Disconnect removes locally held credentials using the SDK. Revoke application access using ChatGPT account settings if desired.

Plan usage is subject to the user's account permissions and limits; it is not unlimited. See [official preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations). For eligible Pro/Business subscribers, [separate subscription-linked API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) can fund API-key calls, subject to API billing and limits. Plus is not eligible for this separate API-credit benefit.

## Qualification boundary

No real account sign-in, installed DevKit execution, Windows packaged app, live inference, or OS storage recovery has been qualified in this branch yet. The optional path is not a packaged feature or a supported external gateway route. Do not advertise it as such. Before any distribution, review the DevKit license, verify the official authorization flow on each supported OS, test token removal and recovery, validate the renderer trust boundary, and confirm no tokens appear in logs, server databases or backup archives.
