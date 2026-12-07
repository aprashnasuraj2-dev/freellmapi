import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { installChatGPTPlan } from './chatgpt-plan.js';

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  consent: vi.fn(async () => ({ response: 1 })),
  encryption: vi.fn(() => true),
  openExternal: vi.fn(async () => {}),
}));
vi.mock('electron', () => ({
  app: { isReady: () => true, getPath: () => '/fixture/user-data', on: vi.fn() },
  dialog: { showMessageBox: mocks.consent },
  ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) },
  safeStorage: {
    isEncryptionAvailable: mocks.encryption,
    getSelectedStorageBackend: () => 'fixture-secure',
    encryptString: (text: string) => Buffer.from(text),
    decryptString: (data: Buffer) => data.toString(),
  },
  shell: { openExternal: mocks.openExternal },
}));

const authorized = { status: 'connected', sharing: true, profileId: 'fixture-profile',
  identity: { email: 'fixture@example.invalid' }, accessToken: 'MUST_NOT_REACH_RENDERER' };
const modelList = [{ slug: 'fixture-model', displayName: 'Fixture' }];
function fixture() {
  const frame = { url: 'http://127.0.0.1:31415/' };
  const contents = { mainFrame: frame };
  const win = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const client = {
    getSession: vi.fn(async () => authorized),
    signIn: vi.fn(async () => authorized),
    listModels: vi.fn(async () => modelList),
    disconnect: vi.fn(async () => {}),
    streamResponse: vi.fn(async (_options: { model: string; input: string; signal: AbortSignal; onDelta: (delta: string) => void }) => ({ text: 'fixture result' })),
  };
  const createChatGPT = vi.fn((_config: unknown) => client);
  const loadSdk = vi.fn(async () => ({ createChatGPT }));
  installChatGPTPlan(() => win as unknown as BrowserWindow, () => 31415, loadSdk);
  const call = (name: string, ...args: unknown[]) => mocks.handlers.get('freeapi:chatgpt-' + name)!(event, ...args);
  return { win, frame, client, event, call, createChatGPT, loadSdk };
}

describe('desktop ChatGPT plan IPC boundary', () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.consent.mockReset().mockResolvedValue({ response: 1 });
    mocks.encryption.mockReset().mockReturnValue(true);
    vi.stubEnv('FREELLMAPI_SIWC_DEVKIT_ENTRY', fileURLToPath(import.meta.url));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('fails closed without protected storage and does not load the SDK', async () => {
    mocks.encryption.mockReturnValue(false);
    const f = fixture();
    expect(await f.call('status')).toMatchObject({ available: false, sharing: false });
    expect(f.loadSdk).not.toHaveBeenCalled();
  });
  it('refuses other frames and origins before touching the SDK', async () => {
    const f = fixture();
    f.frame.url = 'https://example.invalid/';
    await expect(f.call('status')).rejects.toThrow();
    expect(f.loadSdk).not.toHaveBeenCalled();
    f.frame.url = 'http://127.0.0.1:31415/';
    await expect(mocks.handlers.get('freeapi:chatgpt-status')!({ ...f.event, senderFrame: {} } as IpcMainInvokeEvent)).rejects.toThrow();
    expect(f.loadSdk).not.toHaveBeenCalled();
  });
  it('projects session status without returning credentials', async () => {
    const f = fixture();
    const result = await f.call('status');
    expect(result).toEqual({ available: true, status: 'connected', sharing: true, account: 'fixture@example.invalid' });
    expect(JSON.stringify(result)).not.toContain(authorized.accessToken);
    expect(f.client.streamResponse).not.toHaveBeenCalled();
  });
  it('does not sign in when native consent is declined', async () => {
    const f = fixture();
    mocks.consent.mockResolvedValue({ response: 0 });
    await expect(f.call('connect')).rejects.toThrow();
    expect(f.loadSdk).not.toHaveBeenCalled();
  });
  it('requires plan permission, exact model visibility, and native request consent', async () => {
    const f = fixture();
    f.client.getSession.mockResolvedValueOnce({ ...authorized, sharing: false });
    await expect(f.call('run', 'fixture-model', 'prompt')).rejects.toThrow();
    await expect(f.call('run', 'unknown-model', 'prompt')).rejects.toThrow();
    mocks.consent.mockResolvedValueOnce({ response: 0 });
    await expect(f.call('run', 'fixture-model', 'prompt')).rejects.toThrow();
    expect(f.client.streamResponse).not.toHaveBeenCalled();
    expect(await f.call('run', 'fixture-model', 'prompt')).toEqual({ text: 'fixture result' });
    expect(f.client.streamResponse).toHaveBeenCalledTimes(1);
    expect(f.client.streamResponse.mock.calls[0][0]).toMatchObject({ model: 'fixture-model', input: 'prompt' });
  });
  it('cancels the current operation when the dashboard closes', async () => {
    const f = fixture();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    f.client.streamResponse.mockImplementation(({ signal }) => {
      started();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    });
    const running = f.call('run', 'fixture-model', 'prompt');
    const rejected = expect(running).rejects.toThrow();
    await ready;
    f.win.emit('closed');
    await rejected;
    expect(f.client.streamResponse.mock.calls[0][0].signal.aborted).toBe(true);
  });
});
