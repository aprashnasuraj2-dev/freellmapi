import path from 'node:path';
import { existsSync } from 'node:fs';
import { app, dialog, ipcMain, powerSaveBlocker, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { desktopChannel } from './build-channel.js';

export function installExperimentalSession(getWindow: () => BrowserWindow | null, getPort: () => number): void {
  if (!desktopChannel.experimental) return;
  let block: number | undefined;
  let expiresAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  function stop() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (block !== undefined && powerSaveBlocker.isStarted(block)) powerSaveBlocker.stop(block);
    block = undefined;
    expiresAt = 0;
  }
  function status() {
    if (expiresAt && expiresAt <= Date.now()) stop();
    return { name: desktopChannel.name, version: app.getVersion(), port: getPort(),
      awakeUntil: block !== undefined && powerSaveBlocker.isStarted(block) ? expiresAt : 0,
      launcherAvailable: app.isPackaged && process.platform === 'win32' && existsSync(path.join(process.resourcesPath, 'start-claude-suraj.ps1')) };
  }
  function authorize(event: IpcMainInvokeEvent) {
    const win = getWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !event.senderFrame
      || event.senderFrame !== win.webContents.mainFrame
      || new URL(event.senderFrame.url).origin !== 'http://127.0.0.1:' + getPort()) throw Error('Local experimental dashboard required.');
    return win;
  }
  ipcMain.handle('freeapi:suraj-status', event => { authorize(event); return status(); });
  ipcMain.handle('freeapi:suraj-launcher', event => {
    authorize(event);
    if (!status().launcherAvailable) throw Error('Windows packaged launcher is unavailable.');
    shell.showItemInFolder(path.join(process.resourcesPath, 'start-claude-suraj.ps1'));
  });
  ipcMain.handle('freeapi:suraj-awake-stop', event => { authorize(event); stop(); return status(); });
  ipcMain.handle('freeapi:suraj-awake-start', async event => {
    const win = authorize(event);
    if (pending || block !== undefined) return status();
    pending = true;
    try {
      const consent = await dialog.showMessageBox(win, { type: 'question', title: desktopChannel.name,
        message: 'Keep this computer awake for up to four hours?',
        detail: 'This only requests prevention of automatic app suspension. It does not start inference, guarantee task completion or prevent manual sleep/shutdown. It may increase battery use. Keep the computer adequately powered and cooled.',
        buttons: ['Cancel','Keep awake'], defaultId: 0, cancelId: 0, noLink: true });
      if (consent.response !== 1 || win.isDestroyed()) return status();
      block = powerSaveBlocker.start('prevent-app-suspension');
      expiresAt = Date.now() + 4 * 60 * 60 * 1000;
      timer = setTimeout(stop, 4 * 60 * 60 * 1000);
      timer.unref();
      return status();
    } finally { pending = false; }
  });
  app.on('before-quit', stop);
}
