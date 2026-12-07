import path from 'node:path';
import { statSync } from 'node:fs';
import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { desktopChannel } from './build-channel.js';
import { loadConfig, saveConfig } from './config.js';

function validBrowserPath(file: unknown): file is string {
  if (typeof file !== 'string' || !path.isAbsolute(file)
    || path.basename(file).toLowerCase() !== (process.platform === 'win32' ? 'obscura.exe' : 'obscura')) return false;
  try { return statSync(file).isFile(); } catch { return false; }
}
function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535;
}
export function applyExperimentalWebSettings(): void {
  if (!desktopChannel.experimental) return;
  const config = loadConfig();
  const browser = config.obscuraExecutable;
  if (validBrowserPath(browser)) process.env.FREELLMAPI_OBSCURA_PATH ??= browser;
  process.env.FREELLMAPI_OBSCURA_PATH ??= path.join(app.getPath('userData'), 'obscura', process.platform === 'win32' ? 'obscura.exe' : 'obscura');
  if (validPort(config.searxngPort)) process.env.FREELLMAPI_SEARXNG_URL ??= 'http://127.0.0.1:' + config.searxngPort + '/search';
}

export function installExperimentalWebSettings(getWindow: () => BrowserWindow | null, getPort: () => number): void {
  if (!desktopChannel.experimental) return;
  let pending = false;
  function authorize(event: IpcMainInvokeEvent) {
    const win = getWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame
      || !event.senderFrame || new URL(event.senderFrame.url).origin !== 'http://127.0.0.1:' + getPort()) throw Error('Local dashboard required.');
    return win;
  }
  ipcMain.handle('freeapi:suraj-browser-choose', async event => {
    const win = authorize(event);
    if (pending) return false;
    pending = true;
    try {
      const result = await dialog.showOpenDialog(win, { title: 'Select your installed standard Obscura browser',
        properties: ['openFile'], ...(process.platform === 'win32' ? { filters: [{ name: 'Obscura executable', extensions: ['exe'] }] } : {}) });
      if (result.canceled || win.isDestroyed()) return false;
      const file = result.filePaths[0];
      if (!validBrowserPath(file)) throw Error('Select the official installed Obscura executable.');
      const confirm = await dialog.showMessageBox(win, { type: 'question', title: 'Use local browser',
        message: 'Allow this installed browser to read public pages?', detail: file + '\nOnly choose a trusted standard Obscura installation. Browser invocations use bounded read-only extraction, not shell commands.',
        buttons: ['Cancel','Use browser'], defaultId: 0, cancelId: 0, noLink: true });
      if (confirm.response !== 1 || win.isDestroyed()) return false;
      saveConfig({ ...loadConfig(), obscuraExecutable: file });
      process.env.FREELLMAPI_OBSCURA_PATH = file;
      return true;
    } finally { pending = false; }
  });
  ipcMain.handle('freeapi:suraj-search-port', async (event, raw: unknown) => {
    const win = authorize(event);
    if (pending) return false;
    if (raw !== null && (!validPort(raw) || raw === getPort())) throw Error('Use the port of your own SearXNG instance, not the gateway.');
    pending = true;
    try {
      const confirm = await dialog.showMessageBox(win, { type:'question', title:'Local search',
        message: raw === null ? 'Remove the saved local search connection?' : 'Connect your own local SearXNG instance?',
        detail: raw === null ? 'Ordinary configured search providers remain available.' : 'Search queries will be sent to your self-hosted JSON search service on port ' + raw + '. It must be installed and running separately.',
        buttons:['Cancel','Apply'], defaultId:0, cancelId:0, noLink:true });
      if (confirm.response !== 1 || win.isDestroyed()) return false;
      const port = raw === null ? undefined : Number(raw);
      saveConfig({ ...loadConfig(), searxngPort: port });
      if (raw === null) delete process.env.FREELLMAPI_SEARXNG_URL;
      else process.env.FREELLMAPI_SEARXNG_URL = 'http://127.0.0.1:' + raw + '/search';
      return true;
    } finally { pending = false; }
  });
}
