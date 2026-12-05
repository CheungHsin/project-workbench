import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectOperations } from '../electron/core/project-operations.js';
import { PortActions } from '../electron/core/port-actions.js';

/** 用可控 Promise 模拟卡住的读取和确认，不操作任何真实进程。 */
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function harness() {
  const calls = [];
  const project = { id: 'one', name: '测试项目', command: 'npm run dev', port: 3000 };
  const runtime = {
    activeIds: () => [],
    snapshot: () => ({ status: 'stopped', pid: null }),
    async stop(id) {
      calls.push(`stop:${id}`);
    },
    async stopAll() {
      calls.push('stopAll');
    },
    async start() {
      calls.push('start');
      return { status: 'running' };
    },
  };
  const projectById = (id) => {
    assert.equal(id, project.id);
    return project;
  };
  const operations = new ProjectOperations({ runtime, projectById });
  return { calls, runtime, operations, projectById };
}

test('停止可中断尚未创建运行实例的启动链，旧检查结束也不会再启动', async () => {
  const { calls, runtime, operations } = harness();
  const gate = deferred();
  let count = 0;
  runtime.stop = async () => {
    if (++count === 1) await gate.promise;
  };
  const starting = operations.start('one');
  const cancelled = assert.rejects(starting, { code: 'ABORT_ERR' });
  assert.deepEqual(operations.activeIds(), ['one']);
  await operations.stop('one');
  await cancelled;
  assert.deepEqual(operations.activeIds(), []);
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.includes('start'), false);
  await operations.start('one');
  assert.equal(calls.filter((call) => call === 'start').length, 1);
});

test('重启替换旧启动，旧请求完成不会释放新请求的互斥锁', async () => {
  const { calls, runtime, operations } = harness();
  const first = deferred();
  const second = deferred();
  let count = 0;
  runtime.stop = () => (++count === 1 ? first.promise : second.promise);
  const starting = operations.start('one');
  const cancelled = assert.rejects(starting, { code: 'ABORT_ERR' });
  const restarting = operations.start('one', true);
  await cancelled;
  first.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    operations.withLock('one', async () => {}),
    /其他操作/,
  );
  assert.equal(calls.includes('start'), false);
  second.resolve();
  await restarting;
  assert.equal(calls.filter((call) => call === 'start').length, 1);
});

test('停止全部也取消运行状态尚未出现的端口启动流程', async () => {
  const { operations, calls } = harness();
  const gate = deferred();
  const pending = operations.launch('one', async (signal) => {
    await gate.promise;
    signal.throwIfAborted();
    calls.push('unexpected-start');
  });
  const cancelled = assert.rejects(pending, { code: 'ABORT_ERR' });
  await operations.stopAll();
  await cancelled;
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['stopAll']);
  assert.deepEqual(operations.activeIds(), []);
});

test('重启不能覆盖配置写入，失败后互斥锁会释放', async () => {
  const { operations } = harness();
  const gate = deferred();
  const saving = operations.withLock('one', () => gate.promise);
  await assert.rejects(operations.start('one', true), /其他操作/);
  gate.resolve();
  await saving;
  await assert.rejects(
    operations.launch('one', async () => {
      throw new Error('测试失败');
    }),
    /测试失败/,
  );
  await operations.withLock('one', async () => {});
});

/** 对各等待点注入取消，验证停止之后不再结束占用者或启动项目。 */
for (const phase of ['inspect', 'confirm', 'wait']) {
  test(`释放并启动在 ${phase} 等待时可取消，旧操作不会继续`, async () => {
    const { runtime, calls, projectById, operations } = harness();
    const gate = deferred();
    const entered = deferred();
    let owners = [{ pid: 9000, createdAt: 'known', canTerminate: true, ancestors: [] }];
    const pause = async (stage) => {
      if (stage !== phase) return;
      entered.resolve();
      await gate.promise;
    };
    const actions = new PortActions({
      runtime,
      projectById,
      inspector: {
        async owners() {
          await pause('inspect');
          return owners;
        },
        async terminate() {
          calls.push('kill');
          owners = [];
        },
        async waitUntilFree() {
          await pause('wait');
        },
      },
      confirm: async () => {
        await pause('confirm');
        return true;
      },
    });
    const starting = operations.launch('one', (signal) =>
      actions.releaseAndStart('one', 3000, signal),
    );
    const cancelled = assert.rejects(starting, { code: 'ABORT_ERR' });
    await entered.promise;
    await operations.stop('one');
    await cancelled;
    gate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.includes('start'), false);
    assert.equal(calls.includes('kill'), phase === 'wait');
  });
}

test('普通启动对已运行服务保持幂等，不隐式停止服务', async () => {
  const { runtime, operations, calls } = harness();
  runtime.snapshot = () => ({ status: 'running', pid: 9000 });
  await operations.start('one');
  assert.deepEqual(calls, ['start']);
  await operations.start('one', true);
  assert.deepEqual(calls, ['start', 'stop:one', 'start']);
});

test('停止全部期间阻止新启动，重复调用共享等待且完成后恢复', async () => {
  const { runtime, operations, calls } = harness();
  const gate = deferred();
  runtime.stopAll = () => gate.promise;
  const first = operations.stopAll();
  assert.equal(operations.stopAll(), first);
  await assert.rejects(operations.start('one'), /正在停止所有项目/);
  await assert.rejects(
    operations.launch('one', async () => {
      calls.push('unexpected');
    }),
    /正在停止所有项目/,
  );
  assert.deepEqual(calls, []);
  gate.resolve();
  await first;
  await operations.start('one');
  assert.equal(calls.includes('start'), true);
});
