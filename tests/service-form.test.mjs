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
const backendPath = path.resolve('.tmp/test-backend');
const frontendPath = path.resolve('.tmp/test-frontend');
const project = {
  id: 'science',
  name: '理科专项',
  path: backendPath,
  command: 'java -jar app.jar',
  port: 8553,
  categoryId: '',
  technology: 'Spring Boot',
  description: '',
  tags: [],
  updatedAt: new Date().toISOString(),
};
const detection = (directory, frontend) => ({
  path: directory,
  name: frontend ? '前端目录' : '理科专项',
  technology: frontend ? 'Vue' : 'Spring Boot',
  defaultCommand: frontend ? 'npm run dev' : project.command,
  packageManager: frontend ? 'npm' : '',
  tags: [],
  commands: [{ label: 'dev', command: frontend ? 'npm run dev' : project.command }],
  subprojects: [],
  warnings: [],
});

/** 模拟项目桥接并记录保存调用，不启动 Electron、浏览器或用户项目。 */
function mockBridge(projects = [project]) {
  const state = {
    projects: structuredClone(projects),
    categories: [],
    settings: { view: 'grid', sort: 'updated' },
    desktop: true,
  };
  const listeners = new Set();
  const calls = [];
  return {
    state,
    calls,
    getState: async () => ({ ...structuredClone(state), runtimes: {} }),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async chooseFolder() {
      calls.push('choose');
      return detection(frontendPath, true);
    },
    async detectProject(directory) {
      calls.push('detect:' + directory);
      return detection(directory, true);
    },
    async saveProject(input) {
      calls.push('save');
      const saved = { ...structuredClone(input), id: input.id || 'new' };
      state.projects = state.projects.some((item) => item.id === saved.id)
        ? state.projects.map((item) => (item.id === saved.id ? saved : item))
        : [...state.projects, saved];
      listeners.forEach((listener) => listener({ type: 'library', state: structuredClone(state) }));
      return saved;
    },
    async startProject() {
      calls.push('start');
      throw new Error('表单测试不允许启动服务');
    },
  };
}

/** 挂载完整界面并通过已有菜单进入项目编辑。 */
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
const button = (container, text) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent.trim() === text);
const field = (container, label) =>
  [...container.querySelectorAll('label.field')]
    .find((item) => item.querySelector(':scope > span')?.textContent.trim().startsWith(label))
    ?.querySelector('input, textarea, select');
async function click(target) {
  assert.ok(target, '操作按钮存在');
  await React.act(async () => target.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}
async function type(input, value) {
  assert.ok(input, '配置字段存在');
  const prototype =
    input.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function edit(container) {
  await click(container.querySelector('[aria-label="理科专项更多操作"]'));
  await click(button(container, '编辑项目'));
  return container.querySelector('.project-dialog');
}
async function submit(container) {
  await React.act(async () =>
    container
      .querySelector('#project-form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
}

test('编辑旧项目默认单项目，选前后端后显示两套配置，往返切换保留草稿且不会启动', async (t) => {
  const bridge = mockBridge();
  const container = await mount(t, bridge);
  const dialog = await edit(container);
  assert.equal(button(dialog, '单项目').getAttribute('aria-pressed'), 'true');
  assert.equal(dialog.querySelector('.frontend-service-config'), null);
  await click(button(dialog, '前后端项目'));
  assert.equal(button(dialog, '前后端项目').getAttribute('aria-pressed'), 'true');
  assert.equal(field(dialog, '后端运行目录').value, backendPath);
  assert.equal(field(dialog, '后端启动命令').value, project.command);
  await type(field(dialog, '前端运行目录'), frontendPath);
  await type(field(dialog, '前端启动命令'), 'npm run dev -- --port 5175 --strictPort');
  await type(field(dialog, '前端服务端口'), '5175');
  await click(button(dialog, '单项目'));
  assert.equal(dialog.querySelector('.frontend-service-config'), null);
  await click(button(dialog, '前后端项目'));
  assert.equal(field(dialog, '前端运行目录').value, frontendPath);
  assert.equal(field(dialog, '前端服务端口').value, '5175');
  assert.deepEqual(bridge.calls, []);
  await submit(dialog);
  assert.deepEqual(bridge.calls, ['save']);
  const saved = bridge.state.projects[0];
  assert.equal(saved.launchMode, 'fullstack');
  assert.equal(saved.serviceName, '后端');
  assert.equal(saved.command, project.command);
  assert.equal(saved.services[0].name, '前端');
  assert.equal(saved.services[0].command, 'npm run dev -- --port 5175 --strictPort');
  assert.equal(saved.services[0].port, '5175');
  assert.match(saved.services[0].id, /^[A-Za-z0-9_-]+$/);
});

test('选择前端文件夹只填充前端路径与脚本，不覆盖后端或自动保存', async (t) => {
  const bridge = mockBridge();
  const container = await mount(t, bridge);
  const dialog = await edit(container);
  await click(button(dialog, '前后端项目'));
  await click(dialog.querySelector('[title="选择前端文件夹"]'));
  assert.equal(field(dialog, '前端运行目录').value, frontendPath);
  assert.equal(field(dialog, '前端启动命令').value, 'npm run dev');
  assert.equal(field(dialog, '后端运行目录').value, backendPath);
  assert.equal(field(dialog, '后端启动命令').value, project.command);
  assert.ok(field(dialog, '选择前端脚本'));
  assert.deepEqual(bridge.calls, ['choose']);
  await type(field(dialog, '前端启动命令'), 'npm run custom');
  await click(dialog.querySelector('[title="识别前端目录"]'));
  assert.equal(field(dialog, '前端启动命令').value, 'npm run custom');
  assert.deepEqual(bridge.calls, ['choose', 'detect:' + frontendPath]);
});

test('已保存前后端项目重新编辑正确回填，切回单项目保存仍保留前端配置', async (t) => {
  const frontend = {
    id: 'frontend',
    name: '前端',
    path: frontendPath,
    command: 'npm run dev',
    port: 5175,
    technology: 'Vue',
  };
  const bridge = mockBridge([
    { ...project, launchMode: 'fullstack', serviceName: '后端', services: [frontend] },
  ]);
  const container = await mount(t, bridge);
  const dialog = await edit(container);
  assert.equal(button(dialog, '前后端项目').getAttribute('aria-pressed'), 'true');
  assert.equal(field(dialog, '前端启动命令').value, 'npm run dev');
  await click(button(dialog, '单项目'));
  assert.equal(dialog.querySelector('.frontend-service-config'), null);
  await submit(dialog);
  assert.equal(bridge.state.projects[0].launchMode, 'single');
  assert.deepEqual(bridge.state.projects[0].services, [frontend]);
  assert.deepEqual(bridge.calls, ['save']);
});

test('前后端模式的两条命令与运行目录均为必填，切回单项目解除前端必填约束', async (t) => {
  const bridge = mockBridge();
  const container = await mount(t, bridge);
  const dialog = await edit(container);
  await click(button(dialog, '前后端项目'));
  assert.equal(field(dialog, '后端启动命令').required, true);
  assert.equal(field(dialog, '前端启动命令').required, true);
  assert.equal(field(dialog, '前端运行目录').required, true);
  assert.equal(dialog.querySelector('#project-form').checkValidity(), false);
  await click(button(dialog, '单项目'));
  assert.equal(field(dialog, '启动命令').required, false);
  assert.equal(dialog.querySelector('#project-form').checkValidity(), true);
  assert.deepEqual(bridge.calls, []);
});
