import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ProjectRuntime, isActive } from '../electron/core/runtime.js';
import { ProjectServiceRuntime } from '../electron/core/service-runtime.js';
import { getProjectServices } from '../electron/core/services.js';

const project = {
  id: 'full-project',
  name: '前后端项目',
  path: 'D:\\后端目录',
  command: 'java -jar app.jar',
  serviceName: '后端',
  port: 8553,
  technology: 'Java',
  launchMode: 'fullstack',
  services: [
    {
      id: 'web',
      name: '前端',
      path: 'D:\\前端目录',
      command: 'npm run dev',
      port: 5175,
      technology: 'Vue',
    },
  ],
};

/** 所有进程、文件和端口检查均由内存替身完成，不执行真实服务命令。 */
function harness(options = {}) {
  const children = [];
  const killed = [];
  const calls = [];
  const events = [];
  const started = [];
  const projects = new Map([[project.id, project]]);
  const raw = new ProjectRuntime({
    directoryStat: async () => ({ isDirectory: () => true }),
    spawnProcess(command, config) {
      const child = new EventEmitter();
      child.pid = 40000 + children.length;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      children.push(child);
      calls.push({ command, config });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    killTree: async (pid) => {
      killed.push(pid);
      children.find((child) => child.pid === pid).emit('close', 1);
    },
    ...options,
  });
  const runtime = new ProjectServiceRuntime({
    runtime: raw,
    projectById: (id) => {
      if (!projects.has(id)) throw new Error('项目不存在');
      return projects.get(id);
    },
  });
  runtime.on('event', (event) => events.push(event));
  runtime.on('started', (id) => started.push(id));
  return { runtime, raw, children, killed, calls, events, started, projects };
}

test('旧单服务与显式单项目模式兼容，保留的前端配置不会执行', async () => {
  const old = { ...project, launchMode: undefined, services: undefined };
  assert.equal(getProjectServices(old).length, 1);
  assert.equal(getProjectServices({ ...project, launchMode: undefined }).length, 2);
  assert.deepEqual(
    getProjectServices({ ...project, launchMode: 'single' }).map((service) => service.id),
    ['main'],
  );
  assert.equal(getProjectServices({ ...old, serviceName: undefined })[0].name, '主服务');
  const { runtime, children } = harness();
  await runtime.start({ ...project, launchMode: 'single' });
  assert.equal(children.length, 1);
  assert.equal(runtime.snapshot(project.id).services.length, 1);
  await runtime.stopAll();
});

test('未启动也可读取全部入口与各自端口，未知或删除项目不崩溃', () => {
  const { runtime } = harness();
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
  assert.deepEqual(
    runtime.snapshot(project.id).services.map((service) => service.port),
    [8553, 5175],
  );
  assert.equal(runtime.serviceProject(project.id, 'web').path, project.services[0].path);
  assert.equal(runtime.serviceProject(project.id, 'web').name, '前端');
  assert.equal(runtime.serviceSnapshot(project.id, 'web').status, 'stopped');
  assert.deepEqual(runtime.snapshot('removed').services, []);
});

test('前后端并行进行目录检查且每个入口保持独立目录和命令', async () => {
  const waiting = [];
  const { runtime, children, calls, started } = harness({
    directoryStat: (directory) => new Promise((resolve) => waiting.push({ directory, resolve })),
  });
  const operation = runtime.start(project);
  assert.deepEqual(
    waiting.map((entry) => entry.directory),
    [project.path, project.services[0].path],
  );
  assert.equal(runtime.snapshot(project.id).status, 'starting');
  for (const entry of waiting) entry.resolve({ isDirectory: () => true });
  await operation;
  assert.equal(children.length, 2);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.deepEqual(
    calls.map((call) => call.config.cwd),
    [project.path, project.services[0].path],
  );
  assert.match(calls[0].command, /java -jar app.jar/);
  assert.match(calls[1].command, /npm run dev/);
  assert.deepEqual(started, [project.id]);
  await runtime.stopAll();
});

test('同一项目连续点击启动只创建每个入口一个进程', async () => {
  const { runtime, children } = harness();
  await Promise.all([runtime.start(project), runtime.start(project), runtime.start(project)]);
  await runtime.start(project);
  assert.equal(children.length, 2);
  assert.deepEqual(runtime.activeIds(), [project.id]);
  await runtime.stopAll();
});

test('局部端口预检失败保留成功服务，重试只补启动失败入口并保留其他日志', async () => {
  let frontChecks = 0;
  const { runtime, children, events } = harness({
    checkPort: async (service) => {
      if (service.serviceId === 'web' && frontChecks++ === 0) throw new Error('5175 已被占用');
    },
  });
  await runtime.start(project);
  assert.equal(runtime.snapshot(project.id).status, 'partial');
  assert.equal(isActive('partial'), true);
  assert.match(runtime.snapshot(project.id).error, /前端.*5175/);
  assert.equal(children.length, 1);
  const originalPid = children[0].pid;
  const originalStarted = runtime.snapshot(project.id).startedAt;
  children[0].stdout.write('后端保留日志\n');
  await runtime.start(project);
  assert.equal(children.length, 2);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.equal(runtime.serviceSnapshot(project.id).pid, originalPid);
  assert.equal(runtime.snapshot(project.id).startedAt, originalStarted);
  assert.ok(runtime.logs(project.id).some((entry) => entry.text === '后端保留日志'));
  assert.ok(!runtime.logs(project.id).some((entry) => entry.text.includes('5175 已被占用')));
  assert.deepEqual(
    events.filter((event) => event.type === 'service-starting').map((event) => event.serviceId),
    ['main', 'web', 'web'],
  );
  await runtime.stopAll();
});

test('所有入口预检失败聚合为启动错误并保留各服务原因', async () => {
  const { runtime, children } = harness({
    checkPort: async (service) => {
      throw new Error(service.serviceId + ' 端口被占用');
    },
  });
  await assert.rejects(runtime.start(project), /main.*web/);
  assert.equal(runtime.snapshot(project.id).status, 'error');
  assert.equal(
    runtime.snapshot(project.id).services.every((service) => service.status === 'error'),
    true,
  );
  assert.equal(children.length, 0);
  assert.deepEqual(runtime.activeIds(), []);
});

test('取消所有待启动入口后可立即重启，旧目录检查迟到不会创建多余进程', async () => {
  const waiting = [];
  let count = 0;
  const { runtime, children } = harness({
    directoryStat: () =>
      ++count <= 2
        ? new Promise((resolve) => waiting.push(resolve))
        : Promise.resolve({ isDirectory: () => true }),
  });
  const first = runtime.start(project);
  await runtime.stop(project.id);
  await runtime.start(project);
  for (const resolve of waiting) resolve({ isDirectory: () => true });
  await first;
  assert.equal(children.length, 2);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  await runtime.stopAll();
});

test('日志具有来源和全局唯一递增编号，清空不复活旧日志', async () => {
  const { runtime, raw, children, events } = harness();
  await runtime.start(project);
  children[0].stdout.write('后端一行\n');
  children[1].stdout.write('前端一行\n');
  const logs = runtime.logs(project.id);
  assert.equal(new Set(logs.map((entry) => entry.id)).size, logs.length);
  assert.deepEqual(
    logs
      .filter((entry) => entry.text.endsWith('一行'))
      .map((entry) => [entry.serviceId, entry.serviceName]),
    [
      ['main', '后端'],
      ['web', '前端'],
    ],
  );
  assert.ok(logs.every((entry, index) => !index || logs[index - 1].id < entry.id));
  runtime.clearLogs(project.id, 'web');
  assert.ok(runtime.logs(project.id).every((entry) => entry.serviceId === 'main'));
  const before = events.length;
  runtime.clearLogs(project.id);
  assert.equal(runtime.logs(project.id).length, 0);
  assert.ok([...raw.records.keys()].every((key) => raw.logs(key).length === 0));
  assert.deepEqual(events.slice(before), [{ type: 'logs-cleared', projectId: project.id }]);
  children[1].stdout.write('清空后的新日志\n');
  assert.equal(runtime.logs(project.id).length, 1);
  assert.ok(runtime.logs(project.id)[0].id > logs.at(-1).id);
  await runtime.stopAll();
});

test('日志整体有界且不同根项目不共享日志', async () => {
  const { runtime, children, projects } = harness();
  const other = { ...project, id: 'other-project', services: [] };
  projects.set(other.id, other);
  await runtime.start(project);
  await runtime.start(other);
  for (let index = 0; index < 900; index++)
    children[index % 2].stdout.write('line ' + index + '\n');
  children[2].stdout.write('仅另一个项目\n');
  assert.equal(runtime.logs(project.id).length, 800);
  assert.equal(
    runtime.logs(other.id).some((entry) => entry.text === '仅另一个项目'),
    true,
  );
  assert.equal(
    runtime.logs(project.id).some((entry) => entry.text === '仅另一个项目'),
    false,
  );
  const ids = [...runtime.logs(project.id), ...runtime.logs(other.id)].map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  await runtime.stopAll();
});

test('前端 URL 优先且根启动时间不会因第二服务更新或输出而变化', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  const startedAt = runtime.snapshot(project.id).startedAt;
  children[1].stdout.write('http://localhost:5175/\n');
  children[0].stdout.write('http://localhost:8553/\n');
  assert.equal(runtime.snapshot(project.id).url, 'http://localhost:5175/');
  assert.equal(runtime.snapshot(project.id).startedAt, startedAt);
  assert.equal(runtime.serviceSnapshot(project.id).url, 'http://localhost:8553/');
  assert.equal(runtime.serviceSnapshot(project.id, 'web').url, 'http://localhost:5175/');
  await runtime.stopAll();
});

test('任一服务 PID 与后代均归属正确，单独停止前端保留后端并可补启动', async () => {
  const { runtime, children, killed } = harness();
  await runtime.start(project);
  assert.deepEqual(runtime.findManagedOwner({ pid: children[1].pid }), {
    projectId: project.id,
    serviceId: 'web',
  });
  assert.deepEqual(runtime.findManagedOwner({ pid: 90000, ancestors: [children[1].pid] }), {
    projectId: project.id,
    serviceId: 'web',
  });
  assert.equal(runtime.findManagedOwner({ pid: 90001, ancestors: [] }), null);
  await runtime.stopService(project.id, 'web');
  assert.deepEqual(killed, [children[1].pid]);
  assert.equal(runtime.snapshot(project.id).status, 'partial');
  assert.equal(runtime.serviceSnapshot(project.id).status, 'running');
  await runtime.start(project);
  assert.equal(children.length, 3);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  await runtime.stopAll();
});

test('退出停止全部服务，部分停止失败也会继续清理其他项目和入口', async () => {
  const { runtime, children, projects } = harness({
    killTree: async (pid) => {
      if (pid === 40000) throw new Error('模拟拒绝停止后端');
      children.find((child) => child.pid === pid).emit('close', 1);
    },
  });
  const other = { ...project, id: 'other-project', services: [] };
  projects.set(other.id, other);
  await runtime.start(project);
  await runtime.start(other);
  projects.delete(project.id);
  await assert.rejects(runtime.stopAll(), /模拟拒绝停止/);
  assert.equal(runtime.serviceSnapshot(project.id).status, 'running');
  assert.equal(runtime.serviceSnapshot(project.id, 'web').status, 'stopped');
  assert.equal(runtime.snapshot(other.id).status, 'stopped');
  children[0].emit('close', 0);
});

test('旧服务延迟输出不会污染重试日志，停止后切换单项目模式不复活额外服务', async () => {
  const { runtime, children, projects } = harness();
  await runtime.start(project);
  children[1].emit('error', new Error('旧前端失败'));
  await runtime.start(project);
  children[1].stdout.write('旧前端迟到输出\n');
  children[1].emit('close', 1);
  assert.ok(!runtime.logs(project.id).some((entry) => entry.text.includes('旧前端')));
  await runtime.stopAll();
  const single = { ...project, launchMode: 'single' };
  projects.set(project.id, single);
  await runtime.start(single);
  assert.equal(children.length, 4);
  assert.equal(runtime.snapshot(project.id).services.length, 1);
  await runtime.stopAll();
});

test('仅配置前端命令也可启动，完全空配置明确报错', async () => {
  const { runtime, children, projects } = harness();
  const frontendOnly = { ...project, command: '' };
  projects.set(project.id, frontendOnly);
  await runtime.start(frontendOnly);
  assert.equal(children.length, 1);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  await runtime.stopAll();
  const empty = { ...project, command: '', services: [] };
  projects.set(project.id, empty);
  await assert.rejects(runtime.start(empty), /启动命令/);
});

test('其他入口仍检查中时停止单服务，补启动不复用已取消的组等待', async () => {
  let frontDirectory;
  const { runtime, children } = harness({
    directoryStat: (directory) =>
      directory === project.services[0].path
        ? new Promise((resolve) => {
            frontDirectory = resolve;
          })
        : Promise.resolve({ isDirectory: () => true }),
  });
  const original = runtime.start(project);
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  await runtime.stopService(project.id, 'main');
  await runtime.start(project);
  assert.equal(children.length, 2);
  assert.equal(runtime.serviceSnapshot(project.id).status, 'running');
  assert.equal(runtime.serviceSnapshot(project.id, 'web').status, 'starting');
  frontDirectory({ isDirectory: () => true });
  await original;
  assert.equal(children.length, 3);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  await runtime.stopAll();
});

test('服务日志筛选不混入另一入口错误端口，重新整组启动采用新时间', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  children[0].stderr.write('Port 8553 was already in use\n');
  children[1].stderr.write('Port 5175 was already in use\n');
  assert.equal(
    runtime.logs(project.id, 'web').some((entry) => entry.text.includes('8553')),
    false,
  );
  assert.equal(
    runtime.logs(project.id, 'main').some((entry) => entry.text.includes('5175')),
    false,
  );
  const first = runtime.snapshot(project.id).startedAt;
  await runtime.stopAll();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await runtime.start(project);
  assert.notEqual(runtime.snapshot(project.id).startedAt, first);
  await runtime.stopAll();
});

test('后端先输出网址时等待前端，后续前端地址到达不改变本轮启动时间', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  const startedAt = runtime.snapshot(project.id).startedAt;
  children[0].stdout.write('http://localhost:8553/\n');
  assert.equal(runtime.snapshot(project.id).url, '');
  assert.equal(runtime.snapshot(project.id).startedAt, startedAt);
  children[1].stdout.write('http://localhost:5175/\n');
  assert.equal(runtime.snapshot(project.id).url, 'http://localhost:5175/');
  assert.equal(runtime.snapshot(project.id).startedAt, startedAt);
  await runtime.stopAll();
});

test('单项目继续使用唯一入口输出的网址，前端运行且后端失败时保留前端网址', async () => {
  const single = harness();
  await single.runtime.start({ ...project, launchMode: 'single' });
  single.children[0].stdout.write('http://localhost:8553/\n');
  assert.equal(single.runtime.snapshot(project.id).url, 'http://localhost:8553/');
  await single.runtime.stopAll();
  const partial = harness({
    checkPort: async (service) => {
      if (service.serviceId === 'main') throw new Error('8553 已被占用');
    },
  });
  await partial.runtime.start(project);
  partial.children[0].stdout.write('http://localhost:5175/\n');
  assert.equal(partial.runtime.snapshot(project.id).status, 'partial');
  assert.equal(partial.runtime.snapshot(project.id).url, 'http://localhost:5175/');
  await partial.runtime.stopAll();
});
