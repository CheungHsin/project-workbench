import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  validatePort,
  decodeWindowsOutput,
  runWindowsCommand,
  inferProjectPort,
  parseWindowsListeners,
  isProtectedOwner,
  WindowsPortInspector,
} from '../electron/core/ports.js';
import { PortActions } from '../electron/core/port-actions.js';

const temporaryRoot = path.resolve('.tmp/tests');
async function fixture(t, files) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'ports-'));
  for (const [name, text] of Object.entries(files))
    await fs.writeFile(
      path.join(directory, name),
      typeof text === 'string' ? text : JSON.stringify(text),
    );
  t.after(async () => {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(temporaryRoot + path.sep)) throw new Error('清理目录越界');
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return directory;
}
const listener = (pid = 9000, createdAt = '2026-10-14T06:00:00.000Z') => ({
  pid,
  name: 'node.exe',
  createdAt,
  ancestors: [],
  addresses: ['0.0.0.0:3000'],
  canTerminate: true,
  protected: false,
});

test('只接受合法整数端口，命令注入文本无法进入系统命令', () => {
  assert.equal(validatePort('3000'), 3000);
  for (const value of [
    0,
    65536,
    3.5,
    '3000 & taskkill /im node.exe',
    '1e3',
    null,
    {},
    ' 3000',
    Infinity,
  ])
    assert.throws(() => validatePort(value));
});

test('从 PORT 环境配置识别 screenshot 场景，不把环境文件其他内容返回界面', async (t) => {
  const directory = await fixture(t, {
    'package.json': { scripts: { start: 'node src/server.js' } },
    '.env': 'SECRET=private\nPORT=4200\n',
    '.env.local': 'PORT=7000',
  });
  const result = await inferProjectPort({
    path: directory,
    command: 'yarn run start',
    technology: 'Node.js',
  });
  assert.deepEqual(result, { port: 4200, source: '.env 中的端口配置' });
  assert.equal(JSON.stringify(result).includes('private'), false);
});

test('显式端口和启动参数优先，Vite 开发环境覆盖按文件优先级处理', async (t) => {
  const directory = await fixture(t, {
    '.env': 'PORT=3000',
    '.env.local': 'PORT=4000',
    '.env.development': 'PORT=5000',
    '.env.development.local': 'PORT=6000',
    'package.json': { scripts: { dev: 'vite --port 7000' } },
  });
  const project = { path: directory, command: 'pnpm run dev', technology: 'React' };
  assert.equal((await inferProjectPort({ ...project, port: 8080 })).port, 8080);
  assert.equal(
    (await inferProjectPort({ ...project, command: 'pnpm run dev -- --port 9000' })).port,
    9000,
  );
  assert.equal((await inferProjectPort(project)).port, 7000);
  await fs.writeFile(path.join(directory, 'package.json'), '{}');
  assert.equal((await inferProjectPort(project)).port, 6000);
});

test('Spring JAR 参数识别应用端口与 JVM 属性，应用参数优先', async (t) => {
  const directory = await fixture(t, {});
  const project = { path: directory, technology: 'Spring Boot' };
  for (const command of [
    'java -jar .\\wqc-admin\\target\\wqc-admin.jar --spring.profiles.active=dev --server.port=8553',
    'java -Dserver.port=8553 -jar app.jar --spring.profiles.active=dev',
    '"C:\\Program Files\\Java\\bin\\java.exe" "-Dserver.port=8553" -jar "my app.jar"',
    'java -Dserver.port=8080 -jar app.jar --server.port="8553"',
    'java -Dserver.port=8080 -Dserver.port=8553 -jar app.jar',
  ]) {
    assert.deepEqual(
      await inferProjectPort({ ...project, command }),
      {
        port: 8553,
        source: '启动命令中的端口',
      },
      command,
    );
  }
  assert.equal(
    (
      await inferProjectPort({
        ...project,
        port: 9000,
        command: 'java -jar app.jar --server.port=8553',
      })
    ).port,
    9000,
  );
});

test('无效的 Spring 参数位置或值不能作为启动前的端口依据', async (t) => {
  const directory = await fixture(t, {});
  for (const command of [
    'java -jar app.jar -Dserver.port=8553',
    'java --server.port=8553 -jar app.jar',
    'java -jar app.jar --server.port 8553',
    'java -jar app.jar --server.port=65536',
    'java -jar app.jar --server.port=0',
    'echo java -Dserver.port=8553 -jar app.jar',
  ]) {
    const result = await inferProjectPort(
      { path: directory, command, technology: 'Spring Boot' },
      {},
      { includeDefaults: false },
    );
    assert.equal(result.port, null, command);
  }
});

test('禁用默认猜测时不把前端 5173 或后端 8080 作为真实端口', async (t) => {
  const directory = await fixture(t, { 'package.json': { devDependencies: { vite: '*' } } });
  const frontend = { path: directory, command: 'npm run dev', technology: 'React' };
  assert.equal((await inferProjectPort(frontend)).port, 5173);
  assert.equal((await inferProjectPort(frontend, {}, { includeDefaults: false })).port, null);
  assert.equal(
    (await inferProjectPort({ ...frontend, port: 5175 }, {}, { includeDefaults: false })).port,
    5175,
  );
  await fs.writeFile(path.join(directory, 'package.json'), '{}');
  const backend = { path: directory, command: 'java -jar app.jar', technology: 'Spring Boot' };
  assert.equal((await inferProjectPort(backend)).port, 8080);
  assert.equal((await inferProjectPort(backend, {}, { includeDefaults: false })).port, null);
  assert.equal(
    (await inferProjectPort({ ...backend, port: 8553 }, {}, { includeDefaults: false })).port,
    8553,
  );
  await fs.writeFile(
    path.join(directory, 'vite.config.js'),
    'export default { server: { port: 5175 } }',
  );
  assert.equal((await inferProjectPort(frontend, {}, { includeDefaults: false })).port, 5175);
});

test('失败日志中的实际冲突端口优先于配置，仅异常状态采用日志证据', async (t) => {
  const directory = await fixture(t, {});
  const project = {
    path: directory,
    port: 8080,
    command: 'java -jar app.jar',
    technology: 'Spring Boot',
  };
  const runtime = {
    status: 'error',
    error: '进程退出，退出码 1',
    logs: [{ text: 'Web server failed to start. Port 8553 was already in use.' }],
  };
  assert.deepEqual(await inferProjectPort(project, runtime), {
    port: 8553,
    source: '运行日志中报告的冲突端口',
  });
  assert.equal((await inferProjectPort(project, { ...runtime, status: 'running' })).port, 8080);
  assert.equal((await inferProjectPort(project, { ...runtime, status: 'stopped' })).port, 8080);
  assert.equal(
    (
      await inferProjectPort(project, {
        status: 'error',
        error: 'EADDRINUSE: address already in use :::8553',
      })
    ).port,
    8553,
  );
  assert.equal(
    (await inferProjectPort(project, { status: 'error', logs: ['EADDRINUSE'] })).port,
    8080,
  );
});

test('解析 IPv4 和 IPv6 监听者并按 PID 合并，不匹配远端或前缀端口', () => {
  const text =
    '  TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 9000\n  TCP [::]:3000 [::]:0 LISTENING 9000\n  TCP 127.0.0.1:30001 0.0.0.0:0 LISTENING 8000\n  TCP 127.0.0.1:65000 127.0.0.1:3000 ESTABLISHED 7000\n  UDP 0.0.0.0:3000 *:* 6000';
  assert.deepEqual(parseWindowsListeners(text, 3000), [
    { pid: 9000, addresses: ['0.0.0.0:3000', '[::]:3000'] },
  ]);
});

test('系统进程、管理器自身和开发父进程受保护', () => {
  assert.equal(isProtectedOwner({ pid: 4, name: 'System' }, 500, 400), true);
  assert.equal(isProtectedOwner({ pid: 500, name: 'DevDock.exe' }, 500, 400), true);
  assert.equal(isProtectedOwner({ pid: 400, name: 'node.exe' }, 500, 400), true);
  assert.equal(isProtectedOwner({ pid: 700, name: 'svchost.exe' }, 500, 400), true);
  assert.equal(isProtectedOwner({ pid: 9000, name: 'node.exe' }, 500, 400), false);
});

test('结束前重新查询身份，只传固定 taskkill 参数且带明确工作目录', async () => {
  const calls = [];
  const cwd = path.resolve('.tmp');
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    cwd,
    ownPid: 10,
    parentPid: 20,
    run: async (executable, args, directory) => {
      calls.push({ executable, args, directory });
      if (executable === 'netstat.exe') return ' TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 9000';
      if (executable === 'powershell.exe') return JSON.stringify([listener()]);
      return '';
    },
  });
  await inspector.terminate(listener(), 3000);
  assert.ok(calls.every((call) => call.directory === cwd));
  assert.deepEqual(calls.at(-1), {
    executable: 'taskkill.exe',
    args: ['/PID', '9000', '/T', '/F'],
    directory: cwd,
  });
  assert.equal(
    calls.some((call) => call.args.includes('/IM')),
    false,
  );
});

test('PID 被重用时拒绝结束，即使编号相同也不执行 taskkill', async () => {
  const calls = [];
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    ownPid: 10,
    parentPid: 20,
    run: async (executable) => {
      calls.push(executable);
      if (executable === 'netstat.exe') return ' TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 9000';
      return JSON.stringify([listener(9000, '2026-10-14T07:00:00.000Z')]);
    },
  });
  await assert.rejects(() => inspector.terminate(listener(), 3000), /已变化/);
  assert.equal(calls.includes('taskkill.exe'), false);
});

test('被占用端口直到释放前不会返回可启动，超时报告仍有监听进程', async () => {
  let count = 0;
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    delay: async () => {},
    run: async () => (++count < 3 ? ' TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 9000' : ''),
  });
  await inspector.waitUntilFree(3000);
  assert.equal(count, 3);
  const busy = new WindowsPortInspector({
    platform: 'win32',
    delay: async () => {},
    run: async () => ' TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 9000',
  });
  await assert.rejects(() => busy.waitUntilFree(3000), /未启动新项目/);
});

/** 全流程使用模拟占用表，测试不会结束或启动真实进程。 */
function actionsHarness({
  active = false,
  accept = true,
  protectedOwner = false,
  failWait = false,
} = {}) {
  const calls = [];
  let state = active ? { status: 'running', pid: 8000 } : { status: 'stopped', pid: null };
  let owners = [listener()];
  if (protectedOwner) owners[0].canTerminate = false;
  const runtime = {
    snapshot: () => state,
    activeIds: () => (state.status === 'running' ? ['one'] : []),
    async stop(id) {
      calls.push(`stop:${id}`);
      state = { status: 'stopped', pid: null };
    },
    async start() {
      calls.push('start');
      state = { status: 'running', pid: 10000 };
      return state;
    },
  };
  const inspector = {
    async owners() {
      calls.push('inspect');
      return structuredClone(owners);
    },
    async terminate(owner) {
      calls.push(`kill:${owner.pid}`);
      owners = owners.filter((item) => item.pid !== owner.pid);
    },
    async waitUntilFree() {
      calls.push('wait');
      if (failWait) throw new Error('端口仍占用');
      assert.equal(owners.length, 0);
    },
  };
  const actions = new PortActions({
    inspector,
    runtime,
    projectById: (id) => ({ id, name: '测试项目', port: 3000, command: 'yarn run start' }),
    confirm: async () => {
      calls.push('confirm');
      return accept;
    },
  });
  return {
    actions,
    calls,
    runtime,
    inspector,
    setOwners: (value) => {
      owners = value;
    },
  };
}

test('释放后启动严格顺序：停止自身 → 确认 → 结束 → 核实释放 → 启动', async () => {
  const { actions, calls } = actionsHarness({ active: true });
  const result = await actions.releaseAndStart('one', 3000);
  assert.equal(result.cancelled, false);
  const significant = calls.filter((call) => call !== 'inspect');
  assert.deepEqual(significant, ['stop:one', 'confirm', 'kill:9000', 'wait', 'start']);
});

test('用户取消时不结束其他进程且不启动项目', async () => {
  const { actions, calls } = actionsHarness({ accept: false });
  assert.equal((await actions.releaseAndStart('one', 3000)).cancelled, true);
  assert.equal(calls.includes('start'), false);
  assert.equal(
    calls.some((item) => item.startsWith('kill:')),
    false,
  );
});

test('受保护或身份不完整的进程不进入结束与启动流程', async () => {
  const { actions, calls } = actionsHarness({ protectedOwner: true });
  await assert.rejects(() => actions.releaseAndStart('one', 3000), /受保护/);
  assert.equal(calls.includes('confirm'), false);
  assert.equal(calls.includes('start'), false);
});

test('结束后端口再次被占用时禁止自动启动', async () => {
  const { actions, calls } = actionsHarness({ failWait: true });
  await assert.rejects(() => actions.releaseAndStart('one', 3000), /仍占用/);
  assert.equal(calls.includes('start'), false);
});

test('单独结束按钮在占用者消失时无需结束任何进程', async () => {
  const { actions, calls, setOwners } = actionsHarness();
  setOwners([]);
  assert.equal(
    (await actions.terminateOwner('one', { ...listener(), port: 3000 })).alreadyExited,
    true,
  );
  assert.equal(calls.includes('confirm'), false);
  assert.equal(
    calls.some((item) => item.startsWith('kill:')),
    false,
  );
});

test('单独结束按钮也校验创建时间，并支持取消', async () => {
  const { actions, calls } = actionsHarness({ accept: false });
  await assert.rejects(
    () => actions.terminateOwner('one', { ...listener(9000, '旧时间'), port: 3000 }),
    /已变化/,
  );
  assert.equal(
    (await actions.terminateOwner('one', { ...listener(), port: 3000 })).cancelled,
    true,
  );
  assert.equal(
    calls.some((item) => item.startsWith('kill:')),
    false,
  );
});

test('受管理进程显示项目归属，结束使用项目停止而不是独立杀子进程', async () => {
  const { actions, calls, setOwners, runtime } = actionsHarness({ active: true });
  setOwners([{ ...listener(), ancestors: [8000] }]);
  const info = await actions.diagnose('one', 3000);
  assert.equal(info.owners[0].managedProjectId, 'one');
  await actions.terminateOwner('one', { ...listener(), port: 3000 });
  assert.ok(calls.includes('stop:one'));
  assert.equal(
    calls.some((item) => item.startsWith('kill:')),
    false,
  );
  assert.equal(runtime.snapshot('one').status, 'stopped');
});

/** 模拟命令进程与管道，所有结束、超时测试均不创建真实系统进程。 */
function commandProcess() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return false;
  };
  return child;
}

test('Windows 命令输出兼容 UTF-8、GBK 与 UTF-16，中文不再显示替换字符', () => {
  assert.equal(decodeWindowsOutput(Buffer.from('错误：进程已退出')), '错误：进程已退出');
  assert.equal(decodeWindowsOutput(Buffer.from([0xb4, 0xed, 0xce, 0xf3])), '错误');
  assert.equal(
    decodeWindowsOutput(
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('进程已退出', 'utf16le')]),
    ),
    '进程已退出',
  );
});

test('系统工具分块中文先合并字节再解码，并传递显式目录与隐藏窗口参数', async () => {
  const child = commandProcess();
  const cwd = path.resolve('.tmp');
  let options;
  const result = runWindowsCommand('netstat.exe', ['-ano'], cwd, {
    spawnProcess: (executable, args, configuration) => {
      assert.equal(executable, 'netstat.exe');
      assert.deepEqual(args, ['-ano']);
      options = configuration;
      return child;
    },
  });
  for (const byte of Buffer.from('监听端口')) child.stdout.write(Buffer.from([byte]));
  child.emit('close', 0);
  assert.equal(await result, '监听端口');
  assert.equal(options.cwd, cwd);
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('系统命令失败保留可读的 GBK 中文错误及退出码', async () => {
  const child = commandProcess();
  const result = runWindowsCommand('taskkill.exe', ['/PID', '9000'], path.resolve('.tmp'), {
    spawnProcess: () => child,
  });
  for (const byte of [0xb4, 0xed, 0xce, 0xf3]) child.stderr.write(Buffer.from([byte]));
  child.emit('close', 1);
  await assert.rejects(result, (error) => {
    assert.match(error.message, /错误/);
    assert.equal(error.message.includes('\ufffd'), false);
    assert.equal(error.code, 'COMMAND_FAILED');
    assert.equal(error.exitCode, 1);
    return true;
  });
});

test(
  '系统命令超时即返回错误，即使子进程 kill 后始终没有 close 事件',
  { timeout: 1000 },
  async () => {
    const child = commandProcess();
    await assert.rejects(
      runWindowsCommand('taskkill.exe', [], path.resolve('.tmp'), {
        spawnProcess: () => child,
        timeoutMs: 5,
      }),
      (error) => error.code === 'COMMAND_TIMEOUT',
    );
    assert.equal(child.killed, true);
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
    child.emit('error', new Error('超时后到达的系统错误'));
    child.emit('close', 1);
  },
);

test('命令无法创建时立即返回错误，不等待超时期满', async () => {
  const child = commandProcess();
  const result = runWindowsCommand('taskkill.exe', [], path.resolve('.tmp'), {
    spawnProcess: () => child,
  });
  const error = Object.assign(new Error('找不到系统命令'), { code: 'ENOENT' });
  child.emit('error', error);
  await assert.rejects(result, (actual) => actual === error);
});

test('taskkill 报进程不存在时重新核对占用，已退出即允许后续释放检查', async () => {
  let killed = false;
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    run: async () => {
      killed = true;
      throw new Error('找不到指定进程');
    },
  });
  inspector.owners = async () => (killed ? [] : [listener()]);
  assert.deepEqual(await inspector.terminate(listener(), 3000), { alreadyExited: true });
  assert.equal(killed, true);
});

test('taskkill 失败且同一身份仍监听时保留真实失败，不误报端口已释放', async () => {
  const error = new Error('拒绝访问');
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    run: async () => {
      throw error;
    },
  });
  inspector.owners = async () => [listener()];
  await assert.rejects(
    () => inspector.terminate(listener(), 3000),
    (actual) => actual === error,
  );
});

test('命令结束失败后 PID 已被重用，不再次结束新进程', async () => {
  let calls = 0;
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    run: async () => {
      calls++;
      throw new Error('进程已退出');
    },
  });
  inspector.owners = async () => [listener(9000, calls ? '新的创建时间' : listener().createdAt)];
  assert.deepEqual(await inspector.terminate(listener(), 3000), { alreadyExited: true });
  assert.equal(calls, 1);
});

test('端口检查期间取消操作，查询回来也不再结束进程', async () => {
  const controller = new AbortController();
  let killed = false;
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    run: async () => {
      killed = true;
    },
  });
  inspector.owners = async () => {
    controller.abort();
    return [listener()];
  };
  await assert.rejects(() => inspector.terminate(listener(), 3000, controller.signal), {
    name: 'AbortError',
  });
  assert.equal(killed, false);
});

test('结束失败后无法验证进程身份时不能把仍有监听的进程当作已退出', async () => {
  const error = new Error('拒绝访问');
  let attempted = false;
  const inspector = new WindowsPortInspector({
    platform: 'win32',
    run: async () => {
      attempted = true;
      throw error;
    },
  });
  inspector.owners = async () => [listener(9000, attempted ? '' : listener().createdAt)];
  await assert.rejects(
    () => inspector.terminate(listener(), 3000),
    (actual) => actual === error,
  );
});
