# Side-by-side Windows qualification

Use the freellm-suraj 1.0.0-experimental.1 installer workflow artifacts, not the stable release workflow. This channel does not publish to GitHub Releases or Microsoft Store. It is unsigned unless you separately establish a trusted signing process; do not disable Windows security controls to install it.

| Boundary | Stable | Experimental |
| --- | --- | --- |
| Product | FreeLLMAPI | freellm-suraj |
| App ID | com.freellmapi.desktop | com.freellmsuraj.desktop |
| Data | %APPDATA%\\FreeLLMAPI | %APPDATA%\\freellm-suraj |
| Preferred port | 31415 | 31416 |
| LAN access | User-configurable | Disabled |
| Auto updater | Stable feed | Disabled |

The app may scan to another port if its preferred port is occupied. Read the running port from the tray/dashboard. The experimental build does not import stable credentials, database or configuration. Automatic agent configuration writes are disabled in the experimental channel. Use the bundled start-claude-suraj.ps1 launcher for an isolated Claude Code profile, or configure a supported third-party client manually and keep a backup of its prior configuration. Do not automatically copy credentials or consume the same upstream account quota twice.

## Build

From the repository root, on a supported Windows build host:

```powershell
npm ci
npm --prefix desktop ci
npm --prefix desktop run dist:win:experimental
```

Artifacts appear in desktop/dist-experimental. The build script stamps the channel into the main-process bundle and uses a separate electron-builder configuration. Do not run the experimental packager against a stable bundle.

## Acceptance / rollback

1. Back up the stable app using its Backups page; export neither keys nor secrets to the test logs.
2. Record its version, active port and an authenticated health response. Leave it running.
3. Install the experimental artifact, verify the distinct Start Menu entry and app data, and start both.
4. Confirm each dashboard has its own API key and independent SQLite database. Verify the experimental listener is loopback-only and that the stable update feed is unavailable in the experimental UI.
5. Authorize only the accounts and models needed for test use. Run a non-billable smoke test and record the exact installer checksum and branch SHA.
6. Quit and uninstall only freellm-suraj. Its data is retained for rollback diagnostics. Confirm stable app, settings, version and database still work. Restore any external client config changed in step 3–5.

CI artifact generation is not proof of side-by-side installation or rollback. Record those results on an actual Windows host before release.
