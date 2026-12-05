import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ProjectRuntime } from '../electron/core/runtime.js';
import { PortActions } from '../electron/core/port-actions.js';
import { ProjectOperations } from '../electron/core/project-operations.js';

const directory = path.resolve('.tmp/tests/startup-ports');
const frontend = {
  id: 'frontend',
  path: directory,
  command: 'npm run dev -- --port 5175',
  port: 5175,
};
const backend = {
  id: 'backend',
  path: directory,
  command: 'java -jar app.jar --spring.profiles.active=dev',
  port: 8553,
};

/** 用内存监听表与子进程替身验证双端启动，全程不创建真实服务或结束系统进程。 */
function harness({ occupied = [], check, timeout = 15000 } = {}) {
  const projects = new Map([frontend, backend].map((project) => [project.id, project]));
  const children = [];
  const queries = [];
  const killed = [];
  let actions;
  const runtime = new ProjectRuntime({
    directoryStat: async () => ({ isDirectory: () => true }),
    checkPort: check || ((project) => actions.checkBeforeStart(project)),
    startTimeout: timeout,
    spawnProcess(command, config) {
      const child = new EventEmitter();
      child.pid = 20000 + children.length;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.command = command;
      child.config = config;
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    async killTree(pid) {
      killed.push(pid);
      children.find((child) => child.pid === pid).emit('exit', 0);
    },
  });
  const projectById = (id) => projects.get(id);
  const inspector = {
    async listeners(port) {
      queries.push(port);
      return occupied.includes(port) ? [{ pid: 9000, addresses: [`0.0.0.0:${port}`] }] : [];
    },
    async owners(port) {
      return this.listeners(port);
    },
  };
  actions = new PortActions({ runtime, projectById, inspector });
  const operations = new ProjectOperations({ runtime, projectById });
  return { runtime, actions, operations, children, queries, killed, occupied, inspector };
}

/** 构造可控预检，验证取消和超时后旧请求不会创建进程。 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test('前端 5175 与 Java 后端 8553 可并行启动，分别检查各自端口', async () => {
  const { runtime, operations, children, queries } = harness();
  await Promise.all([operations.start('frontend'), operations.start('backend')]);
  assert.equal(runtime.snapshot('frontend').status, 'running');
  assert.equal(runtime.snapshot('backend').status, 'running');
  assert.deepEqual(
    queries.sort((a, b) => a - b),
    [5175, 8553],
  );
  assert.equal(children.length, 2);
  assert.ok(children.some((child) => child.command.endsWith(backend.command)));
  assert.ok(children.every((child) => child.config.cwd === directory));
  await runtime.stopAll();
});

test('后端端口冲突在执行 Java 前阻止启动，不影响运行中的前端或结束占用者', async () => {
  const { runtime, operations, children, queries, killed } = harness({ occupied: [8553] });
  await operations.start('frontend');
  await assert.rejects(operations.start('backend'), /端口 8553.*占用/);
  assert.equal(children.length, 1);
  assert.equal(runtime.snapshot('frontend').status, 'running');
  assert.equal(runtime.snapshot('backend').status, 'error');
  assert.match(runtime.snapshot('backend').error, /8553.*占用/);
  assert.match(runtime.snapshot('backend').error, /未执行启动/);
  assert.equal(runtime.snapshot('backend').pid, null);
  assert.equal(runtime.snapshot('backend').exitCode, null);
  assert.deepEqual(killed, []);
  assert.deepEqual(queries, [5175, 8553]);
  assert.ok(runtime.logs('backend').some((entry) => entry.text.includes('未执行启动')));
  await runtime.stopAll();
});

test('占用解除后可重试，已运行项目的重复启动不重新预检自身端口', async () => {
  const { runtime, operations, children, queries, occupied } = harness({ occupied: [8553] });
  await assert.rejects(operations.start('backend'), /8553/);
  occupied.length = 0;
  await operations.start('backend');
  occupied.push(8553);
  await operations.start('backend');
  assert.equal(children.length, 1);
  assert.deepEqual(queries, [8553, 8553]);
  assert.equal(runtime.snapshot('backend').error, '');
  await runtime.stopAll();
});

test('只有技术栈常见端口时不预检猜测端口，不因其他服务监听 8080 误拦截', async () => {
  const { runtime, children, queries } = harness({ occupied: [8080] });
  await runtime.start({ ...backend, port: null, technology: 'Spring Boot' });
  assert.equal(children.length, 1);
  assert.deepEqual(queries, []);
  await runtime.stopAll();
});

test('端口查询失败明确报告失败，不创建进程也不显示为运行中', async () => {
  const { runtime, inspector, children } = harness();
  inspector.listeners = async () => {
    throw new Error('查询工具不可用');
  };
  await assert.rejects(runtime.start(backend), /无法检查服务端口 8553.*查询工具不可用/);
  assert.equal(children.length, 0);
  assert.equal(runtime.snapshot('backend').status, 'error');
});

test('预检期间取消后不会启动，旧预检晚到失败也不覆盖新的运行实例', async () => {
  const gate = deferred();
  const entered = deferred();
  let count = 0;
  const { runtime, children } = harness({
    check: () => {
      if (++count === 1) {
        entered.resolve();
        return gate.promise;
      }
    },
  });
  const starting = runtime.start(backend);
  await entered.promise;
  await runtime.stop('backend');
  await starting;
  assert.equal(children.length, 0);
  await runtime.start(backend);
  gate.reject(new Error('旧端口查询失败'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 1);
  assert.equal(runtime.snapshot('backend').status, 'running');
  assert.equal(runtime.snapshot('backend').error, '');
  await runtime.stopAll();
});

test('端口预检超时后恢复操作，晚到结果不创建额外进程', async () => {
  const gate = deferred();
  const { runtime, children } = harness({ check: () => gate.promise, timeout: 15 });
  await assert.rejects(runtime.start(backend), /检查服务端口超时/);
  assert.equal(runtime.snapshot('backend').status, 'error');
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 0);
});

test('Spring 端口错误即使在 exit 后作为无换行尾部到达，也会提升通用退出错误', async () => {
  const { runtime, children } = harness();
  await runtime.start(backend);
  children[0].stdout.write('Web server failed to start. Port 8553 was already');
  children[0].emit('exit', 1);
  assert.match(runtime.snapshot('backend').error, /退出码 1/);
  children[0].stdout.write(' in use.');
  children[0].emit('close', 1);
  assert.match(runtime.snapshot('backend').error, /端口 8553.*占用/);
  const info = await new PortActions({
    runtime,
    projectById: () => ({ ...backend, port: 8080 }),
    inspector: { owners: async () => [] },
  }).diagnose('backend');
  assert.equal(info.port, 8553);
  await runtime.start(backend);
  children[1].stderr.write('Database credentials are invalid\n');
  children[1].emit('exit', 1);
  assert.match(runtime.snapshot('backend').error, /退出码 1/);
  assert.equal(runtime.snapshot('backend').error.includes('8553'), false);
});

test('前端配置中的后端端口和 Vite 预览端口仅用于诊断，不阻断独立启动', async (t) => {
  const temporaryRoot = path.resolve('.tmp/tests');
  await fs.mkdir(temporaryRoot, { recursive: true });
  const projectPath = await fs.mkdtemp(path.join(temporaryRoot, 'independent-ports-'));
  t.after(async () => {
    if (!projectPath.startsWith(temporaryRoot + path.sep)) throw new Error('清理目录越界');
    await fs.rm(projectPath, { recursive: true, force: true });
  });
  await fs.writeFile(
    path.join(projectPath, '.env'),
    'SERVER_PORT=8553\nVITE_API_URL=http://localhost:8553',
  );
  await fs.writeFile(
    path.join(projectPath, 'vite.config.js'),
    'export default { preview: { port: 8553 }, server: { port: 5175 } }',
  );
  const { runtime, children, queries } = harness({ occupied: [8553] });
  await runtime.start({
    ...frontend,
    path: projectPath,
    command: 'npm run dev',
    port: null,
    technology: 'React',
  });
  assert.equal(children.length, 1);
  assert.deepEqual(queries, []);
  assert.equal(runtime.snapshot('frontend').status, 'running');
  await runtime.stopAll();
});
