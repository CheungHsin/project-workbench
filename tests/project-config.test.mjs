import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  createProjectConfigApi,
  listProjectConfigs,
  readProjectConfig,
  saveProjectConfig,
} from '../electron/core/project-config.js';

const temporaryRoot = path.resolve('.tmp/tests');
const sha256 = (content) => createHash('sha256').update(content).digest('hex');
const hasCode = (code) => (error) => error.code === code;

/** 夹具和临时文件只放项目 .tmp，清理前严格验证路径边界。 */
async function fixture(t, files = {}) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'project-config-'));
  for (const [name, value] of Object.entries(files)) {
    const target = path.join(directory, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(
      target,
      typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value),
    );
  }
  t.after(async () => {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(temporaryRoot + path.sep)) throw new Error('测试清理目录越界');
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return { path: directory };
}

const temporaryFiles = async (project) =>
  (await fs.readdir(project.path)).filter((name) => name.includes('.devdock-'));

/** 注入的 FileHandle 保持原生方法绑定，只替换需要模拟的保存阶段。 */
function interceptHandle(handle, method, replacement) {
  return new Proxy(handle, {
    get(target, property) {
      if (property === method) return replacement;
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('列表只返回白名单配置元信息，不读取正文、不扫描业务代码与依赖目录', async (t) => {
  const project = await fixture(t, {
    '.env': 'SECRET=private',
    '.env.example': 'SECRET=',
    '.npmrc': 'token=private',
    '.yarnrc.yml': 'nodeLinker: node-modules',
    'package.json': {},
    'tsconfig.app.json': '{}',
    'vite.config.ts': 'export default {}',
    'appsettings.Development.json': '{}',
    'docker-compose.prod.yml': 'services: {}',
    'config/dev/settings.yaml': 'enabled: true',
    'config/a/b/server.properties': 'port=9000',
    'src/main/resources/application-dev.yml': 'server: {}',
    'README.md': '不是配置文件',
    'src/main.js': '业务逻辑',
    'node_modules/.env': '不可读取',
    'config/a/b/c/deeper.json': '{}',
  });
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      open: async () => {
        throw new Error('列表不能读取正文');
      },
    },
  });
  const result = await api.listProjectConfigs(project);
  assert.deepEqual(
    result.files.map((item) => item.name).sort(),
    [
      '.env',
      '.env.example',
      '.npmrc',
      '.yarnrc.yml',
      'package.json',
      'tsconfig.app.json',
      'vite.config.ts',
      'appsettings.Development.json',
      'docker-compose.prod.yml',
      'config/dev/settings.yaml',
      'config/a/b/server.properties',
      'src/main/resources/application-dev.yml',
    ].sort(),
  );
  assert.equal(result.limit, 100);
  assert.equal(result.maxBytes, 256 * 1024);
  assert.equal(result.truncated, false);
  assert.ok(
    result.files.every((item) => !('content' in item) && !('revision' in item) && item.editable),
  );
  assert.equal(JSON.stringify(result).includes('private'), false);
});

test('列表最多返回 100 个文件，并明确提示截断', async (t) => {
  const project = await fixture(
    t,
    Object.fromEntries(Array.from({ length: 105 }, (_, index) => [`.env.case${index}`, 'VALUE=1'])),
  );
  const result = await listProjectConfigs(project);
  assert.equal(result.files.length, 100);
  assert.equal(result.truncated, true);
});

test('读取保留 UTF-8 BOM、CRLF 和尾部换行，revision 对原始字节计算', async (t) => {
  const content = '\uFEFFAPI_URL=http://localhost:3000\r\n名称=项目坞\r\n';
  const project = await fixture(t, { '.env.local': content });
  const result = await readProjectConfig(project, '.env.local');
  assert.equal(result.content, content);
  assert.equal(result.revision, sha256(Buffer.from(content)));
  assert.equal(result.size, Buffer.byteLength(content));
  assert.equal(result.exists, true);
  assert.equal(result.kind, 'env');
});

test('合规新文件明确返回 null revision，但不创建父目录或占位文件', async (t) => {
  const project = await fixture(t);
  const result = await readProjectConfig(project, '.env.local');
  assert.equal(result.exists, false);
  assert.equal(result.revision, null);
  assert.equal(result.content, '');
  assert.deepEqual(await fs.readdir(project.path), []);
  await assert.rejects(
    () => readProjectConfig(project, 'config/new/settings.json'),
    hasCode('CONFIG_PARENT_MISSING'),
  );
  assert.deepEqual(await fs.readdir(project.path), []);
});

test('拒绝绝对路径、Windows 遍历与设备别名、任意文件以及过深目录', async (t) => {
  const project = await fixture(t);
  for (const name of [
    '../.env',
    '/etc/config.json',
    'C:/other/.env',
    'config\\..\\.env',
    '.env:secret',
    'config/../.env',
    'config//a.json',
    'config/CON.json',
    '.env.',
    'src/index.js',
    'README.md',
    'config/a/b/c/file.json',
    'src/main/resources/a/b/c/file.yaml',
  ])
    await assert.rejects(() => readProjectConfig(project, name), hasCode('CONFIG_INVALID_PATH'));
});

test('拒绝无效 UTF-8、UTF-16 和二进制控制字节，不泄露正文到错误', async (t) => {
  const project = await fixture(t, {
    '.env.invalid': Buffer.from([0xff, 0xfe, 0x41, 0x00]),
    '.env.binary': Buffer.from('SECRET=private\0hidden'),
  });
  for (const name of ['.env.invalid', '.env.binary'])
    await assert.rejects(
      () => readProjectConfig(project, name),
      (error) => error.code === 'CONFIG_NOT_TEXT' && !error.message.includes('private'),
    );
  await assert.rejects(
    () =>
      saveProjectConfig(project, { name: '.env.local', revision: null, content: 'VALUE=\ud800' }),
    hasCode('CONFIG_NOT_TEXT'),
  );
});

test('超大文件仍能列出不可编辑原因，读取和保存均受 256 KiB 限制', async (t) => {
  const project = await fixture(t, { '.env.large': 'X'.repeat(256 * 1024 + 1) });
  const list = await listProjectConfigs(project);
  assert.equal(list.files[0].editable, false);
  assert.match(list.files[0].reason, /256 KiB/);
  await assert.rejects(() => readProjectConfig(project, '.env.large'), hasCode('CONFIG_TOO_LARGE'));
  await assert.rejects(
    () =>
      saveProjectConfig(project, {
        name: '.env.local',
        content: '中'.repeat(100000),
        revision: null,
      }),
    hasCode('CONFIG_TOO_LARGE'),
  );
});

test('保存必须显式携带合法 revision，旧文件和新文件的版本不能混用', async (t) => {
  const project = await fixture(t, { '.env': 'VALUE=before' });
  for (const request of [
    { name: '.env', content: 'VALUE=after' },
    { name: '.env', content: 'VALUE=after', revision: 'wrong' },
  ])
    await assert.rejects(
      () => saveProjectConfig(project, request),
      hasCode('CONFIG_INVALID_REVISION'),
    );
  await assert.rejects(
    () => saveProjectConfig(project, { name: '.env', content: 'VALUE=after', revision: null }),
    hasCode('CONFIG_CONFLICT'),
  );
  await assert.rejects(
    () =>
      saveProjectConfig(project, {
        name: '.env.local',
        content: 'VALUE=after',
        revision: sha256('old'),
      }),
    hasCode('CONFIG_CONFLICT'),
  );
});

test('已有配置通过同目录独占临时文件原子替换，并保留原始文本格式', async (t) => {
  const project = await fixture(t, { '.env': 'BEFORE=1\r\n' });
  const original = await readProjectConfig(project, '.env');
  const actions = [];
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      open: async (file, flags, mode) => {
        if (flags === 'wx') {
          actions.push('temporary');
          assert.equal(path.dirname(file), project.path);
          assert.equal(mode, 0o600);
        }
        return fs.open(file, flags, mode);
      },
      rename: async (from, to) => {
        actions.push('rename');
        assert.equal(await fs.readFile(to, 'utf8'), original.content);
        return fs.rename(from, to);
      },
    },
  });
  const content = '\uFEFFAFTER=中文\r\n';
  const result = await api.saveProjectConfig(project, {
    name: '.env',
    content,
    revision: original.revision,
  });
  assert.deepEqual(actions, ['temporary', 'rename']);
  assert.equal(result.content, content);
  assert.equal(result.revision, sha256(content));
  assert.equal(await fs.readFile(path.join(project.path, '.env'), 'utf8'), content);
  assert.deepEqual(await temporaryFiles(project), []);
});

test('新建 .env.local 原子发布且不留下临时副本', async (t) => {
  const project = await fixture(t);
  const result = await saveProjectConfig(project, {
    name: '.env.local',
    content: 'PORT=3000\n',
    revision: null,
  });
  assert.equal(result.exists, true);
  assert.equal(result.revision, sha256('PORT=3000\n'));
  assert.equal(await fs.readFile(path.join(project.path, '.env.local'), 'utf8'), 'PORT=3000\n');
  assert.deepEqual(await temporaryFiles(project), []);
});

test('外部修改后旧 revision 保存被拒绝，外部文件保持原样', async (t) => {
  const project = await fixture(t, { '.env': 'VALUE=old' });
  const original = await readProjectConfig(project, '.env');
  await fs.writeFile(path.join(project.path, '.env'), 'VALUE=external');
  await assert.rejects(
    () =>
      saveProjectConfig(project, {
        name: '.env',
        content: 'VALUE=mine',
        revision: original.revision,
      }),
    hasCode('CONFIG_CONFLICT'),
  );
  assert.equal(await fs.readFile(path.join(project.path, '.env'), 'utf8'), 'VALUE=external');
  assert.deepEqual(await temporaryFiles(project), []);
});

test('临时文件写入期间外部修改，保存前复核冲突并清理自建临时文件', async (t) => {
  const project = await fixture(t, { '.env': 'VALUE=old' });
  const original = await readProjectConfig(project, '.env');
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      open: async (file, flags, mode) => {
        const handle = await fs.open(file, flags, mode);
        return flags !== 'wx'
          ? handle
          : interceptHandle(handle, 'sync', async () => {
              await handle.sync();
              await fs.writeFile(path.join(project.path, '.env'), 'VALUE=external-during-save');
            });
      },
    },
  });
  await assert.rejects(
    () =>
      api.saveProjectConfig(project, {
        name: '.env',
        content: 'VALUE=mine',
        revision: original.revision,
      }),
    hasCode('CONFIG_CONFLICT'),
  );
  assert.equal(
    await fs.readFile(path.join(project.path, '.env'), 'utf8'),
    'VALUE=external-during-save',
  );
  assert.deepEqual(await temporaryFiles(project), []);
});

test('新文件在发布前被其他程序创建，禁止覆盖并清理临时文件', async (t) => {
  const project = await fixture(t);
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      link: async (from, to) => {
        await fs.writeFile(to, 'OTHER=created-first', { flag: 'wx' });
        return fs.link(from, to);
      },
    },
  });
  await assert.rejects(
    () =>
      api.saveProjectConfig(project, { name: '.env.local', content: 'MY=value', revision: null }),
    hasCode('CONFIG_CONFLICT'),
  );
  assert.equal(
    await fs.readFile(path.join(project.path, '.env.local'), 'utf8'),
    'OTHER=created-first',
  );
  assert.deepEqual(await temporaryFiles(project), []);
});

test('未修改内容直接返回，不创建临时文件或重写配置', async (t) => {
  const project = await fixture(t, { '.env': 'VALUE=same\n' });
  const original = await readProjectConfig(project, '.env');
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      rename: async () => {
        throw new Error('不应写入');
      },
      link: async () => {
        throw new Error('不应写入');
      },
    },
  });
  assert.deepEqual(
    await api.saveProjectConfig(project, {
      name: '.env',
      content: original.content,
      revision: original.revision,
    }),
    original,
  );
  assert.deepEqual(await temporaryFiles(project), []);
});

test('严格 JSON 配置保存前验证，错误消息不包含敏感内容；JSONC 保留注释及末尾逗号', async (t) => {
  const project = await fixture(t, { 'package.json': '{}', 'tsconfig.json': '{}' });
  const manifest = await readProjectConfig(project, 'package.json');
  await assert.rejects(
    () =>
      saveProjectConfig(project, {
        name: 'package.json',
        content: '{"SECRET":"private-value",',
        revision: manifest.revision,
      }),
    (error) => error.code === 'CONFIG_INVALID_JSON' && !error.message.includes('private-value'),
  );
  assert.equal(await fs.readFile(path.join(project.path, 'package.json'), 'utf8'), '{}');
  const config = await readProjectConfig(project, 'tsconfig.json');
  assert.equal(config.jsonMode, 'jsonc');
  const content =
    '{\r\n // 支持注释\r\n "compilerOptions": {"baseUrl":"https://example.invalid/a//b",},\r\n}\r\n';
  const saved = await saveProjectConfig(project, {
    name: 'tsconfig.json',
    content,
    revision: config.revision,
  });
  assert.equal(saved.content, content);
  assert.equal(await fs.readFile(path.join(project.path, 'tsconfig.json'), 'utf8'), content);
  await assert.rejects(
    () =>
      saveProjectConfig(project, {
        name: 'tsconfig.json',
        content: '{broken',
        revision: saved.revision,
      }),
    hasCode('CONFIG_INVALID_JSON'),
  );
});

test('只读文件可以查看，但禁止用原子替换绕过只读属性', async (t) => {
  const project = await fixture(t, { '.env': 'VALUE=readonly' });
  const filename = path.join(project.path, '.env');
  await fs.chmod(filename, 0o444);
  try {
    const original = await readProjectConfig(project, '.env');
    assert.equal(original.editable, false);
    await assert.rejects(
      () =>
        saveProjectConfig(project, {
          name: '.env',
          content: 'VALUE=changed',
          revision: original.revision,
        }),
      hasCode('CONFIG_READ_ONLY'),
    );
    assert.equal(await fs.readFile(filename, 'utf8'), 'VALUE=readonly');
    assert.deepEqual(await temporaryFiles(project), []);
  } finally {
    await fs.chmod(filename, 0o666);
  }
});

test('rename 失败时保留原文件，只清理自建临时文件并返回脱敏错误', async (t) => {
  const project = await fixture(t, { '.env': 'VALUE=original' });
  const original = await readProjectConfig(project, '.env');
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      rename: async () => {
        throw Object.assign(new Error('敏感系统返回内容'), { code: 'EIO' });
      },
    },
  });
  await assert.rejects(
    () =>
      api.saveProjectConfig(project, {
        name: '.env',
        content: 'VALUE=changed',
        revision: original.revision,
      }),
    (error) => error.code === 'CONFIG_IO_ERROR' && !error.message.includes('敏感'),
  );
  assert.equal(await fs.readFile(path.join(project.path, '.env'), 'utf8'), 'VALUE=original');
  assert.deepEqual(await temporaryFiles(project), []);
});

test('打开文件后身份变化时不读取正文，符号链接文件拒绝读取与保存', async (t) => {
  const project = await fixture(t, { '.env': 'SECRET=private' });
  let readCalls = 0;
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      open: async (file, flags, mode) => {
        const handle = await fs.open(file, flags, mode);
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'stat')
              return async () => ({ ...(await handle.stat()), ino: -1, isFile: () => true });
            if (property === 'read')
              return async (...args) => {
                readCalls++;
                return handle.read(...args);
              };
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    },
  });
  await assert.rejects(() => api.readProjectConfig(project, '.env'), hasCode('CONFIG_CONFLICT'));
  assert.equal(readCalls, 0);
  const linkApi = createProjectConfigApi({
    fileSystem: {
      ...fs,
      lstat: async (file) =>
        file === path.join(project.path, '.env') ? { isSymbolicLink: () => true } : fs.lstat(file),
    },
  });
  await assert.rejects(
    () => linkApi.readProjectConfig(project, '.env'),
    hasCode('CONFIG_INVALID_PATH'),
  );
  await assert.rejects(
    () => linkApi.saveProjectConfig(project, { name: '.env', content: 'X=1', revision: null }),
    hasCode('CONFIG_INVALID_PATH'),
  );
  const result = await linkApi.listProjectConfigs(project);
  assert.equal(result.files[0].editable, false);
});

test('父目录符号链接不被扫描或读取，真实路径越界也被拒绝', async (t) => {
  const project = await fixture(t, { 'config/server.json': '{}' });
  let openedOutside = false;
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      lstat: async (file) =>
        file === path.join(project.path, 'config')
          ? { isSymbolicLink: () => true, isDirectory: () => true }
          : fs.lstat(file),
      opendir: async (file) => {
        if (file === path.join(project.path, 'config')) openedOutside = true;
        return fs.opendir(file);
      },
    },
  });
  await assert.rejects(
    () => api.readProjectConfig(project, 'config/server.json'),
    hasCode('CONFIG_INVALID_PATH'),
  );
  const result = await api.listProjectConfigs(project);
  assert.equal(openedOutside, false);
  assert.equal(result.files.length, 0);
  assert.ok(result.warnings.length);
  const outside = await fixture(t, { 'file.json': '{}' });
  const boundaryApi = createProjectConfigApi({
    fileSystem: {
      ...fs,
      realpath: async (file) =>
        file === path.join(project.path, 'config/server.json')
          ? path.join(outside.path, 'file.json')
          : fs.realpath(file),
    },
  });
  await assert.rejects(
    () => boundaryApi.readProjectConfig(project, 'config/server.json'),
    hasCode('CONFIG_INVALID_PATH'),
  );
});

test('保存发现临时文件目录越界时尚未写入敏感内容，并清理自建空文件', async (t) => {
  const project = await fixture(t);
  const outside = await fixture(t);
  let writes = 0;
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      realpath: async (file) =>
        path.basename(file).includes('.devdock-')
          ? path.join(outside.path, 'outside.tmp')
          : fs.realpath(file),
      open: async (file, flags, mode) => {
        const handle = await fs.open(file, flags, mode);
        return flags !== 'wx'
          ? handle
          : interceptHandle(handle, 'writeFile', async (...args) => {
              writes++;
              return handle.writeFile(...args);
            });
      },
    },
  });
  await assert.rejects(
    () =>
      api.saveProjectConfig(project, {
        name: '.env.local',
        content: 'SECRET=private',
        revision: null,
      }),
    hasCode('CONFIG_INVALID_PATH'),
  );
  assert.equal(writes, 0);
  assert.deepEqual(await fs.readdir(project.path), []);
  assert.deepEqual(await fs.readdir(outside.path), []);
});

test('新文件已提交但临时路径清理失败时返回成功和明确警告，重读版本正确', async (t) => {
  const project = await fixture(t);
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      unlink: async () => {
        throw Object.assign(new Error('内部路径不应出现在警告'), { code: 'EACCES' });
      },
    },
  });
  const result = await api.saveProjectConfig(project, {
    name: '.env.local',
    content: 'SECRET=private\n',
    revision: null,
  });
  assert.equal(result.exists, true);
  assert.equal(result.revision, sha256('SECRET=private\n'));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /配置已保存/);
  assert.equal(result.warnings[0].includes('private'), false);
  assert.equal(result.warnings[0].includes('内部路径'), false);
  const reread = await readProjectConfig(project, '.env.local');
  assert.equal(reread.revision, result.revision);
  assert.equal(reread.content, 'SECRET=private\n');
  const listed = await listProjectConfigs(project);
  assert.deepEqual(
    listed.files.map((item) => item.name),
    ['.env.local'],
  );
});

test('保存冲突后清理失败不会掩盖原 CONFIG_CONFLICT 及外部修改', async (t) => {
  const project = await fixture(t, { '.env': 'VALUE=old' });
  const original = await readProjectConfig(project, '.env');
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      open: async (file, flags, mode) => {
        const handle = await fs.open(file, flags, mode);
        return flags !== 'wx'
          ? handle
          : interceptHandle(handle, 'sync', async () => {
              await handle.sync();
              await fs.writeFile(path.join(project.path, '.env'), 'VALUE=external');
            });
      },
      unlink: async () => {
        throw Object.assign(new Error('清理系统细节'), { code: 'EPERM' });
      },
    },
  });
  await assert.rejects(
    () =>
      api.saveProjectConfig(project, {
        name: '.env',
        content: 'VALUE=mine',
        revision: original.revision,
      }),
    (error) => error.code === 'CONFIG_CONFLICT' && !error.message.includes('清理系统细节'),
  );
  assert.equal(await fs.readFile(path.join(project.path, '.env'), 'utf8'), 'VALUE=external');
});

test('只排除本工具 UUID 临时命名，避免将遗留中间文件当作环境配置', async (t) => {
  const name = '.env.local.devdock-12345678-1234-4234-9234-123456789abc.tmp';
  const project = await fixture(t, {
    [name]: 'SECRET=temporary',
    '.env.local.devdock-note.tmp': 'USER=configuration',
  });
  const listed = await listProjectConfigs(project);
  assert.deepEqual(
    listed.files.map((item) => item.name),
    ['.env.local.devdock-note.tmp'],
  );
  await assert.rejects(() => readProjectConfig(project, name), hasCode('CONFIG_INVALID_PATH'));
});

test('文件关闭失败被脱敏，已有读取身份错误不会被 close 错误覆盖', async (t) => {
  const project = await fixture(t, { '.env': 'SECRET=private' });
  const api = createProjectConfigApi({
    fileSystem: {
      ...fs,
      open: async (file, flags, mode) => {
        const handle = await fs.open(file, flags, mode);
        return interceptHandle(handle, 'close', async () => {
          await handle.close();
          throw new Error('不应输出的内部文件正文');
        });
      },
    },
  });
  await assert.rejects(
    () => api.readProjectConfig(project, '.env'),
    (error) => error.code === 'CONFIG_IO_ERROR' && !error.message.includes('正文'),
  );
  const conflictApi = createProjectConfigApi({
    fileSystem: {
      ...fs,
      open: async (file, flags, mode) => {
        const handle = await fs.open(file, flags, mode);
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'stat')
              return async () => ({ ...(await handle.stat()), ino: -1, isFile: () => true });
            if (property === 'close')
              return async () => {
                await handle.close();
                throw new Error('关闭错误');
              };
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    },
  });
  await assert.rejects(
    () => conflictApi.readProjectConfig(project, '.env'),
    hasCode('CONFIG_CONFLICT'),
  );
});
