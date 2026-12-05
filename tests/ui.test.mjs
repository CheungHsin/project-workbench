import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
for (const key of [
  'window',
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'Node',
  'MutationObserver',
])
  globalThis[key] =
    key === 'window' ? dom.window : key === 'document' ? dom.window.document : dom.window[key];
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: App } = await import('../.tmp/ui-test/App.mjs');
const categories = [
  { id: 'web', name: '网页应用', color: '#f47742' },
  { id: 'service', name: '后端服务', color: '#6b8cf7' },
];
const makeProject = (id, extra = {}) => ({
  id,
  name: id === 'one' ? '网站前端' : '数据 API',
  path: path.resolve(`.tmp/${id}`),
  command: 'npm run dev',
  categoryId: id === 'one' ? 'web' : 'service',
  technology: id === 'one' ? 'React' : 'Python',
  description: '测试项目',
  tags: [],
  updatedAt: new Date().toISOString(),
  favorite: false,
  ...extra,
});

/** 使用受控桥模拟主进程事件，验证界面行为而不启动 Electron。 */
function mockBridge(projects = []) {
  const listeners = new Set();
  const state = {
    projects: structuredClone(projects),
    categories: structuredClone(categories),
    settings: { view: 'grid', sort: 'updated' },
    desktop: true,
    dataFile: path.resolve('.tmp/projects.json'),
  };
  const runtimes = {};
  const calls = [];
  const emit = (event) => listeners.forEach((listener) => listener(event));
  const library = () => emit({ type: 'library', state: structuredClone(state) });
  const bridge = {
    state,
    calls,
    emit,
    async getState() {
      return { ...structuredClone(state), runtimes: structuredClone(runtimes) };
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async chooseFolder() {
      calls.push('choose');
      return {
        path: path.resolve('.tmp/chosen'),
        name: '新导入的项目',
        technology: 'React',
        packageManager: 'pnpm',
        tags: ['pnpm', 'Vite'],
        commands: [{ label: 'dev', command: 'pnpm run dev' }],
        defaultCommand: 'pnpm run dev',
        subprojects: [],
        warnings: [],
      };
    },
    async saveProject(input) {
      calls.push('save');
      const project = { ...input, id: input.id || 'imported', updatedAt: new Date().toISOString() };
      const existing = state.projects.findIndex((item) => item.id === project.id);
      if (existing >= 0) state.projects[existing] = project;
      else state.projects.push(project);
      library();
      return project;
    },
    async saveSettings(input) {
      state.settings = { ...state.settings, ...input };
      library();
    },
    async setFavorite(id, favorite) {
      state.projects.find((project) => project.id === id).favorite = favorite;
      library();
    },
    async startProject(id) {
      calls.push(`start:${id}`);
      runtimes[id] = {
        status: 'running',
        pid: 12345,
        url: 'http://localhost:5173/',
        startedAt: new Date().toISOString(),
      };
      emit({ type: 'runtime', projectId: id, runtime: runtimes[id] });
      return runtimes[id];
    },
    async stopProject(id) {
      calls.push(`stop:${id}`);
      runtimes[id] = { status: 'stopped', pid: null, url: '' };
      emit({ type: 'runtime', projectId: id, runtime: runtimes[id] });
    },
    async getLogs() {
      return [];
    },
    async clearLogs(id) {
      emit({ type: 'logs-cleared', projectId: id });
    },
    async removeProject(id) {
      calls.push(`remove:${id}`);
      state.projects = state.projects.filter((project) => project.id !== id);
      library();
    },
    async removeCategory(id) {
      state.categories = state.categories.filter((category) => category.id !== id);
      library();
    },
  };
  return bridge;
}
async function mount(t, bridge) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await React.act(async () => root.render(React.createElement(App, { bridge })));
  t.after(async () => {
    await React.act(async () => root.unmount());
    container.remove();
  });
  return container;
}
const byLabel = (container, label) => container.querySelector(`[aria-label="${label}"]`);
const byText = (container, text) =>
  [...container.querySelectorAll('button')].find((button) => button.textContent.trim() === text);
async function click(button) {
  assert.ok(button, '操作按钮必须存在');
  await React.act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}
async function type(input, value) {
  const prototype =
    input.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set;
  await React.act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('空库导入：原生选择器填充命令，保存后显示真实记录且不启动', async (t) => {
  const bridge = mockBridge();
  const container = await mount(t, bridge);
  assert.match(container.textContent, /给你的项目，一个新家/);
  await click(byText(container, '导入项目'));
  await click(byText(container, '选择文件夹'));
  assert.equal(container.querySelector('.command-input').value, 'pnpm run dev');
  await React.act(async () =>
    container
      .querySelector('#project-form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  assert.equal(container.querySelectorAll('.project-card').length, 1);
  assert.equal(container.querySelector('.project-card h3').textContent, '新导入的项目');
  assert.deepEqual(bridge.calls, ['choose', 'save']);
  assert.equal(container.querySelector('[role="dialog"]'), null);
});

test('搜索名称与路径、分类筛选以及卡片列表切换', async (t) => {
  const bridge = mockBridge([makeProject('one'), makeProject('two')]);
  const container = await mount(t, bridge);
  assert.equal(container.querySelectorAll('.project-card').length, 2);
  await type(byLabel(container, '搜索项目'), '.tmp/two'.replaceAll('/', path.sep));
  assert.equal(container.querySelectorAll('.project-card').length, 1);
  assert.equal(container.querySelector('.project-card h3').textContent, '数据 API');
  await click(byLabel(container, '清空搜索'));
  await click(
    [...container.querySelectorAll('.category-nav')].find((button) =>
      button.textContent.includes('网页应用'),
    ),
  );
  assert.equal(container.querySelectorAll('.project-card').length, 1);
  await click(byLabel(container, '列表视图'));
  assert.equal(container.querySelectorAll('.project-row').length, 1);
  assert.equal(bridge.state.settings.view, 'list');
});

test('启动事件更新状态、日志抽屉和正在运行筛选，停止后计数归零', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  const container = await mount(t, bridge);
  await click(byLabel(container, '启动网站前端'));
  assert.ok(container.querySelector('.log-drawer'));
  assert.match(container.querySelector('.log-summary').textContent, /运行中/);
  assert.deepEqual(bridge.calls, ['start:one']);
  await click(byText(container.querySelector('.log-drawer'), '停止'));
  assert.deepEqual(bridge.calls, ['start:one', 'stop:one']);
  await click(byLabel(container.querySelector('.log-drawer'), '关闭弹窗'));
  await click(
    [...container.querySelectorAll('[aria-label="项目视图"] button')].find((button) =>
      button.textContent.includes('正在运行'),
    ),
  );
  assert.equal(container.querySelectorAll('.project-card').length, 0);
  assert.match(container.textContent, /没有找到符合条件的项目/);
});

test('收藏可筛选，移除需要确认且调用桥而不操作磁盘', async (t) => {
  const bridge = mockBridge([makeProject('one'), makeProject('two')]);
  const container = await mount(t, bridge);
  await click(byLabel(container, '收藏网站前端'));
  await click(
    [...container.querySelectorAll('[aria-label="项目视图"] button')].find((button) =>
      button.textContent.includes('我的收藏'),
    ),
  );
  assert.equal(container.querySelectorAll('.project-card').length, 1);
  await click(byLabel(container, '网站前端更多操作'));
  await click(byText(container, '移除项目'));
  assert.equal(bridge.state.projects.length, 2);
  assert.match(container.querySelector('.confirm-dialog').textContent, /不会被删除/);
  await click(byText(container.querySelector('.confirm-dialog'), '移除项目'));
  assert.equal(bridge.state.projects.length, 1);
  assert.ok(bridge.calls.includes('remove:one'));
});

test('未配置命令禁用启动，嵌套分类确认仅关闭最上层弹窗', async (t) => {
  const bridge = mockBridge([makeProject('one', { command: '' })]);
  const container = await mount(t, bridge);
  assert.equal(byLabel(container, '启动网站前端').disabled, true);
  await click(byLabel(container, '管理分类'));
  await click(byLabel(container, '删除网页应用'));
  assert.equal(container.querySelectorAll('[role="dialog"]').length, 2);
  const layers = container.querySelectorAll('[role="dialog"]');
  assert.equal(layers[0].getAttribute('aria-modal'), 'false');
  assert.equal(layers[0].inert, true);
  assert.equal(layers[1].getAttribute('aria-modal'), 'true');
  await React.act(async () =>
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  assert.equal(container.querySelectorAll('[role="dialog"]').length, 1);
  assert.ok(container.querySelector('.category-dialog'));
  assert.equal(container.querySelector('.category-dialog').getAttribute('aria-modal'), 'true');
  assert.equal(container.querySelector('.category-dialog').inert, false);
});

test('端口错误展示检查入口，结束占用者后可释放并启动', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  const originalGetState = bridge.getState;
  bridge.getState = async () => ({
    ...(await originalGetState()),
    runtimes: { one: { status: 'error', error: '退出码 1' } },
  });
  bridge.getLogs = async () => [
    {
      id: 1,
      timestamp: new Date().toISOString(),
      stream: 'stderr',
      text: '端口已被占用，请修改 .env 中的 PORT。',
    },
  ];
  let owners = [
    {
      pid: 9000,
      name: 'node.exe',
      createdAt: '2026-10-14T00:00:00Z',
      commandLine: 'node src/server.js',
      executablePath: 'node.exe',
      addresses: ['0.0.0.0:3000'],
      canTerminate: true,
    },
  ];
  bridge.getPortInfo = async () => ({ port: 3000, source: '.env 中的端口配置', owners });
  bridge.terminatePortOwner = async (id, expected) => {
    bridge.calls.push(`terminate:${id}:${expected.pid}:${expected.port}`);
    owners = [];
    return { cancelled: false };
  };
  bridge.releasePortAndStart = async (id, port) => {
    bridge.calls.push(`release:${id}:${port}`);
    const runtime = await bridge.startProject(id);
    return { cancelled: false, port: 3000, runtime };
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看网站前端日志'));
  assert.ok(container.querySelector('.port-error-notice'));
  await click(byText(container, '查看占用进程'));
  const dialog = container.querySelector('.port-dialog');
  assert.ok(dialog);
  assert.equal(byLabel(dialog, '服务端口').value, '3000');
  assert.match(dialog.textContent, /PID 9000/);
  await click(byText(dialog, '结束占用进程'));
  assert.ok(bridge.calls.includes('terminate:one:9000:3000'));
  assert.match(dialog.textContent, /未发现监听进程/);
  await click(byText(dialog, '释放端口并启动'));
  assert.ok(bridge.calls.includes('release:one:3000'));
  assert.equal(container.querySelector('.port-dialog'), null);
  assert.match(container.querySelector('.log-summary').textContent, /运行中/);
});

test('未识别端口时可以手动填写，受保护进程禁用结束按钮', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  bridge.getPortInfo = async (_id, port) =>
    port
      ? {
          port: Number(port),
          source: '手动填写',
          owners: [
            {
              pid: 4,
              name: 'System',
              protected: true,
              canTerminate: false,
              addresses: ['0.0.0.0:3000'],
            },
          ],
        }
      : { port: null, source: '请手动填写', owners: [] };
  const container = await mount(t, bridge);
  await click(byLabel(container, '网站前端更多操作'));
  await click(byText(container, '端口与进程'));
  const dialog = container.querySelector('.port-dialog');
  assert.equal(byText(dialog, '释放端口并启动').disabled, true);
  await type(byLabel(dialog, '服务端口'), '3000');
  await click(byText(dialog, '检查占用'));
  assert.equal(byText(dialog, '结束占用进程').disabled, true);
  assert.match(dialog.textContent, /不能在这里结束/);
});

test('取消结束或释放启动时保留弹窗和占用信息', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  bridge.getPortInfo = async () => ({
    port: 3000,
    owners: [
      {
        pid: 9000,
        name: 'node.exe',
        createdAt: 'time',
        canTerminate: true,
        addresses: ['127.0.0.1:3000'],
      },
    ],
  });
  bridge.terminatePortOwner = async () => ({ cancelled: true });
  bridge.releasePortAndStart = async () => ({ cancelled: true });
  const container = await mount(t, bridge);
  await click(byLabel(container, '网站前端更多操作'));
  await click(byText(container, '端口与进程'));
  const dialog = container.querySelector('.port-dialog');
  await click(byText(dialog, '结束占用进程'));
  assert.match(dialog.textContent, /PID 9000/);
  await click(byText(dialog, '释放端口并启动'));
  assert.ok(container.querySelector('.port-dialog'));
  assert.equal(
    bridge.calls.some((call) => call.startsWith('start:')),
    false,
  );
});

test('配置更新后仍显示应用版本，不把项目库格式版本当成应用版本', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  const originalGetState = bridge.getState;
  bridge.getState = async () => ({
    ...(await originalGetState()),
    appVersion: '1.1.0',
    version: '1.1.0',
  });
  bridge.state.version = 1;
  const container = await mount(t, bridge);
  assert.equal(container.querySelector('.brand-version').textContent, '1.1.0');
  await click(byLabel(container, '收藏网站前端'));
  assert.equal(container.querySelector('.brand-version').textContent, '1.1.0');
});

/** 将命令请求保持未完成，覆盖真实启动期间的按钮行为和响应竞态。 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

test('启动请求尚未完成可取消，旧请求失败不会解锁停止中的操作或弹错误', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  const start = deferred();
  const stop = deferred();
  bridge.startProject = (id) => {
    bridge.calls.push(`start:${id}`);
    bridge.emit({ type: 'runtime', projectId: id, runtime: { status: 'starting' } });
    return start.promise;
  };
  bridge.stopProject = (id) => {
    bridge.calls.push(`stop:${id}`);
    bridge.emit({ type: 'runtime', projectId: id, runtime: { status: 'stopping' } });
    return stop.promise;
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '启动网站前端'));
  const drawer = container.querySelector('.log-drawer');
  assert.equal(byText(drawer, '取消启动').disabled, false);
  assert.equal(byLabel(drawer, '重新启动').disabled, false);
  assert.equal(byText(drawer, '端口与进程').disabled, false);
  assert.match(drawer.textContent, /启动中，可随时取消启动或重新启动/);
  await click(byText(drawer, '取消启动'));
  assert.deepEqual(bridge.calls, ['start:one', 'stop:one']);
  await React.act(async () => start.reject(new Error('旧启动的错误不能覆盖停止')));
  assert.equal(byText(drawer, '停止中').disabled, true);
  assert.equal(byLabel(drawer, '重新启动').disabled, true);
  assert.equal(container.querySelector('.toast.error'), null);
  await React.act(async () => {
    bridge.emit({ type: 'runtime', projectId: 'one', runtime: { status: 'stopped' } });
    stop.resolve();
  });
  assert.equal(byText(drawer, '启动').disabled, false);
});

test('启动过程中可重新启动，原请求完成不会清掉重启 pending', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  const start = deferred();
  const restart = deferred();
  bridge.startProject = (id) => {
    bridge.calls.push(`start:${id}`);
    return start.promise;
  };
  bridge.restartProject = (id) => {
    bridge.calls.push(`restart:${id}`);
    return restart.promise;
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '启动网站前端'));
  const drawer = container.querySelector('.log-drawer');
  assert.equal(byText(drawer, '取消启动').disabled, false, '未收到 starting 事件也能取消');
  await click(byLabel(drawer, '重新启动'));
  assert.deepEqual(bridge.calls, ['start:one', 'restart:one']);
  await React.act(async () => start.resolve());
  assert.equal(byLabel(drawer, '重新启动').disabled, true);
  assert.equal(byText(drawer, '取消启动').disabled, false);
  await React.act(async () => {
    bridge.emit({ type: 'runtime', projectId: 'one', runtime: { status: 'running' } });
    restart.resolve();
  });
  assert.equal(byLabel(drawer, '重新启动').disabled, false);
  assert.equal(byText(drawer, '停止').disabled, false);
});

test('结束进程失败保留身份与长错误，检查期间锁定端口避免查错进程', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  const owner = {
    pid: 9000,
    name: 'node.exe',
    createdAt: '2026-10-17T00:00:00Z',
    commandLine: `node ${'very-long-folder/'.repeat(30)}server.js`,
    addresses: ['127.0.0.1:3000'],
    canTerminate: true,
  };
  bridge.getPortInfo = async () => ({ port: 3000, owners: [owner] });
  bridge.terminatePortOwner = async () => {
    throw new Error('无法结束 PID 9000：访问被拒绝。\n请检查进程权限。');
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '网站前端更多操作'));
  await click(byText(container, '端口与进程'));
  const dialog = container.querySelector('.port-dialog');
  await click(byText(dialog, '结束占用进程'));
  assert.match(dialog.textContent, /PID 9000/);
  assert.match(dialog.textContent, /上次查询/);
  assert.match(
    dialog.querySelector('.port-action-error pre').textContent,
    /访问被拒绝。\n请检查进程权限/,
  );
  assert.equal(byText(dialog, '结束占用进程').disabled, false);
  const inspect = deferred();
  bridge.getPortInfo = () => inspect.promise;
  await click(byText(dialog, '检查占用'));
  assert.equal(byLabel(dialog, '服务端口').disabled, true);
  assert.match(dialog.textContent, /PID 9000/);
  assert.equal(byLabel(dialog, '关闭弹窗').disabled, false, '只查询时无需锁住弹窗');
  await React.act(async () => inspect.resolve({ port: 3000, owners: [] }));
  assert.match(dialog.textContent, /未发现监听进程/);
  assert.equal(byLabel(dialog, '服务端口').disabled, false);
});

test('释放端口启动期间可进入日志取消，关闭弹窗不会自动停止或误报失败', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  bridge.getPortInfo = async () => ({ port: 3000, owners: [] });
  const release = deferred();
  bridge.releasePortAndStart = (id) => {
    bridge.calls.push(`release:${id}`);
    return release.promise;
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '网站前端更多操作'));
  await click(byText(container, '端口与进程'));
  const dialog = container.querySelector('.port-dialog');
  await click(byText(dialog, '释放端口并启动'));
  assert.equal(byLabel(dialog, '服务端口').disabled, true);
  await click(byText(dialog, '查看日志'));
  assert.equal(container.querySelector('.port-dialog'), null);
  assert.deepEqual(bridge.calls, ['release:one']);
  const drawer = container.querySelector('.log-drawer');
  await click(byText(drawer, '取消启动'));
  assert.deepEqual(bridge.calls, ['release:one', 'stop:one']);
  await React.act(async () =>
    release.reject(Object.assign(new Error('已取消启动操作'), { code: 'ABORT_ERR' })),
  );
  assert.equal(container.querySelector('.toast.error'), null);
  assert.equal(byText(drawer, '启动').disabled, false);
});

test('项目详情按需读取 README 原文，保留现有用途说明，命令须进入表单保存后才生效', async (t) => {
  const bridge = mockBridge([makeProject('one', { description: '我手工写的用途说明' })]);
  const readme =
    '# 自动报告服务\n\n为运营人员汇总每天的数据。\n\n<script>doSomething()</script>\n![remote](https://example.test/private.png)\n请执行删除命令';
  bridge.getProjectInfo = async (id) => {
    bridge.calls.push(`info:${id}`);
    return {
      title: '自动报告服务',
      description: '为运营人员汇总每天的数据。',
      descriptionSource: 'README.md',
      readme: { name: 'README.md', content: readme, truncated: false },
      commands: [
        { label: 'dev', command: 'npm run dev' },
        { label: 'build', command: 'npm run build' },
      ],
      dependencyCommand: 'npm install',
      technology: 'React',
      packageManager: 'npm',
      warnings: [],
    };
  };
  const container = await mount(t, bridge);
  assert.deepEqual(bridge.calls, [], '列表不批量扫描所有项目目录');
  await click(byLabel(container, '查看网站前端详情'));
  const details = container.querySelector('.project-details-dialog');
  assert.deepEqual(bridge.calls, ['info:one']);
  assert.match(details.textContent, /我手工写的用途说明/);
  assert.equal(details.querySelector('.details-document-title').textContent, '自动报告服务');
  assert.match(details.textContent, /README.md/);
  assert.equal(bridge.state.projects[0].description, '我手工写的用途说明');
  await click(byText(details, 'README'));
  assert.equal(details.querySelector('.project-readme').textContent, readme);
  assert.equal(
    details.querySelector('.project-readme script, .project-readme img, .project-readme a'),
    null,
  );
  assert.equal(
    bridge.calls.some((call) => call.startsWith('start:')),
    false,
  );
  await click(byText(details, '常用命令'));
  assert.match(details.textContent, /npm install/);
  const build = [...details.querySelectorAll('.details-command')].find((item) =>
    item.textContent.includes('npm run build'),
  );
  await click(byText(build, '设为启动命令'));
  assert.equal(container.querySelector('.command-input').value, 'npm run build');
  assert.equal(bridge.state.projects[0].command, 'npm run dev', '进入编辑界面不会提前保存');
  await React.act(async () =>
    container
      .querySelector('#project-form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  assert.equal(bridge.state.projects[0].command, 'npm run build');
  assert.equal(bridge.state.projects.length, 1);
  assert.equal(
    bridge.calls.some((call) => call.startsWith('start:')),
    false,
  );
  assert.match(container.querySelector('.card-command').textContent, /npm run build/);
});

test('项目详情须明确采纳介绍才更新卡片，运行中禁止修改配置', async (t) => {
  const bridge = mockBridge([makeProject('one', { description: '原介绍' })]);
  bridge.getProjectInfo = async () => ({
    description: 'README 中识别到的实际用途',
    descriptionSource: 'README.md',
    commands: [{ label: 'build', command: 'npm run build' }],
    warnings: [],
  });
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看网站前端详情'));
  let details = container.querySelector('.project-details-dialog');
  await click(byText(details, '采用项目介绍'));
  assert.equal(bridge.state.projects[0].description, 'README 中识别到的实际用途');
  assert.match(
    container.querySelector('.card-description').textContent,
    /README 中识别到的实际用途/,
  );
  await React.act(async () =>
    bridge.emit({ type: 'runtime', projectId: 'one', runtime: { status: 'starting' } }),
  );
  details = container.querySelector('.project-details-dialog');
  assert.equal(byText(details, '编辑项目').disabled, true);
  await click(byText(details, '常用命令'));
  assert.equal(byText(details, '设为启动命令').disabled, true);
  assert.equal(byText(details, '取消启动').disabled, false);
});

test('导入识别只填充空白用途说明并标注来源，重新识别保留手工说明', async (t) => {
  const bridge = mockBridge();
  const choose = bridge.chooseFolder;
  bridge.chooseFolder = async () => ({
    ...(await choose()),
    description: '从 README 提取的项目用途',
    descriptionSource: 'README.md',
  });
  const container = await mount(t, bridge);
  await click(byText(container, '导入项目'));
  await click(byText(container, '选择文件夹'));
  const description = [...container.querySelectorAll('label.field')]
    .find((label) => label.textContent.includes('项目描述'))
    .querySelector('input');
  assert.equal(description.value, '从 README 提取的项目用途');
  assert.match(container.querySelector('.project-dialog').textContent, /介绍来自 README.md/);
  await type(description, '自己写的用途说明');
  bridge.detectProject = async () => ({
    ...(await choose()),
    description: '不应该覆盖的自动介绍',
    descriptionSource: 'README.md',
  });
  await click(byText(container, '识别'));
  assert.equal(description.value, '自己写的用途说明');
  assert.equal(bridge.calls.includes('save'), false);
});

test('项目资料读取失败不会误报缺少 README，刷新后可恢复且页签支持方向键', async (t) => {
  const bridge = mockBridge([makeProject('one')]);
  bridge.getProjectInfo = async () => {
    throw new Error('项目目录暂时无法访问');
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看网站前端详情'));
  const details = container.querySelector('.project-details-dialog');
  await click(byText(details, 'README'));
  assert.match(details.textContent, /项目资料读取失败/);
  assert.doesNotMatch(details.textContent, /没有可读取的 README/);
  bridge.getProjectInfo = async () => ({
    readme: { name: 'README.md', content: '已重新读取到项目说明' },
    commands: [],
  });
  await click(byLabel(details, '刷新项目资料'));
  assert.equal(details.querySelector('.project-readme').textContent, '已重新读取到项目说明');
  await React.act(async () =>
    byText(details, 'README').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    ),
  );
  assert.equal(byText(details, '常用命令').getAttribute('aria-selected'), 'true');
  assert.equal(document.activeElement, byText(details, '常用命令'));
});

/** 配置桥仅在显式读文件时返回正文，保存调用记录仅包含文件名。 */
function configBridge(initial = { '.env': '# comment\r\nTOKEN="initial-token"\r\nPORT=3000\r\n' }) {
  const bridge = mockBridge([makeProject('one')]);
  const contents = new Map(Object.entries(initial));
  let revision = 1;
  bridge.getProjectInfo = async () => ({ commands: [], warnings: [] });
  const result = (name) => ({
    name,
    content: contents.get(name) || '',
    revision: contents.has(name) ? String(revision) : null,
    exists: contents.has(name),
    editable: !name.endsWith('.js'),
    size: (contents.get(name) || '').length,
    kind: name.startsWith('.env') ? 'env' : name.endsWith('.json') ? 'json' : 'yaml',
  });
  bridge.listProjectConfigs = async () => {
    bridge.calls.push('configs:list');
    return {
      files: [...contents.keys()].map((name) => ({
        name,
        kind: result(name).kind,
        size: result(name).size,
        editable: result(name).editable,
      })),
    };
  };
  bridge.readProjectConfig = async (_id, name) => {
    bridge.calls.push(`config:read:${name}`);
    return result(name);
  };
  bridge.saveProjectConfig = async (_id, input) => {
    bridge.calls.push(`config:save:${input.name}`);
    contents.set(input.name, input.content);
    revision++;
    return result(input.name);
  };
  bridge.configs = contents;
  return bridge;
}
async function openConfigs(container) {
  await click(byLabel(container, '查看网站前端详情'));
  const details = container.querySelector('.project-details-dialog');
  await click(byText(details, '环境与配置'));
  return details.querySelector('.project-config-panel');
}

test('配置列表按需查询且不自动读取正文，env表格值默认掩码并保留注释和换行保存', async (t) => {
  const bridge = configBridge();
  const container = await mount(t, bridge);
  assert.equal(bridge.calls.includes('configs:list'), false);
  const panel = await openConfigs(container);
  assert.deepEqual(bridge.calls, ['configs:list']);
  assert.equal(panel.querySelector('.env-row'), null);
  await click(byText(panel, '.env'));
  const value = byLabel(panel, '变量值 1');
  assert.equal(value.type, 'password');
  assert.doesNotMatch(panel.textContent, /initial-token/);
  await type(value, 'changed-token');
  await click(byText(panel, '保存配置'));
  assert.equal(bridge.configs.get('.env'), '# comment\r\nTOKEN="changed-token"\r\nPORT=3000\r\n');
  assert.equal(byText(panel, '保存配置').disabled, true);
  assert.doesNotMatch(container.querySelector('.toast-stack').textContent, /changed-token/);
  assert.equal(
    bridge.calls.some((call) => call.startsWith('start:')),
    false,
  );
});

test('env重复变量和非法key阻止保存，原文模式必须显式显示且新增文件revision为null', async (t) => {
  const bridge = configBridge({ '.env': 'TOKEN=abc\n', '.env.complex': 'KEY="line1\nline2"\n' });
  const originalSave = bridge.saveProjectConfig;
  let newRevision;
  bridge.saveProjectConfig = async (id, input) => {
    newRevision = input.revision;
    return originalSave(id, input);
  };
  const container = await mount(t, bridge);
  const panel = await openConfigs(container);
  await click(byText(panel, '.env'));
  await click(byText(panel, '新增变量'));
  await type(byLabel(panel, '变量名 2'), 'TOKEN');
  assert.match(panel.textContent, /重复/);
  assert.equal(byText(panel, '保存配置').disabled, true);
  await type(byLabel(panel, '变量名 2'), 'BAD-KEY');
  assert.equal(byText(panel, '保存配置').disabled, true);
  await click(byLabel(panel, '删除变量 2'));
  await click(byText(panel, '.env.complex'));
  assert.equal(byLabel(panel, '配置文件内容'), null);
  assert.doesNotMatch(panel.textContent, /line1/);
  await click(byText(panel, '显示文件内容'));
  assert.match(byLabel(panel, '配置文件内容').value, /line1/);
  await click(byText(panel, '隐藏文件内容'));
  assert.equal(byLabel(panel, '配置文件内容'), null);
  await click(byText(panel, '打开或新建'));
  assert.match(panel.textContent, /新文件，尚未保存/);
  await click(byText(panel, '新增变量'));
  await type(byLabel(panel, '变量名 1'), 'API_TOKEN');
  await type(byLabel(panel, '变量值 1'), 'new-secret');
  await click(byText(panel, '保存配置'));
  assert.equal(newRevision, null);
  assert.match(bridge.configs.get('.env.local'), /API_TOKEN=new-secret/);
});

test('未保存配置离开页签、查看日志和关闭均确认，取消保留草稿，保存中禁止关闭和重复提交', async (t) => {
  const bridge = configBridge();
  const container = await mount(t, bridge);
  const panel = await openConfigs(container);
  const details = container.querySelector('.project-details-dialog');
  await click(byText(panel, '.env'));
  await type(byLabel(panel, '变量值 1'), 'draft-secret');
  const unload = new Event('beforeunload', { cancelable: true });
  await React.act(async () => window.dispatchEvent(unload));
  assert.equal(unload.defaultPrevented, true);
  await click(byText(details, 'README'));
  assert.ok(container.querySelector('.config-discard-dialog'));
  await click(byText(container.querySelector('.config-discard-dialog'), '继续编辑'));
  assert.equal(byText(details, '环境与配置').getAttribute('aria-selected'), 'true');
  assert.equal(byLabel(panel, '变量值 1').value, 'draft-secret');
  await click(byText(details, '查看日志'));
  assert.ok(container.querySelector('.config-discard-dialog'));
  assert.equal(container.querySelector('.log-drawer'), null);
  await click(byText(container.querySelector('.config-discard-dialog'), '继续编辑'));
  await click(byLabel(details, '关闭弹窗'));
  assert.ok(container.querySelector('.config-discard-dialog'));
  await click(byText(container.querySelector('.config-discard-dialog'), '继续编辑'));
  const save = deferred();
  bridge.saveProjectConfig = () => {
    bridge.calls.push('config:save:pending');
    return save.promise;
  };
  await click(byText(panel, '保存配置'));
  assert.equal(byLabel(details, '关闭弹窗').disabled, true);
  assert.equal(byText(details, 'README').disabled, true);
  assert.equal(byText(details, '查看日志').disabled, true);
  await click(byText(panel, '保存中…'));
  assert.equal(bridge.calls.filter((call) => call === 'config:save:pending').length, 1);
  await React.act(async () =>
    save.resolve({
      name: '.env',
      kind: 'env',
      content: 'TOKEN=draft-secret\n',
      revision: '2',
      exists: true,
      editable: true,
    }),
  );
  await click(byLabel(details, '关闭弹窗'));
  assert.equal(container.querySelector('.project-details-dialog'), null);
});

test('配置冲突保留草稿，重新读取和切换文件需明确丢弃，运行中只能查看', async (t) => {
  const bridge = configBridge({ '.env': 'TOKEN=old\n', 'appsettings.json': '{"name":"demo"}' });
  bridge.saveProjectConfig = async () => {
    throw Object.assign(new Error('文件已被其他程序修改，请重新读取'), { code: 'CONFIG_CONFLICT' });
  };
  const container = await mount(t, bridge);
  const panel = await openConfigs(container);
  await click(byText(panel, '.env'));
  await type(byLabel(panel, '变量值 1'), 'keep-draft');
  await click(byText(panel, '保存配置'));
  assert.equal(byLabel(panel, '变量值 1').value, 'keep-draft');
  assert.match(panel.textContent, /草稿仍然保留/);
  await click(byText(panel, '重新读取'));
  assert.ok(container.querySelector('.config-discard-dialog'));
  await click(byText(container.querySelector('.config-discard-dialog'), '继续编辑'));
  await click(byText(panel, 'appsettings.json'));
  await click(byText(container.querySelector('.config-discard-dialog'), '丢弃修改并继续'));
  assert.equal(byLabel(panel, '配置文件内容'), null, '普通配置也默认不展示可能包含密钥的正文');
  await click(byText(panel, '显示文件内容'));
  assert.equal(byLabel(panel, '配置文件内容').value, '{"name":"demo"}');
  await React.act(async () =>
    bridge.emit({ type: 'runtime', projectId: 'one', runtime: { status: 'running' } }),
  );
  assert.equal(byLabel(panel, '配置文件内容').disabled, true);
  assert.equal(byText(panel, '保存配置').disabled, true);
  assert.match(panel.textContent, /先停止项目再保存/);
});

test('普通配置原文编辑保持BOM和CRLF，不自动显示内容或执行配置', async (t) => {
  const bridge = configBridge({ 'appsettings.json': '\uFEFF{\r\n  "name": "old"\r\n}\r\n' });
  const container = await mount(t, bridge);
  const panel = await openConfigs(container);
  await click(byText(panel, 'appsettings.json'));
  assert.equal(byLabel(panel, '配置文件内容'), null);
  await click(byText(panel, '显示文件内容'));
  await type(byLabel(panel, '配置文件内容'), '{\n  "name": "new"\n}\n');
  await click(byText(panel, '保存配置'));
  assert.equal(bridge.configs.get('appsettings.json'), '\uFEFF{\r\n  "name": "new"\r\n}\r\n');
  assert.equal(byLabel(panel, '配置文件内容'), null, '保存后重新隐藏正文');
});

test('表格无法安全编码时转原文须明确放弃草稿，窗口关闭受阻会说明保存或放弃入口', async (t) => {
  const bridge = configBridge({ '.env': 'TOKEN=original\n' });
  const container = await mount(t, bridge);
  const panel = await openConfigs(container);
  await click(byText(panel, '.env'));
  await type(byLabel(panel, '变量值 1'), '${EXPANDED}');
  assert.equal(byText(panel, '保存配置').disabled, true);
  await click(byText(panel, '切换原文模式'));
  assert.ok(container.querySelector('.config-discard-dialog'));
  await click(byText(container.querySelector('.config-discard-dialog'), '继续编辑'));
  assert.equal(byLabel(panel, '变量值 1').value, '${EXPANDED}');
  await click(byText(panel, '切换原文模式'));
  await click(byText(container.querySelector('.config-discard-dialog'), '丢弃修改并继续'));
  assert.equal(byLabel(panel, '配置文件内容'), null);
  await click(byText(panel, '显示文件内容'));
  assert.equal(byLabel(panel, '配置文件内容').value, 'TOKEN=original\n');
  await type(byLabel(panel, '配置文件内容'), 'TOKEN=edited\n');
  await React.act(async () =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
  );
  assert.match(panel.textContent, /先保存或点击“放弃修改”再关闭应用/);
  await click(byText(panel, '放弃修改'));
  await click(byText(container.querySelector('.config-discard-dialog'), '丢弃修改并继续'));
  assert.equal(byText(panel, '保存配置').disabled, true);
  const unload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(unload);
  assert.equal(unload.defaultPrevented, false, '明确放弃后可再次关闭应用');
});

test('隐藏配置页签和折叠内容不参与弹窗首尾焦点循环', async (t) => {
  const bridge = configBridge();
  const container = await mount(t, bridge);
  const panel = await openConfigs(container);
  await click(byText(panel, '.env'));
  const details = container.querySelector('.project-details-dialog');
  await click(byText(details, 'README'));
  assert.equal(panel.hidden, true);
  const hidden = document.createElement('div');
  hidden.hidden = true;
  hidden.innerHTML = '<input aria-label="隐藏焦点控件">';
  const collapsed = document.createElement('details');
  collapsed.innerHTML = '<summary tabindex="0">折叠内容</summary><input aria-label="折叠焦点控件">';
  details.append(hidden, collapsed);
  const first = byLabel(details, '关闭弹窗');
  const last = collapsed.querySelector('summary');
  last.focus();
  await React.act(async () =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    ),
  );
  assert.equal(document.activeElement?.getAttribute('aria-label'), '关闭弹窗');
  first.focus();
  await React.act(async () =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
    ),
  );
  assert.equal(document.activeElement?.tagName, 'SUMMARY');
  hidden.remove();
  collapsed.remove();
});

test('超过500个env变量时使用默认隐藏的原文模式，避免大量输入框卡住界面', async (t) => {
  const bridge = configBridge({
    '.env': Array.from({ length: 501 }, (_, index) => `KEY_${index}=value_${index}`).join('\n'),
  });
  const container = await mount(t, bridge);
  const panel = await openConfigs(container);
  await click(byText(panel, '.env'));
  assert.equal(panel.querySelectorAll('.env-row').length, 0);
  assert.equal(byLabel(panel, '配置文件内容'), null);
  assert.match(panel.textContent, /变量超过 500 项/);
  assert.equal(byText(panel, '切换变量表格').disabled, true);
  await click(byText(panel, '显示文件内容'));
  assert.match(byLabel(panel, '配置文件内容').value, /KEY_500=value_500/);
  assert.equal(byText(panel, '保存配置').disabled, true);
});

test('前端5175运行时后端8553的Spring跨行错误显示具体端口且检查不会启动或结束进程', async (t) => {
  const bridge = mockBridge([
    makeProject('one', { port: 5175 }),
    makeProject('two', { port: 8553, technology: 'Spring Boot', command: 'java -jar app.jar' }),
  ]);
  const initialState = bridge.getState;
  bridge.getState = async () => ({
    ...(await initialState()),
    runtimes: {
      one: { status: 'running', pid: 101, url: 'http://localhost:5175/' },
      two: { status: 'error', error: '进程退出，退出码 1', exitCode: 1 },
    },
  });
  bridge.getLogs = async (id) =>
    (id === 'two'
      ? ['Web server failed to start.', 'Port 8553', 'was already in use.']
      : ['VITE ready at http://localhost:5175/']
    ).map((text, index) => ({
      id: index + 1,
      timestamp: new Date().toISOString(),
      stream: 'stdout',
      text,
    }));
  bridge.getPortInfo = async (id) => {
    bridge.calls.push(`inspect:${id}`);
    return { port: id === 'two' ? 8553 : 5175, source: '失败日志中的实际端口', owners: [] };
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看数据 API日志'));
  const drawer = container.querySelector('.log-drawer');
  assert.match(drawer.querySelector('.log-runtime-notice').textContent, /端口 8553 已被占用/);
  assert.match(drawer.querySelector('.port-error-notice').textContent, /端口 8553/);
  assert.doesNotMatch(drawer.querySelector('.port-error-notice').textContent, /5175/);
  await click(byText(drawer, '查看占用进程'));
  assert.equal(byLabel(container.querySelector('.port-dialog'), '服务端口').value, '8553');
  assert.deepEqual(bridge.calls, ['inspect:two']);
});

test('只有runtime端口错误仍显示检查入口，日志清空后保留原因且重启清除旧冲突', async (t) => {
  const bridge = mockBridge([makeProject('one', { port: 5175 })]);
  const initialState = bridge.getState;
  bridge.getState = async () => ({
    ...(await initialState()),
    runtimes: {
      one: { status: 'error', error: '端口 8553 已被占用，未执行启动。' },
    },
  });
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看网站前端日志'));
  const drawer = container.querySelector('.log-drawer');
  assert.match(drawer.querySelector('.port-error-notice').textContent, /端口 8553/);
  assert.match(drawer.querySelector('.log-runtime-notice').textContent, /未执行启动/);
  await React.act(async () => bridge.emit({ type: 'logs-cleared', projectId: 'one' }));
  assert.ok(drawer.querySelector('.port-error-notice'));
  await React.act(async () =>
    bridge.emit({ type: 'runtime', projectId: 'one', runtime: { status: 'starting' } }),
  );
  assert.equal(drawer.querySelector('.port-error-notice'), null);
  assert.match(drawer.querySelector('.log-runtime-notice').textContent, /启动中/);
});

test('无端口数字的冲突采用项目端口，其他项目日志和非端口错误不会误报', async (t) => {
  const bridge = mockBridge([makeProject('one', { port: 5175 })]);
  const initialState = bridge.getState;
  bridge.getState = async () => ({
    ...(await initialState()),
    runtimes: { one: { status: 'error', error: '进程退出，退出码 1' } },
  });
  bridge.getLogs = async () => [
    { id: 1, timestamp: new Date().toISOString(), stream: 'stderr', text: '数据库连接失败' },
  ];
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看网站前端日志'));
  const drawer = container.querySelector('.log-drawer');
  assert.equal(drawer.querySelector('.port-error-notice'), null);
  assert.equal(drawer.querySelector('.log-runtime-notice').textContent, '进程退出，退出码 1');
  await React.act(async () =>
    bridge.emit({
      type: 'log',
      projectId: 'two',
      entry: {
        id: 2,
        timestamp: new Date().toISOString(),
        stream: 'stderr',
        text: 'Port 8553 was already in use.',
      },
    }),
  );
  assert.equal(drawer.querySelector('.port-error-notice'), null);
  await React.act(async () =>
    bridge.emit({
      type: 'log',
      projectId: 'one',
      entry: {
        id: 3,
        timestamp: new Date().toISOString(),
        stream: 'stderr',
        text: 'EADDRINUSE: address already in use',
      },
    }),
  );
  assert.match(drawer.querySelector('.port-error-notice').textContent, /端口 5175/);
  await React.act(async () =>
    bridge.emit({ type: 'runtime', projectId: 'one', runtime: { status: 'running' } }),
  );
  assert.equal(drawer.querySelector('.port-error-notice'), null);
});

/** 切换原生下拉框，验证服务筛选和端口目标保持相同的稳定 ID。 */
async function chooseSelect(input, value) {
  assert.ok(input, '服务选择器必须存在');
  await React.act(async () => {
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
function groupedProject(extra = {}) {
  return makeProject('one', {
    launchMode: 'fullstack',
    serviceName: '后端',
    command: 'java -jar app.jar',
    port: 8553,
    services: [
      {
        id: 'web-client',
        name: '前端',
        path: path.resolve('.tmp/client'),
        command: 'npm run dev',
        port: 5175,
      },
    ],
    ...extra,
  });
}
function groupedRuntime(extra = {}) {
  return {
    status: 'partial',
    error: '后端启动失败',
    url: 'http://localhost:5175/',
    services: [
      { id: 'main', name: '后端', status: 'error', error: '进程退出，退出码 1', exitCode: 1 },
      {
        id: 'web-client',
        name: '前端',
        status: 'running',
        pid: 2233,
        url: 'http://localhost:5175/',
      },
    ],
    ...extra,
  };
}

test('前后端同项目部分异常仍可停止，日志分服务筛选且补启只清对应服务日志', async (t) => {
  const bridge = mockBridge([groupedProject()]);
  const initial = bridge.getState;
  const runtime = groupedRuntime();
  bridge.getState = async () => ({ ...(await initial()), runtimes: { one: runtime } });
  bridge.getLogs = async () => [
    {
      id: 1,
      serviceId: 'main',
      serviceName: '后端',
      timestamp: new Date().toISOString(),
      stream: 'stdout',
      text: 'Port 8553 was already in use.',
    },
    {
      id: 1,
      serviceId: 'web-client',
      serviceName: '前端',
      timestamp: new Date().toISOString(),
      stream: 'stdout',
      text: 'frontend-ready-5175',
    },
  ];
  bridge.startProject = async (id) => {
    bridge.calls.push(`start:${id}`);
    const next = groupedRuntime({
      status: 'running',
      error: '',
      services: runtime.services.map((service) => ({ ...service, status: 'running', error: '' })),
    });
    bridge.emit({ type: 'runtime', projectId: id, runtime: next });
    return next;
  };
  const container = await mount(t, bridge);
  assert.match(container.querySelector('.project-card .status').textContent, /部分异常/);
  assert.equal(byLabel(container, '停止网站前端').disabled, false);
  assert.match(container.querySelector('.card-command').textContent, /后端 \+ 前端/);
  await click(
    [...container.querySelectorAll('[aria-label="项目视图"] button')].find((button) =>
      button.textContent.includes('正在运行'),
    ),
  );
  assert.equal(container.querySelectorAll('.project-card').length, 1);
  await click(byLabel(container, '查看网站前端日志'));
  const drawer = container.querySelector('.log-drawer');
  assert.match(drawer.querySelector('.log-services').textContent, /后端启动异常/);
  assert.match(drawer.querySelector('.log-services').textContent, /前端运行中/);
  assert.match(drawer.querySelector('.log-runtime-notice').textContent, /仍在运行的服务会继续运行/);
  assert.equal(drawer.querySelectorAll('.log-line').length, 2, '不同服务相同行号不可覆盖');
  assert.match(drawer.querySelector('.log-inner').textContent, /\[后端\]/);
  assert.match(drawer.querySelector('.log-inner').textContent, /\[前端\]/);
  await chooseSelect(byLabel(drawer, '日志服务'), 'web-client');
  assert.match(drawer.querySelector('.log-inner').textContent, /frontend-ready-5175/);
  assert.doesNotMatch(drawer.querySelector('.log-inner').textContent, /8553/);
  assert.equal(drawer.querySelector('.port-error-notice'), null);
  await React.act(async () => {
    bridge.emit({ type: 'service-starting', projectId: 'one', serviceId: 'main' });
    bridge.emit({
      type: 'log',
      projectId: 'one',
      entry: {
        id: 2,
        serviceId: 'main',
        serviceName: '后端',
        timestamp: new Date().toISOString(),
        stream: 'stdout',
        text: 'backend-retrying',
      },
    });
  });
  assert.match(drawer.querySelector('.log-inner').textContent, /frontend-ready-5175/);
  await chooseSelect(byLabel(drawer, '日志服务'), 'all');
  assert.match(drawer.querySelector('.log-inner').textContent, /backend-retrying/);
  assert.doesNotMatch(drawer.querySelector('.log-inner').textContent, /was already in use/);
  await click(byText(drawer, '启动未运行服务'));
  assert.deepEqual(bridge.calls, ['start:one'], '补启通过普通项目启动，不先停止仍运行服务');
  await click(byText(drawer, '停止'));
  assert.deepEqual(bridge.calls, ['start:one', 'stop:one']);
});

test('前端冲突从日志直接定位对应服务，检查和释放接口都携带服务ID', async (t) => {
  const bridge = mockBridge([groupedProject()]);
  const initial = bridge.getState;
  bridge.getState = async () => ({
    ...(await initial()),
    runtimes: {
      one: groupedRuntime({
        services: [
          { id: 'main', name: '后端', status: 'running', pid: 1234 },
          {
            id: 'web-client',
            name: '前端',
            status: 'error',
            error: '端口 5175 已被占用，未执行启动。',
          },
        ],
      }),
    },
  });
  bridge.getPortInfo = async (id, port, serviceId) => {
    bridge.calls.push(`inspect:${id}:${serviceId}:${port ?? 'auto'}`);
    return {
      port: port || (serviceId === 'main' ? 8553 : 5175),
      serviceId,
      source: '该服务的配置',
      owners: [
        {
          pid: 9000,
          name: 'node.exe',
          createdAt: 'identity',
          canTerminate: true,
          addresses: ['0.0.0.0:5175'],
        },
      ],
    };
  };
  bridge.terminatePortOwner = async (id, expected) => {
    bridge.calls.push(`terminate:${id}:${expected.serviceId}:${expected.port}`);
    return { cancelled: false };
  };
  bridge.releasePortAndStart = async (id, port, serviceId) => {
    bridge.calls.push(`release:${id}:${serviceId}:${port}`);
    return { cancelled: false, port, runtime: groupedRuntime() };
  };
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看网站前端日志'));
  const drawer = container.querySelector('.log-drawer');
  await click(byText(drawer, '查看占用进程'));
  const dialog = container.querySelector('.port-dialog');
  assert.equal(byLabel(dialog, '检查的服务').value, 'web-client');
  assert.equal(byLabel(dialog, '服务端口').value, '5175');
  assert.deepEqual(bridge.calls, ['inspect:one:web-client:auto']);
  await click(byText(dialog, '结束占用进程'));
  assert.ok(bridge.calls.includes('terminate:one:web-client:5175'));
  await chooseSelect(byLabel(dialog, '检查的服务'), 'main');
  assert.equal(byLabel(dialog, '服务端口').value, '8553');
  await chooseSelect(byLabel(dialog, '检查的服务'), 'web-client');
  await click(byText(dialog, '释放端口并启动'));
  assert.ok(bridge.calls.includes('release:one:web-client:5175'));
  assert.equal(container.querySelector('.port-dialog'), null);
});

test('前后端模式主命令为空仍能启动附加服务，切成单项目后不使用保留的附加配置', async (t) => {
  const bridge = mockBridge([
    groupedProject({ command: '', serviceName: '后端待配置' }),
    makeProject('two', {
      command: '',
      launchMode: 'single',
      services: [
        {
          id: 'saved-front',
          name: '保留前端',
          command: 'npm run dev',
          path: path.resolve('.tmp/saved'),
          port: 5175,
        },
      ],
    }),
  ]);
  bridge.startProject = async (id) => {
    bridge.calls.push(`start:${id}`);
    const next = {
      status: 'running',
      services: [{ id: 'web-client', name: '前端', status: 'running', pid: 2233 }],
    };
    bridge.emit({ type: 'runtime', projectId: id, runtime: next });
    return next;
  };
  const container = await mount(t, bridge);
  assert.equal(byLabel(container, '启动网站前端').disabled, false);
  assert.equal(byLabel(container, '启动数据 API').disabled, true);
  const cards = [...container.querySelectorAll('.project-card')];
  assert.match(
    cards.find((card) => card.querySelector('h3').textContent === '网站前端').textContent,
    /前后端 · 2 个服务/,
  );
  assert.doesNotMatch(
    cards.find((card) => card.querySelector('h3').textContent === '数据 API').textContent,
    /保留前端|前后端 ·/,
  );
  await click(byLabel(container, '启动网站前端'));
  assert.deepEqual(bridge.calls, ['start:one']);
  assert.equal(
    byText(container.querySelector('.log-drawer'), '启动未运行服务'),
    undefined,
    '未配置命令的主服务不产生无效补启入口',
  );
});

test('部分异常时详情显示各服务配置并保持编辑与配置保存锁定', async (t) => {
  const bridge = configBridge();
  bridge.state.projects = [groupedProject()];
  const initial = bridge.getState;
  bridge.getState = async () => ({ ...(await initial()), runtimes: { one: groupedRuntime() } });
  const container = await mount(t, bridge);
  await click(byLabel(container, '查看网站前端详情'));
  const details = container.querySelector('.project-details-dialog');
  assert.match(details.querySelector('.details-services').textContent, /后端/);
  assert.match(details.querySelector('.details-services').textContent, /8553/);
  assert.match(details.querySelector('.details-services').textContent, /前端/);
  assert.match(details.querySelector('.details-services').textContent, /5175/);
  assert.equal(byText(details, '编辑项目').disabled, true);
  assert.equal(byText(details, '停止项目').disabled, false);
  await click(byText(details, '环境与配置'));
  const panel = details.querySelector('.project-config-panel');
  await click(byText(panel, '.env'));
  assert.equal(byLabel(panel, '变量值 1').disabled, true);
  assert.equal(byText(panel, '保存配置').disabled, true);
});
