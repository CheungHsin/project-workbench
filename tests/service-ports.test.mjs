import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { ProjectRuntime } from '../electron/core/runtime.js';
import { ProjectServiceRuntime } from '../electron/core/service-runtime.js';
import { ProjectOperations } from '../electron/core/project-operations.js';
import { PortActions } from '../electron/core/port-actions.js';

/** 使用内存监听表验证完整启动、分端诊断与释放流程，不操作真实服务。 */
function harness({ occupied = [] } = {}) {
  const project = {
    id: 'fullstack',
    name: '理科专项',
    launchMode: 'fullstack',
    serviceName: '后端',
    path: path.resolve('.tmp/tests/backend'),
    command: 'java -jar app.jar --server.port=8553',
    port: 8553,
    services: [
      {
        id: 'frontend',
        name: '前端',
        path: path.resolve('.tmp/tests/frontend'),
        command: 'npm run dev -- --port 5175 --strictPort',
        port: 5175,
      },
    ],
  };
  const children = [];
  const stopped = [];
  const external = [...occupied];
  const confirmations = [];
  let actions;
  const raw = new ProjectRuntime({
    directoryStat: async () => ({ isDirectory: () => true }),
    checkPort: (service) => actions.checkBeforeStart(service),
    spawnProcess(command, options) {
      const child = new EventEmitter();
      child.pid = 10000 + children.length;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.port = command.includes('8553') ? 8553 : 5175;
      child.alive = true;
      child.options = options;
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    async killTree(pid) {
      stopped.push(pid);
      const child = children.find((item) => item.pid === pid);
      child.alive = false;
      child.emit('exit', 0);
    },
  });
  const runtime = new ProjectServiceRuntime({ runtime: raw, projectById: () => project });
  const operations = new ProjectOperations({ runtime, projectById: () => project });
  const owners = (port) => [
    ...external.filter((item) => item.port === port),
    ...children
      .filter((child) => child.port === port && child.alive)
      .map((child) => ({
        pid: child.pid,
        port,
        createdAt: 'known-' + child.pid,
        addresses: ['0.0.0.0:' + port],
        ancestors: [],
        canTerminate: true,
      })),
  ];
  actions = new PortActions({
    runtime,
    projectById: () => project,
    inspector: {
      listeners: async (port) => owners(port),
      owners: async (port) => owners(port),
      terminate: async (owner) => {
        external.splice(
          external.findIndex((item) => item.pid === owner.pid),
          1,
        );
      },
      waitUntilFree: async (port) => {
        assert.equal(owners(port).length, 0);
      },
    },
    confirm: async (items, port) => {
      confirmations.push({ items, port });
      return true;
    },
  });
  return { project, runtime, operations, actions, children, stopped, external, confirmations };
}

test('同一项目前端端口诊断归属正确，结束前端保留后端运行', async () => {
  const { project, runtime, operations, actions, children, stopped, confirmations } = harness();
  await operations.start(project.id);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  const info = await actions.diagnose(project.id, null, 'frontend');
  assert.equal(info.port, 5175);
  assert.equal(info.serviceId, 'frontend');
  assert.equal(info.owners.length, 1);
  assert.equal(info.owners[0].managedProjectId, project.id);
  assert.equal(info.owners[0].managedServiceId, 'frontend');
  assert.equal(info.owners[0].managedServiceName, '前端');
  await actions.terminateOwner(project.id, {
    ...info.owners[0],
    port: 5175,
    serviceId: 'frontend',
  });
  assert.equal(runtime.serviceSnapshot(project.id, 'main').status, 'running');
  assert.equal(runtime.serviceSnapshot(project.id, 'frontend').status, 'stopped');
  assert.equal(runtime.snapshot(project.id).status, 'partial');
  assert.deepEqual(stopped, [children.find((item) => item.port === 5175).pid]);
  assert.equal(confirmations[0].port, 5175);
  await operations.stopAll();
});

test('前端失败释放其端口并补启，不重启已正常运行的后端', async () => {
  const blocked = { pid: 9000, port: 5175, createdAt: 'known', canTerminate: true, ancestors: [] };
  const { project, runtime, operations, actions, children, stopped } = harness({
    occupied: [blocked],
  });
  await operations.start(project.id);
  assert.equal(runtime.snapshot(project.id).status, 'partial');
  const backendPid = runtime.serviceSnapshot(project.id, 'main').pid;
  const diagnosis = await actions.diagnose(project.id, undefined, 'frontend');
  assert.equal(diagnosis.port, 5175);
  const result = await operations.launch(project.id, (signal) =>
    actions.releaseAndStart(project.id, 5175, signal, 'frontend'),
  );
  assert.equal(result.cancelled, false);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.equal(runtime.serviceSnapshot(project.id, 'main').pid, backendPid);
  assert.equal(children.length, 2);
  assert.deepEqual(stopped, []);
  await operations.stopAll();
});

test('分端错误日志不会串用另一个服务端口，未知服务不能发起进程操作', async () => {
  const { project, runtime, operations, actions, children, stopped } = harness();
  await operations.start(project.id);
  for (const child of children) {
    child.stdout.write('Web server failed to start. Port ' + child.port + ' was already in use.\n');
    child.alive = false;
    child.emit('exit', 1);
  }
  const frontend = await actions.diagnose(project.id, undefined, 'frontend');
  const backend = await actions.diagnose(project.id, undefined, 'main');
  assert.equal(frontend.port, 5175);
  assert.equal(backend.port, 8553);
  await assert.rejects(actions.diagnose(project.id, 8553, 'unknown'), /不存在/);
  await assert.rejects(actions.releaseAndStart(project.id, 8553, undefined, 'unknown'), /不存在/);
  assert.deepEqual(stopped, []);
});

test('部分运行项目的普通启动补启前端，不停止仍运行的后端', async () => {
  const { project, runtime, operations, children, stopped, external } = harness({
    occupied: [{ pid: 9000, port: 5175, createdAt: 'known', canTerminate: true, ancestors: [] }],
  });
  await operations.start(project.id);
  const backendPid = runtime.serviceSnapshot(project.id, 'main').pid;
  external.length = 0;
  await operations.start(project.id);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.equal(runtime.serviceSnapshot(project.id, 'main').pid, backendPid);
  assert.equal(children.length, 2);
  assert.deepEqual(stopped, []);
  await operations.stopAll();
});
