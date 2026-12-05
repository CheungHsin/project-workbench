import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ProjectRuntime, findLocalUrl } from '../electron/core/runtime.js';

const project = { id: 'project-1', path: 'D:\\项目 包含空格', command: 'npm run dev' };

/** 用内存流和模拟子进程验证生命周期，不执行任何真实项目命令。 */
function harness(options = {}) {
  const children = [];
  const killed = [];
  const calls = [];
  const runtime = new ProjectRuntime({
    directoryStat: async () => ({ isDirectory: () => true }),
    spawnProcess(command, config) {
      calls.push({ command, config });
      const child = new EventEmitter();
      child.pid = 20000 + children.length;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    killTree: async (pid) => {
      killed.push(pid);
      children.find((child) => child.pid === pid).emit('close', 1);
    },
    ...options,
  });
  return { runtime, children, killed, calls };
}

test('连续启动同一项目只创建一个进程，保留正确的运行目录', async () => {
  const { runtime, children, calls } = harness();
  await Promise.all([runtime.start(project), runtime.start(project), runtime.start(project)]);
  assert.equal(children.length, 1);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.equal(calls[0].config.cwd, project.path);
  assert.equal(calls[0].config.windowsHide, true);
  await runtime.stopAll();
});

test('停止只针对自身 PID，并等待进程树关闭，支持再次启动', async () => {
  const { runtime, killed, children } = harness();
  await runtime.start(project);
  await Promise.all([runtime.stop(project.id), runtime.stop(project.id)]);
  assert.deepEqual(killed, [20000]);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
  await runtime.start(project);
  assert.equal(children.length, 2);
  await runtime.stopAll();
});

test('启动前取消无需创建或终止进程', async () => {
  let release;
  const { runtime, children, killed } = harness({
    directoryStat: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  const starting = runtime.start(project);
  const stopping = runtime.stop(project.id);
  release({ isDirectory: () => true });
  await Promise.all([starting, stopping]);
  assert.equal(children.length, 0);
  assert.equal(killed.length, 0);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
});

test('中文 UTF-8 分块不乱码，跨块网址不提前打开错误端口', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  const text = Buffer.from('中文日志\nLocal: http://localhost:5173/\n');
  const prefix = Buffer.from('中文日志\nLocal: http://localhost:5').length;
  children[0].stdout.write(text.subarray(0, 2));
  children[0].stdout.write(text.subarray(2, prefix));
  assert.equal(runtime.snapshot(project.id).url, '');
  children[0].stdout.write(text.subarray(prefix));
  assert.equal(runtime.snapshot(project.id).url, 'http://localhost:5173/');
  assert.ok(runtime.logs(project.id).some((entry) => entry.text === '中文日志'));
  await runtime.stopAll();
});

test('本地 URL 转换通配监听地址，拒绝外部主机和伪装主机', () => {
  assert.equal(findLocalUrl('\x1b[32mhttp://0.0.0.0:8000/\x1b[0m'), 'http://localhost:8000/');
  assert.equal(findLocalUrl('http://[::]:3000/'), 'http://localhost:3000/');
  assert.equal(findLocalUrl('https://example.com'), '');
  assert.equal(findLocalUrl('http://localhost.evil.example:3000'), '');
  assert.equal(findLocalUrl('http://127.0.0.1:9000/docs'), 'http://127.0.0.1:9000/docs');
});

test('启动错误和异常退出显示失败，而用户停止显示未运行', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  children[0].stderr.write('依赖不存在\n');
  children[0].emit('close', 1);
  assert.equal(runtime.snapshot(project.id).status, 'error');
  assert.match(runtime.snapshot(project.id).error, /退出码 1/);
  await runtime.start(project);
  children[1].emit('error', new Error('ENOENT'));
  assert.equal(runtime.snapshot(project.id).status, 'error');
  assert.match(runtime.logs(project.id).at(-1).text, /ENOENT/);
});

test('停止失败保留运行状态，可重试，不谎报已停止', async () => {
  let attempt = 0;
  const { runtime, children } = harness({
    killTree: async () => {
      if (++attempt === 1) throw new Error('Access denied');
      children[0].emit('close', 1);
    },
  });
  await runtime.start(project);
  await assert.rejects(() => runtime.stop(project.id), /Access denied/);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  await runtime.stop(project.id);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
});

test('停止超时后保留运行状态', async () => {
  const { runtime, children } = harness({ killTree: async () => {}, stopTimeout: 10 });
  await runtime.start(project);
  await assert.rejects(() => runtime.stop(project.id), /超时/);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  children[0].emit('close', 0);
});

test('日志有界并支持清空，不配置命令或目录失效时不创建进程', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  for (let index = 0; index < 1000; index++) children[0].stdout.write(`line ${index}\n`);
  assert.equal(runtime.logs(project.id).length, 800);
  assert.equal(runtime.logs(project.id).at(-1).text, 'line 999');
  runtime.clearLogs(project.id);
  assert.equal(runtime.logs(project.id).length, 0);
  await runtime.stopAll();
  const invalid = harness({
    directoryStat: async () => {
      throw new Error('ENOENT');
    },
  });
  await assert.rejects(() => invalid.runtime.start(project), /ENOENT/);
  await assert.rejects(() => invalid.runtime.start({ ...project, command: '' }), /启动命令/);
  assert.equal(invalid.children.length, 0);
});
test('旧进程延迟关闭不会污染新一轮启动的日志和状态', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  children[0].emit('error', new Error('旧进程失败'));
  await runtime.start(project);
  children[0].stdout.write('不应出现在新会话\n');
  children[0].emit('close', 1);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.equal(
    runtime.logs(project.id).some((entry) => entry.text.includes('不应出现')),
    false,
  );
  assert.equal(
    runtime.logs(project.id).some((entry) => entry.text.includes('旧进程')),
    false,
  );
  await runtime.stopAll();
});

test('目录检查一直无响应时仍可立即取消启动，并允许下一次启动', { timeout: 1000 }, async () => {
  let attempt = 0;
  const { runtime, children } = harness({
    directoryStat: () =>
      ++attempt === 1 ? new Promise(() => {}) : Promise.resolve({ isDirectory: () => true }),
  });
  const starting = runtime.start(project);
  const stopped = await runtime.stop(project.id);
  assert.equal(stopped.status, 'stopped');
  await starting;
  assert.equal(children.length, 0);
  await runtime.start(project);
  assert.equal(children.length, 1);
  await runtime.stopAll();
});

test('取消后的目录检查延迟失败不会覆盖新会话', async () => {
  let rejectDirectory;
  let attempt = 0;
  const { runtime, children } = harness({
    directoryStat: () =>
      ++attempt === 1
        ? new Promise((_, reject) => {
            rejectDirectory = reject;
          })
        : Promise.resolve({ isDirectory: () => true }),
  });
  const starting = runtime.start(project);
  await runtime.stop(project.id);
  await runtime.start(project);
  rejectDirectory(new Error('旧目录失效'));
  await starting;
  assert.equal(children.length, 1);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.equal(runtime.snapshot(project.id).error, '');
  assert.equal(
    runtime.logs(project.id).some((entry) => entry.text.includes('旧目录')),
    false,
  );
  await runtime.stopAll();
});

test('目录检查有明确超时，失败后能恢复启动', async () => {
  let attempt = 0;
  const { runtime, children } = harness({
    startTimeout: 10,
    directoryStat: () =>
      ++attempt === 1 ? new Promise(() => {}) : Promise.resolve({ isDirectory: () => true }),
  });
  await assert.rejects(runtime.start(project), /检查项目目录超时/);
  assert.equal(runtime.snapshot(project.id).status, 'error');
  assert.equal(children.length, 0);
  await runtime.start(project);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  await runtime.stopAll();
});

test('命令进程已退出但输出管道未关闭时及时恢复状态并支持重新启动', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  children[0].emit('exit', 0);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
  assert.equal(runtime.snapshot(project.id).pid, null);
  assert.deepEqual(runtime.activeIds(), []);
  await runtime.start(project);
  children[0].stdout.write('旧管道残留输出\n');
  children[0].emit('close', 0);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.equal(
    runtime.logs(project.id).some((entry) => entry.text.includes('旧管道')),
    false,
  );
  await runtime.stopAll();
});

test('停止命令本身无响应也会超时并允许重试', async () => {
  let attempt = 0;
  const { runtime, children } = harness({
    stopTimeout: 10,
    killTree: () => {
      if (++attempt === 1) return new Promise(() => {});
      children[0].emit('exit', 0);
      return Promise.resolve();
    },
  });
  await runtime.start(project);
  await assert.rejects(runtime.stop(project.id), /停止超时/);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  assert.match(runtime.snapshot(project.id).error, /停止失败/);
  await runtime.stop(project.id);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
  assert.equal(runtime.snapshot(project.id).error, '');
});

test('根进程退出后停止工具仍无响应时有界恢复，不锁住后续操作', { timeout: 1000 }, async () => {
  let attempt = 0;
  const { runtime, children } = harness({
    stopTimeout: 10,
    killTree: () => {
      if (++attempt > 1) {
        children[1].emit('exit', 0);
        return Promise.resolve();
      }
      queueMicrotask(() => children[0].emit('exit', null, 'SIGTERM'));
      return new Promise(() => {});
    },
  });
  await runtime.start(project);
  await assert.rejects(runtime.stop(project.id), /停止超时/);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
  assert.equal(runtime.snapshot(project.id).pid, null);
  assert.match(runtime.snapshot(project.id).error, /停止工具未完成/);
  await runtime.start(project);
  await runtime.stopAll();
});

test('进程创建事件尚未到达时可以停止，取消后不触发自动打开', async () => {
  let child;
  const killed = [];
  const { runtime } = harness({
    spawnProcess() {
      child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      return child;
    },
    killTree: async (pid, options) => {
      killed.push(pid);
      assert.equal(options.cwd, project.path);
      child.emit('exit', 0);
    },
  });
  let opened = 0;
  runtime.on('started', () => opened++);
  await runtime.start(project);
  const stopping = runtime.stop(project.id);
  child.pid = 21000;
  child.emit('spawn');
  await stopping;
  assert.deepEqual(killed, [21000]);
  assert.equal(opened, 0);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
});

test('系统提示进程不存在时以子进程已退出信息恢复状态', async () => {
  const { runtime, children } = harness({
    killTree: async () => {
      children[0].exitCode = 0;
      throw new Error('找不到进程');
    },
  });
  await runtime.start(project);
  await runtime.stop(project.id);
  assert.equal(runtime.snapshot(project.id).status, 'stopped');
  assert.equal(runtime.snapshot(project.id).pid, null);
});

test('exit 后仍收集剩余输出，close 不重复写入退出日志', async () => {
  const { runtime, children } = harness();
  await runtime.start(project);
  children[0].stdout.write('最后一条');
  children[0].emit('exit', 0);
  children[0].emit('close', 0);
  assert.equal(runtime.logs(project.id).filter((entry) => entry.text === '最后一条').length, 1);
  assert.equal(
    runtime.logs(project.id).filter((entry) => entry.text.includes('进程已退出')).length,
    1,
  );
});

test('重复启动返回最新运行状态，不复用启动时的过期快照', async () => {
  let child;
  const { runtime } = harness({
    spawnProcess() {
      child = new EventEmitter();
      child.pid = 22000;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      return child;
    },
    killTree: async () => child.emit('close', 0),
  });
  const first = await runtime.start(project);
  assert.equal(first.status, 'starting');
  child.emit('spawn');
  const repeated = await runtime.start(project);
  assert.equal(repeated.status, 'running');
  assert.equal(repeated.startedAt, runtime.snapshot(project.id).startedAt);
  await runtime.stopAll();
});

test('根进程先退出时等待整个进程树停止，重复停止共享等待且重启不抢跑', async () => {
  let releaseTree;
  const treeFinished = new Promise((resolve) => {
    releaseTree = resolve;
  });
  const { runtime, children } = harness({
    killTree: (pid) => {
      const child = children.find((item) => item.pid === pid);
      child.emit('exit', 0);
      return pid === 20000 ? treeFinished : Promise.resolve();
    },
  });
  await runtime.start(project);
  let stopped = false;
  const stopping = runtime.stop(project.id);
  stopping.then(() => {
    stopped = true;
  });
  assert.equal(runtime.snapshot(project.id).status, 'stopping');
  assert.equal(runtime.snapshot(project.id).pid, null);
  assert.deepEqual(runtime.activeIds(), [project.id]);
  assert.equal(runtime.stop(project.id), stopping);
  const restarting = runtime.stop(project.id).then(() => runtime.start(project));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(children.length, 1);
  releaseTree();
  await Promise.all([stopping, restarting]);
  assert.equal(children.length, 2);
  assert.equal(runtime.snapshot(project.id).status, 'running');
  await runtime.stopAll();
});
