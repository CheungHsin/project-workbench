const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
if (process.env.DEVDOCK_DATA_DIR)
  app.setPath('userData', path.resolve(process.env.DEVDOCK_DATA_DIR));
app.setName('DevDock');
let window;
let store;
let runtime;
let portActions;
let operations;
let quitting = false;
let closing = false;
const openedForRun = new Map();

function send(payload) {
  if (window && !window.isDestroyed()) window.webContents.send('devdock:event', payload);
}
function sendLibrary() {
  send({ type: 'library', state: store.snapshot() });
}
function projectById(id) {
  const project = store.snapshot().projects.find((item) => item.id === id);
  if (!project) throw new Error('项目不存在');
  return project;
}

/** 校验发送者，所有命令只接受主窗口自身的顶层页面请求。 */
function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      if (
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame
      )
        throw new Error('无效的操作来源');
      return { ok: true, data: await callback(...args) };
    } catch (error) {
      return { ok: false, error: error.message || '操作失败', code: error.code };
    }
  });
}

/** 配置与端口修改互斥，启动链由操作协调器处理取消和替换。 */
function withProjectLock(id, callback) {
  return operations.withLock(id, callback);
}

/** 关闭等待和真正卸载之间也拒绝新启动，草稿取消关闭后恢复操作。 */
function assertAppOpen(code = 'APP_CLOSING') {
  if (!closing && !quitting) return;
  const error = new Error('应用正在关闭，请取消关闭后再操作');
  error.code = code;
  throw error;
}

function registerHandlers(detectProject, isActive, readProjectInfo, configFiles) {
  handle('library:get', () => ({
    ...store.snapshot(),
    runtimes: runtime.snapshots(),
    desktop: true,
    dataFile: store.file,
    version: app.getVersion(),
    appVersion: app.getVersion(),
  }));
  handle('project:choose', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: '选择项目文件夹',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : detectProject(result.filePaths[0]);
  });
  handle('project:detect', detectProject);
  handle('project:info', (id) => readProjectInfo(projectById(id)));
  handle('project:config-list', (id) => configFiles.listProjectConfigs(projectById(id)));
  handle('project:config-read', (id, name) => configFiles.readProjectConfig(projectById(id), name));
  handle('project:config-save', (id, input) => {
    assertAppOpen('CONFIG_APP_CLOSING');

    return operations.write(id, async () => {
      const project = projectById(id);
      if (isActive(runtime.snapshot(id).status)) {
        const error = new Error('请先停止项目，再保存环境变量或配置文件');
        error.code = 'CONFIG_PROJECT_RUNNING';
        throw error;
      }
      return configFiles.saveProjectConfig(project, input);
    });
  });
  handle('project:save', async (input) =>
    withProjectLock(input?.id || 'new-project', async () => {
      if (input?.id && isActive(runtime.snapshot(input.id).status))
        throw new Error('请先停止项目再修改配置');
      const result = await store.saveProject(input);
      sendLibrary();
      return result;
    }),
  );
  handle('project:remove', async (id) =>
    withProjectLock(id, async () => {
      if (isActive(runtime.snapshot(id).status)) throw new Error('请先停止项目再移除');
      await store.removeProject(id);
      sendLibrary();
    }),
  );
  handle('project:favorite', async (id, favorite) => {
    await store.setFavorite(id, favorite);
    sendLibrary();
  });
  handle('project:start', (id) => {
    assertAppOpen();
    return operations.start(id);
  });
  handle('project:stop', (id) => operations.stop(id));
  handle('project:restart', (id) => {
    assertAppOpen();
    return operations.start(id, true);
  });
  handle('project:stop-all', () => operations.stopAll());
  handle('project:port-info', (id, port, serviceId) => portActions.diagnose(id, port, serviceId));
  handle('project:terminate-port-owner', (id, expected) =>
    withProjectLock(id, () => portActions.terminateOwner(id, expected)),
  );
  handle('project:release-port-and-start', (id, port, serviceId) => {
    assertAppOpen();
    return operations.launch(id, (signal) =>
      portActions.releaseAndStart(id, port, signal, serviceId),
    );
  });
  handle('project:logs', (id) => {
    projectById(id);
    return runtime.logs(id);
  });
  handle('project:clear-logs', (id) => {
    projectById(id);
    runtime.clearLogs(id);
  });
  handle('project:open-folder', async (id) => {
    const error = await shell.openPath(projectById(id).path);
    if (error) throw new Error(error);
  });
  handle('project:open-url', async (id) => {
    projectById(id);
    const state = runtime.snapshot(id);
    if (!['running', 'partial'].includes(state.status) || !state.url)
      throw new Error('等待日志输出本地访问地址后再打开');
    await shell.openExternal(state.url);
  });
  handle('category:save', async (input) => {
    const result = await store.saveCategory(input);
    sendLibrary();
    return result;
  });
  handle('category:remove', async (id) => {
    await store.removeCategory(id);
    sendLibrary();
  });
  handle('settings:save', async (input) => {
    await store.saveSettings(input);
    sendLibrary();
  });
  handle('environment:check', checkEnvironment);
  handle('library:export', async () => {
    const result = await dialog.showSaveDialog(window, {
      title: '导出项目配置',
      defaultPath: 'DevDock-projects.json',
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
    });
    if (result.canceled) return null;
    await fs.writeFile(result.filePath, JSON.stringify(store.snapshot(), null, 2), 'utf8');
    return result.filePath;
  });
  handle('library:import', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: '导入项目配置',
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (result.canceled) return null;
    const file = result.filePaths[0];
    if ((await fs.stat(file)).size > 4 * 1024 * 1024) throw new Error('配置文件超过 4 MB');
    const imported = await store.importLibrary(JSON.parse(await fs.readFile(file, 'utf8')));
    sendLibrary();
    return imported;
  });
}

/** 有超时的工具版本检测，不执行项目代码或安装依赖。 */
async function checkEnvironment() {
  const tools = [
    ['Node.js', 'node'],
    ['npm', 'npm'],
    ['pnpm', 'pnpm'],
    ['Yarn', 'yarn'],
    ['Bun', 'bun'],
    ['Python', 'python'],
    ['uv', 'uv'],
    ['Java', 'java'],
    ['Maven', 'mvn'],
    ['Gradle', 'gradle'],
    ['Go', 'go'],
    ['Rust / Cargo', 'cargo'],
    ['.NET', 'dotnet'],
    ['PHP', 'php'],
  ];
  return Promise.all(
    tools.map(
      ([name, executable]) =>
        new Promise((resolve) => {
          let child;
          let output = '';
          let finished = false;
          let timer;
          const finish = (available) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            resolve({
              name,
              executable,
              available,
              version: available
                ? output.trim().split(/\r?\n/).find(Boolean)?.slice(0, 160) || '已安装'
                : '未在 PATH 中找到',
            });
          };
          try {
            child = spawn(`${executable} ${executable === 'java' ? '-version' : '--version'}`, {
              cwd: app.getPath('userData'),
              shell: true,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            child.stdout.on('data', (chunk) => {
              output = (output + chunk.toString()).slice(-2000);
            });
            child.stderr.on('data', (chunk) => {
              output = (output + chunk.toString()).slice(-2000);
            });
            child.once('error', () => finish(false));
            child.once('close', (code) => finish(code === 0));
            timer = setTimeout(() => {
              child.kill();
              finish(false);
            }, 5000);
          } catch {
            finish(false);
          }
        }),
    ),
  );
}

/** 等待已提交的保存请求，再停止受管理进程，失败时保留窗口和草稿。 */
async function requestQuit(event) {
  if (quitting) return;
  if (!operations?.activeIds().length && !operations?.isWriting()) {
    quitting = true;
    return;
  }
  event.preventDefault();
  if (closing) return;
  closing = true;
  try {
    await operations.waitForWrites();
    if (operations.activeIds().length) {
      const result = await dialog.showMessageBox(window, {
        type: 'question',
        title: '退出项目坞',
        message: `还有 ${operations.activeIds().length} 个项目正在运行`,
        detail: '退出会停止由项目坞启动的进程。',
        buttons: ['取消', '停止项目并退出'],
        defaultId: 0,
        cancelId: 0,
      });
      if (result.response !== 1) return;
      await operations.stopAll();
    }
    quitting = true;
    app.quit();
  } catch (error) {
    dialog.showErrorBox('暂时无法退出项目坞', error.message);
  } finally {
    closing = false;
  }
}

/** 渲染器因未保存草稿取消关闭时，恢复主进程的保存和正常退出能力。 */
function resetPreventedQuit() {
  quitting = false;
  closing = false;
}
/** 以受限的自定义协议加载构建产物，拒绝跨目录资源访问。 */
function installProtocol() {
  const base = path.join(__dirname, '../dist');
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    if (url.host !== 'devdock') return new Response('Forbidden', { status: 403 });
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    const file = path.resolve(base, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!file.startsWith(base + path.sep)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

async function boot() {
  const { ProjectStore } = await import('./core/store.js');
  const { ProjectRuntime, isActive } = await import('./core/runtime.js');
  const { detectProject } = await import('./core/detector.js');
  const { readProjectInfo } = await import('./core/project-info.js');
  const configFiles = await import('./core/project-config.js');
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  store = await ProjectStore.open(path.join(app.getPath('userData'), 'projects.json'));
  const { ProjectServiceRuntime } = await import('./core/service-runtime.js');
  runtime = new ProjectServiceRuntime({
    runtime: new ProjectRuntime({ checkPort: (project) => portActions.checkBeforeStart(project) }),
    projectById,
  });
  const { WindowsPortInspector } = await import('./core/ports.js');
  const { PortActions } = await import('./core/port-actions.js');
  const { ProjectOperations } = await import('./core/project-operations.js');
  operations = new ProjectOperations({ runtime, projectById });
  portActions = new PortActions({
    inspector: new WindowsPortInspector({ cwd: app.getPath('userData') }),
    runtime,
    projectById,
    stopManaged: (targetId, callerId, serviceId) =>
      targetId === callerId
        ? runtime.stopService(targetId, serviceId)
        : operations.stopService(targetId, serviceId),
    confirm: async (owners, port, starting) => {
      const detail = owners
        .map((owner) =>
          [
            'PID ' + owner.pid + ' · ' + owner.name,
            owner.managedProjectName ? '项目坞项目：' + owner.managedProjectName : '本机占用进程',
            owner.managedServiceName ? '服务：' + owner.managedServiceName : '',
            owner.executablePath || '',
            (owner.commandLine || '').slice(0, 500),
          ]
            .filter(Boolean)
            .join('\n'),
        )
        .join('\n\n');
      const result = await dialog.showMessageBox(window, {
        type: 'warning',
        title: starting ? '释放端口并启动' : '结束占用进程',
        message: '端口 ' + port + ' 被 ' + owners.length + ' 个进程占用',
        detail: detail + '\n\n将结束这些进程及其子进程。请确认它们可以关闭。',
        buttons: ['取消', starting ? '结束占用并启动项目' : '结束占用进程'],
        defaultId: 0,
        cancelId: 0,
      });
      return result.response === 1;
    },
  });
  installProtocol();
  Menu.setApplicationMenu(null);
  window = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 960,
    minHeight: 680,
    title: '项目坞 · DevDock',
    backgroundColor: '#f7f8fa',
    icon: path.join(__dirname, '../build/icon.ico'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.once('ready-to-show', () => window.show());
  window.on('close', requestQuit);
  window.webContents.on('will-prevent-unload', resetPreventedQuit);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  registerHandlers(detectProject, isActive, readProjectInfo, configFiles);
  runtime.on('started', async (id) => {
    try {
      await store.markStarted(id);
      sendLibrary();
    } catch (error) {
      send({ type: 'notice', message: `项目已启动，但启动记录保存失败：${error.message}` });
    }
  });
  runtime.on('event', (payload) => {
    send(payload);
    if (payload.type !== 'runtime') return;
    const state = payload.runtime;
    const project = store.snapshot().projects.find((item) => item.id === payload.projectId);
    if (
      project?.autoOpen &&
      ['running', 'partial'].includes(state.status) &&
      state.url &&
      openedForRun.get(project.id) !== state.startedAt
    ) {
      openedForRun.set(project.id, state.startedAt);
      shell
        .openExternal(state.url)
        .catch((error) => send({ type: 'notice', message: `无法打开网页：${error.message}` }));
    }
  });
  const developmentUrl = process.env.DEVDOCK_RENDERER_URL;
  if (developmentUrl && !app.isPackaged) {
    const url = new URL(developmentUrl);
    if (url.origin !== 'http://127.0.0.1:5173') throw new Error('无效的开发页面地址');
    await window.loadURL(url.toString());
  } else await window.loadURL('app://devdock/index.html');
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  });
  app.on('window-all-closed', () => app.quit());
  app
    .whenReady()
    .then(boot)
    .catch((error) => {
      dialog.showErrorBox('项目坞启动失败', error.message);
      quitting = true;
      app.quit();
    });
}
