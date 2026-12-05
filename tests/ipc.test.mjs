import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { ProjectOperations } from '../electron/core/project-operations.js';

const require = createRequire(import.meta.url);
const mainSource = await fs.readFile(new URL('../electron/main.cjs', import.meta.url), 'utf8');

/** 只在 VM 中注册 IPC，替换 Electron 入口，不创建窗口或执行 boot。 */
function ipcHarness() {
  const handlers = new Map();
  const lifecycle = { quit: 0, errors: [] };
  const electron = {
    protocol: { registerSchemesAsPrivileged() {} },
    app: {
      setName() {},
      requestSingleInstanceLock: () => false,
      quit() {
        lifecycle.quit++;
      },
      setPath() {},
    },
    dialog: {
      showMessageBox: async () => ({ response: 1 }),
      showErrorBox: (title, message) => lifecycle.errors.push({ title, message }),
    },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
  };
  const context = vm.createContext({
    require: (name) => (name === 'electron' ? electron : require(name)),
    process: { env: {} },
  });
  vm.runInContext(
    mainSource +
      `
    globalThis.bind = (provided) => {
      runtime = provided.runtime;
      operations = provided.operations;
      portActions = provided.portActions;
      store = provided.store;
      window = provided.window;
      registerHandlers(() => {}, (status) => ['starting', 'running', 'stopping', 'partial'].includes(status), provided.readProjectInfo, provided.configFiles);
    };
    globalThis.quitForTest = requestQuit;
    globalThis.resetQuitForTest = resetPreventedQuit;
  `,
    context,
  );
  lifecycle.quit = 0;
  const project = { id: 'one', path: 'configured-directory', command: 'npm run dev' };
  const calls = [];
  const runtime = {
    activeIds: () => [],
    snapshot: () => ({ status: 'stopped' }),
    async stop() {
      calls.push('stop');
    },
    async stopAll() {
      calls.push('stopAll');
    },
    async start() {
      calls.push('start');
      return { status: 'running' };
    },
  };
  const operations = new ProjectOperations({ runtime, projectById: () => project });
  const window = { webContents: { mainFrame: {} } };
  const portActions = {};
  const configFiles = {
    async listProjectConfigs(target) {
      calls.push(`config:list:${target.id}`);
      return { files: [{ name: '.env', kind: 'env', editable: true }] };
    },
    async readProjectConfig(target, name) {
      calls.push(`config:read:${target.id}:${name}`);
      return { name, content: '', revision: 'known', exists: true, kind: 'env' };
    },
    async saveProjectConfig(target, input) {
      calls.push(`config:save:${target.id}:${input.name}`);
      return { name: input.name, revision: 'saved', exists: true };
    },
  };
  context.bind({
    runtime,
    operations,
    portActions,
    configFiles,
    store: { snapshot: () => ({ projects: [project] }) },
    window,
    readProjectInfo: async (target) => ({ title: 'README 标题', path: target.path }),
  });
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const invoke = (channel, ...args) => handlers.get(channel)(event, ...args);
  return {
    runtime,
    calls,
    invoke,
    handlers,
    operations,
    portActions,
    configFiles,
    lifecycle,
    tryQuit: context.quitForTest,
    resetQuit: context.resetQuitForTest,
  };
}

test('IPC 的停止与重启走取消协调器，旧启动返回明确取消结果', async () => {
  const { runtime, calls, invoke } = ipcHarness();
  let release;
  let count = 0;
  runtime.stop = () =>
    ++count === 1
      ? new Promise((resolve) => {
          release = resolve;
        })
      : Promise.resolve();
  const starting = invoke('project:start', 'one');
  assert.equal((await invoke('project:stop', 'one')).ok, true);
  const cancelled = await starting;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'ABORT_ERR');
  assert.equal((await invoke('project:restart', 'one')).ok, true);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter((item) => item === 'start').length, 1);
});

test('IPC 端口启动在取消后不复活进程，详情只接受已保存项目 ID', async () => {
  const { calls, invoke, portActions } = ipcHarness();
  let release;
  portActions.releaseAndStart = async (id, port, signal) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    signal.throwIfAborted();
    calls.push('unexpected-start');
  };
  const starting = invoke('project:release-port-and-start', 'one', 3000);
  await invoke('project:stop-all');
  assert.equal((await starting).code, 'ABORT_ERR');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.includes('unexpected-start'), false);
  const info = await invoke('project:info', 'one');
  assert.equal(info.data.title, 'README 标题');
  assert.equal(info.data.path, 'configured-directory');
  assert.equal((await invoke('project:info', 'missing')).ok, false);
});

test('子页面或其他窗口不能调用进程管理 IPC', async () => {
  const { handlers, calls } = ipcHarness();
  const result = await handlers.get('project:start')({ sender: {}, senderFrame: {} }, 'one');
  assert.equal(result.ok, false);
  assert.match(result.error, /无效的操作来源/);
  assert.equal(calls.length, 0);
});

test('preload 保留取消错误码并暴露有限的项目详情方法', async () => {
  const source = await fs.readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  let api;
  const channels = [];
  vm.runInNewContext(source, {
    require: (name) => {
      assert.equal(name, 'electron');
      return {
        contextBridge: {
          exposeInMainWorld: (key, bridge) => {
            api = bridge;
          },
        },
        ipcRenderer: {
          invoke: async (channel) => {
            channels.push(channel);
            return channel === 'project:info'
              ? { ok: true, data: { title: '介绍' } }
              : { ok: false, error: '已取消启动操作', code: 'ABORT_ERR' };
          },
        },
      };
    },
  });
  await assert.rejects(api.startProject('one'), { code: 'ABORT_ERR' });
  assert.equal((await api.getProjectInfo('one')).title, '介绍');
  assert.deepEqual(channels, ['project:start', 'project:info']);
});

test('配置 IPC 仅作用于已保存项目，运行中可读但拒绝保存', async () => {
  const { runtime, calls, invoke } = ipcHarness();
  assert.equal((await invoke('project:config-list', 'one')).data.files[0].name, '.env');
  runtime.snapshot = () => ({ status: 'running', pid: 9000 });
  assert.equal((await invoke('project:config-read', 'one', '.env')).ok, true);
  const result = await invoke('project:config-save', 'one', {
    name: '.env',
    content: '',
    revision: 'known',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONFIG_PROJECT_RUNNING');
  assert.equal(
    calls.some((entry) => entry.startsWith('config:save:')),
    false,
  );
  assert.equal((await invoke('project:config-list', 'missing')).ok, false);
  assert.equal((await invoke('project:config-read', 'missing', '.env')).ok, false);
  assert.equal((await invoke('project:config-save', 'missing', {})).ok, false);
});

test('配置保存期间阻止新启动，保存结束后不自动启动且释放互斥锁', async () => {
  const { calls, invoke, configFiles } = ipcHarness();
  let release;
  configFiles.saveProjectConfig = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const saving = invoke('project:config-save', 'one', {
    name: '.env.local',
    content: '',
    revision: null,
  });
  const starting = await invoke('project:start', 'one');
  assert.equal(starting.ok, false);
  assert.match(starting.error, /其他操作/);
  assert.equal(calls.includes('start'), false);
  release({ name: '.env.local', revision: 'saved' });
  assert.equal((await saving).ok, true);
  assert.equal(calls.includes('start'), false);
  assert.equal((await invoke('project:start', 'one')).ok, true);
});

test('配置保存的文件冲突错误码透传，失败后释放锁允许重试', async () => {
  const { calls, invoke, configFiles } = ipcHarness();
  configFiles.saveProjectConfig = async () => {
    throw Object.assign(new Error('文件已被外部修改，请重新读取后再保存'), {
      code: 'CONFIG_CONFLICT',
    });
  };
  const result = await invoke('project:config-save', 'one', {
    name: '.env',
    content: '',
    revision: 'known',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONFIG_CONFLICT');
  assert.equal(calls.includes('start'), false);
  configFiles.saveProjectConfig = async () => ({ revision: 'saved' });
  assert.equal(
    (await invoke('project:config-save', 'one', { name: '.env', content: '', revision: 'known' }))
      .ok,
    true,
  );
});

test('配置正文和保存接口不能被其他窗口或子页面调用', async () => {
  const { handlers, calls } = ipcHarness();
  for (const channel of ['project:config-list', 'project:config-read', 'project:config-save']) {
    const response = await handlers.get(channel)({ sender: {}, senderFrame: {} }, 'one', '.env');
    assert.equal(response.ok, false);
    assert.match(response.error, /无效的操作来源/);
  }
  assert.deepEqual(calls, []);
});

test('启动链尚未完成时拒绝配置写入，停止取消后恢复保存', async () => {
  const { invoke, operations } = ipcHarness();
  const pending = operations.launch('one', () => new Promise(() => {}));
  const cancelled = assert.rejects(pending, { code: 'ABORT_ERR' });
  const result = await invoke('project:config-save', 'one', {
    name: '.env',
    content: '',
    revision: 'known',
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /其他操作/);
  await invoke('project:stop', 'one');
  await cancelled;
  assert.equal(
    (await invoke('project:config-save', 'one', { name: '.env', content: '', revision: 'known' }))
      .ok,
    true,
  );
});

test('preload 仅暴露三个配置接口并按原样传递项目标识与保存版本', async () => {
  const source = await fs.readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  let api;
  const calls = [];
  vm.runInNewContext(source, {
    require: () => ({
      contextBridge: {
        exposeInMainWorld: (name, bridge) => {
          api = bridge;
        },
      },
      ipcRenderer: {
        invoke: async (channel, ...args) => {
          calls.push({ channel, args });
          return { ok: true, data: { revision: 'next' } };
        },
      },
    }),
  });
  const input = { name: '.env.local', content: '', revision: null };
  await api.listProjectConfigs('one');
  await api.readProjectConfig('one', '.env');
  assert.equal((await api.saveProjectConfig('one', input)).revision, 'next');
  assert.deepEqual(calls, [
    { channel: 'project:config-list', args: ['one'] },
    { channel: 'project:config-read', args: ['one', '.env'] },
    { channel: 'project:config-save', args: ['one', input] },
  ]);
  assert.equal(api.readFile, undefined);
  assert.equal(api.writeFile, undefined);
});

test('关闭窗口等待配置保存完成，关闭等待期间拒绝新的保存请求', async () => {
  const { invoke, configFiles, lifecycle, tryQuit, operations } = ipcHarness();
  let release;
  configFiles.saveProjectConfig = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const input = { name: '.env', content: '', revision: 'known' };
  const saving = invoke('project:config-save', 'one', input);
  assert.equal(operations.isWriting(), true);
  let prevented = false;
  const closing = tryQuit({
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(lifecycle.quit, 0);
  assert.equal((await invoke('project:config-save', 'one', input)).code, 'CONFIG_APP_CLOSING');
  release({ revision: 'saved' });
  assert.equal((await saving).ok, true);
  await closing;
  assert.equal(lifecycle.quit, 1);
  assert.equal(operations.isWriting(), false);
});

test('关闭等待期间保存失败保留窗口，失败结束后允许重新保存', async () => {
  const { invoke, configFiles, lifecycle, tryQuit } = ipcHarness();
  let rejectSave;
  configFiles.saveProjectConfig = () =>
    new Promise((resolve, reject) => {
      rejectSave = reject;
    });
  const input = { name: '.env', content: '', revision: 'known' };
  const saving = invoke('project:config-save', 'one', input);
  const closing = tryQuit({ preventDefault() {} });
  rejectSave(Object.assign(new Error('配置文件已被外部修改'), { code: 'CONFIG_CONFLICT' }));
  assert.equal((await saving).code, 'CONFIG_CONFLICT');
  await closing;
  assert.equal(lifecycle.quit, 0);
  assert.equal(lifecycle.errors.length, 1);
  configFiles.saveProjectConfig = async () => ({ revision: 'saved' });
  assert.equal((await invoke('project:config-save', 'one', input)).ok, true);
});

test('草稿取消关闭后重置主进程退出标记，保存与后续退出继续可用', async () => {
  const { invoke, tryQuit, resetQuit, lifecycle } = ipcHarness();
  await tryQuit({ preventDefault() {} });
  const input = { name: '.env', content: '', revision: 'known' };
  assert.equal((await invoke('project:config-save', 'one', input)).code, 'CONFIG_APP_CLOSING');
  resetQuit();
  assert.equal((await invoke('project:config-save', 'one', input)).ok, true);
  await tryQuit({ preventDefault() {} });
  assert.equal(lifecycle.quit, 0, '无运行实例时允许原始关闭事件继续，不重复调用quit');
});

test('关闭阶段拒绝排队的启动、重启及释放启动，取消关闭后恢复', async () => {
  const { invoke, tryQuit, resetQuit, calls, portActions } = ipcHarness();
  portActions.releaseAndStart = async () => {
    calls.push('release-start');
  };
  await tryQuit({ preventDefault() {} });
  for (const method of ['project:start', 'project:restart', 'project:release-port-and-start']) {
    const result = await invoke(method, 'one', 3000);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'APP_CLOSING');
  }
  assert.deepEqual(calls, []);
  resetQuit();
  assert.equal((await invoke('project:start', 'one')).ok, true);
  assert.equal(calls.includes('start'), true);
});

test('多服务端口 IPC 保留服务标识，启动取消 signal 与服务参数不会错位', async () => {
  const { invoke, portActions } = ipcHarness();
  const received = [];
  portActions.diagnose = async (...args) => {
    received.push(args);
    return { port: 5175, serviceId: args[2], owners: [] };
  };
  portActions.releaseAndStart = async (id, port, signal, serviceId) => {
    assert.equal(signal.aborted, false);
    received.push([id, port, serviceId]);
    return { cancelled: false, port, serviceId };
  };
  const info = await invoke('project:port-info', 'one', undefined, 'frontend');
  assert.equal(info.ok, true);
  assert.equal(info.data.serviceId, 'frontend');
  const result = await invoke('project:release-port-and-start', 'one', 5175, 'frontend');
  assert.equal(result.ok, true);
  assert.equal(result.data.serviceId, 'frontend');
  assert.deepEqual(received, [
    ['one', undefined, 'frontend'],
    ['one', 5175, 'frontend'],
  ]);
});

test('前后端部分运行时仍锁定配置与移除，普通启动不停止健康服务', async () => {
  const { invoke, runtime, calls } = ipcHarness();
  runtime.snapshot = () => ({ status: 'partial', pid: 9000 });
  assert.equal((await invoke('project:save', { id: 'one' })).ok, false);
  assert.equal((await invoke('project:remove', 'one')).ok, false);
  const saved = await invoke('project:config-save', 'one', {
    name: '.env',
    content: '',
    revision: 'known',
  });
  assert.equal(saved.code, 'CONFIG_PROJECT_RUNNING');
  assert.equal((await invoke('project:start', 'one')).ok, true);
  assert.equal(calls.includes('stop'), false);
  assert.equal(calls.includes('start'), true);
});
