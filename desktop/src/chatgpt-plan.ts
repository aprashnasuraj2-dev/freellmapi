import path from 'node:path';
import { existsSync } from 'node:fs';
import { desktopChannel } from './build-channel.js';
import { pathToFileURL } from 'node:url';
import { app, dialog, ipcMain, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';

// Optional, separately built official DevKit. No tokens, SDK object, or
// general-purpose inference endpoint are exposed to the renderer or gateway.
interface Session {
  status: string; sharing: boolean; profileId?: string;
  identity?: { name?: string; email?: string };
}
interface Model { slug: string; displayName: string }
interface Runtime {
  getSession(): Promise<Session>;
  signIn(options: { signal: AbortSignal; reconsent: boolean }): Promise<Session>;
  listModels(options: { signal: AbortSignal }): Promise<Model[]>;
  disconnect(): Promise<void>;
  streamResponse(options: { model: string; input: string; signal: AbortSignal; onDelta: (delta: string) => void }): Promise<{ text: string }>;
}
interface DevKit { createChatGPT(config: {
  appName: string; appId: string; redirectPort: number; storageDir: string; sendHostId: boolean;
  credentialEncryption: {
    id: string; isAvailable(): boolean; encrypt(text: string): Uint8Array; decrypt(bytes: Uint8Array): string;
  };
  openBrowser(url: string): Promise<void>;
}): Runtime }

const maxInput = 32_000;
const maxOutput = 512_000;

export function installChatGPTPlan(getWindow: () => BrowserWindow | null, getPort: () => number,
  loadSdk: (entry: string) => Promise<DevKit> = async entry => await import(pathToFileURL(entry).href) as DevKit,
): void {
  // Explicit developer opt-in. Do not download or execute packages selected by
  // a renderer, remote user, or API caller. The path must be operator-controlled.
  const entry = process.env.FREELLMAPI_SIWC_DEVKIT_ENTRY || (desktopChannel.experimental ? path.join(app.getPath('userData'), 'siwc-devkit', 'packages', 'local', 'dist', 'index.js') : undefined);
  let runtimePromise: Promise<Runtime> | undefined;
  let active: AbortController | undefined;
  const available = () => {
    if (!entry || !path.isAbsolute(entry) || !existsSync(entry) || !app.isReady() || !safeStorage.isEncryptionAvailable()) return false;
    return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text';
  };
  const runtime = () => {
    if (!available()) throw new Error('ChatGPT plan integration is not configured with protected local storage.');
    if (!runtimePromise) runtimePromise = (async () => {
      const sdk = await loadSdk(entry!);
      return sdk.createChatGPT({
        appName: desktopChannel.name, appId: desktopChannel.experimental ? 'freellm-suraj-local-playground' : 'freellmapi-local-playground', redirectPort: 0, sendHostId: true,
        storageDir: path.join(app.getPath('userData'), 'chatgpt-plan'),
        credentialEncryption: {
          id: 'electron-safe-storage-v1', isAvailable: available,
          encrypt: text => { if (!available()) throw new Error('Protected storage unavailable.'); return safeStorage.encryptString(text); },
          decrypt: bytes => { if (!available()) throw new Error('Protected storage unavailable.'); return safeStorage.decryptString(Buffer.from(bytes)); },
        },
        openBrowser: async raw => {
          const target = new URL(raw);
          if (target.origin !== 'https://auth.openai.com' || target.username || target.password) throw new Error('Unexpected authorization destination.');
          await shell.openExternal(target.href);
        },
      });
    })().catch(error => { runtimePromise = undefined; throw error; });
    return runtimePromise;
  };

  const sender = (event: IpcMainInvokeEvent): BrowserWindow => {
    const win = getWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents
      || !event.senderFrame || event.senderFrame !== win.webContents.mainFrame
      || new URL(event.senderFrame.url).origin !== 'http://127.0.0.1:' + getPort()) {
      throw new Error('Only the local FreeLLMAPI dashboard may use ChatGPT plan features.');
    }
    return win;
  };
  const state = (session: Session) => ({ status: session.status, sharing: session.sharing === true,
    account: session.identity?.email ?? session.identity?.name ?? '' });
  const guarded = (action: (win: BrowserWindow, ...args: unknown[]) => Promise<unknown>) =>
    async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const win = sender(event);
      try { return await action(win, ...args); }
      catch { throw new Error('ChatGPT plan action failed or was canceled. Check your connection and usage in ChatGPT.'); }
    };
  async function exclusive<T>(win: BrowserWindow, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (active) throw new Error('Another ChatGPT action is in progress.');
    const controller = new AbortController();
    active = controller;
    const cancel = () => controller.abort();
    win.once('closed', cancel);
    const timer = setTimeout(() => controller.abort(), 180_000);
    timer.unref();
    try { return await fn(controller.signal); }
    finally { clearTimeout(timer); win.off('closed', cancel); if (active === controller) active = undefined; }
  }
  async function consent(win: BrowserWindow, message: string, detail: string) {
    const result = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Cancel', 'Continue'], defaultId: 0, cancelId: 0,
      title: desktopChannel.name + ' · ChatGPT plan', message, detail, noLink: true,
    });
    if (result.response !== 1 || win.isDestroyed()) throw new Error('Canceled.');
  }

  ipcMain.handle('freeapi:chatgpt-setup', guarded(async () => {
    if (!desktopChannel.experimental || process.platform !== 'win32' || !app.isPackaged) throw new Error('Setup script is available in the Windows experimental installer.');
    const script = path.join(process.resourcesPath, 'setup-chatgpt-plan.ps1');
    if (!existsSync(script)) throw new Error('Setup script missing.');
    shell.showItemInFolder(script);
  }));
  ipcMain.handle('freeapi:chatgpt-status', guarded(async () => {
    if (!available()) return { available: false, status: 'disconnected', sharing: false, account: '' };
    return { available: true, ...state(await (await runtime()).getSession()) };
  }));
  ipcMain.handle('freeapi:chatgpt-connect', guarded(async win => exclusive(win, async signal => {
    await consent(win, 'Connect your ChatGPT account?', 'Your account and plan are used only for this local Playground. No external API forwarding or automatic fallback. OpenAI receives prompts you explicitly submit. Credentials stay on this device.');
    signal.throwIfAborted();
    const client = await runtime();
    signal.throwIfAborted();
    const result = await client.signIn({ signal, reconsent: true });
    signal.throwIfAborted();
    return { available: true, ...state(result) };
  })));
  ipcMain.handle('freeapi:chatgpt-models', guarded(async win => exclusive(win, async signal => {
    const client = await runtime();
    const session = await client.getSession();
    if (session.status !== 'connected' || !session.sharing) throw new Error('Plan permission required.');
    const models = await client.listModels({ signal });
    signal.throwIfAborted();
    return models.slice(0, 1000).map(model => ({ slug: model.slug, displayName: model.displayName }));
  })));
  ipcMain.handle('freeapi:chatgpt-run', guarded(async (win, model, input) => exclusive(win, async signal => {
    if (typeof model !== 'string' || !model || model.length > 256 || typeof input !== 'string' || !input.trim() || input.length > maxInput) throw new Error('Invalid request.');
    const client = await runtime();
    const session = await client.getSession();
    if (session.status !== 'connected' || !session.sharing) throw new Error('Plan permission required.');
    const models = await client.listModels({ signal });
    if (!models.some(m => m.slug === model)) throw new Error('Model not available.');
    await consent(win, 'Use your ChatGPT plan for this prompt?', 'Model: ' + model + '\n\nPrompt:\n' + input);
    signal.throwIfAborted();
    const current = await client.getSession();
    if (current.status !== 'connected' || !current.sharing || current.profileId !== session.profileId) throw new Error('Account changed.');
    signal.throwIfAborted();
    let received = 0;
    const result = await client.streamResponse({ model, input, signal,
      onDelta: delta => { received += delta.length; if (received > maxOutput) active?.abort(); },
    });
    signal.throwIfAborted();
    if (result.text.length > maxOutput) throw new Error('Response exceeds local display limit.');
    return { text: result.text };
  })));
  ipcMain.handle('freeapi:chatgpt-cancel', guarded(async () => { active?.abort(); }));
  ipcMain.handle('freeapi:chatgpt-disconnect', guarded(async win => exclusive(win, async signal => {
    await consent(win, 'Disconnect ChatGPT?', 'The local runtime removes the selected profile credentials. You can also revoke application access from ChatGPT settings.');
    const client = await runtime();
    signal.throwIfAborted();
    await client.disconnect();
  })));
  app.on('before-quit', () => { active?.abort(); });
}
