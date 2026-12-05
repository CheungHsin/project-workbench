import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { detectProject } from '../electron/core/detector.js';
import { ProjectStore, DEFAULT_STATE } from '../electron/core/store.js';

const temporaryRoot = path.resolve('.tmp/tests');

/** 所有测试文件均位于项目 .tmp 内，并在清理前验证绝对路径边界。 */
async function fixture(t, files = {}) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'fixture-'));
  for (const [name, value] of Object.entries(files)) {
    const target = path.join(directory, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  }
  t.after(async () => {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(temporaryRoot + path.sep)) throw new Error('测试目录越界');
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return directory;
}
const configuration = (directory, extra = {}) => ({
  name: '测试项目',
  path: directory,
  command: 'npm run dev',
  categoryId: 'web',
  technology: 'React',
  tags: ['测试'],
  ...extra,
});

test('根据 packageManager 优先选择 pnpm，并识别 React 与 Vite', async (t) => {
  const directory = await fixture(t, {
    'package.json': {
      name: 'web-app',
      packageManager: 'pnpm@10.0.0',
      scripts: { build: 'vite build', start: 'vite', dev: 'vite' },
      dependencies: { react: '*', vite: '*' },
    },
    'yarn.lock': '',
  });
  const result = await detectProject(directory);
  assert.equal(result.technology, 'React');
  assert.equal(result.packageManager, 'pnpm');
  assert.equal(result.defaultCommand, 'pnpm run dev');
  assert.equal(result.commands[0].label, 'dev');
  assert.deepEqual(result.tags, ['pnpm', 'Vite', 'JavaScript']);
  assert.equal(result.hasDependencies, false);
});

test('只有 build 脚本时不把构建误认为启动，损坏清单保留自定义入口', async (t) => {
  const directory = await fixture(t, { 'package.json': { scripts: { build: 'vite build' } } });
  assert.equal((await detectProject(directory)).defaultCommand, '');
  await fs.writeFile(path.join(directory, 'package.json'), '{invalid');
  const broken = await detectProject(directory);
  assert.equal(broken.defaultCommand, '');
  assert.match(broken.warnings.join(' '), /无法解析/);
});

test('识别混合目录中的前后端子项目，并忽略依赖目录', async (t) => {
  const directory = await fixture(t, {
    'frontend/package.json': { scripts: { dev: 'vite' }, dependencies: { react: '*' } },
    'backend/pom.xml': '<project>org.springframework.boot</project>',
    'backend/mvnw.cmd': '',
    'node_modules/ignored/package.json': { scripts: { dev: 'malicious' } },
  });
  const result = await detectProject(directory);
  assert.equal(result.subprojects.length, 2);
  assert.equal(
    result.subprojects.find((item) => item.technology === 'Spring Boot').defaultCommand,
    '.\\mvnw.cmd spring-boot:run',
  );
});

test('Python 识别 uv 和 FastAPI，普通 Java 项目要求填写命令', async (t) => {
  const python = await fixture(t, {
    'main.py': 'from fastapi import FastAPI\napp = FastAPI()',
    'pyproject.toml': '[project]',
    'uv.lock': '',
  });
  const java = await fixture(t, { 'pom.xml': '<project><name>plain-java</name></project>' });
  const result = await detectProject(python);
  assert.equal(result.technology, 'FastAPI');
  assert.equal(result.defaultCommand, 'uv run python -m uvicorn main:app --reload');
  assert.equal((await detectProject(java)).defaultCommand, '');
});

test('Node 锁文件识别 yarn、bun，不猜测未知语言命令', async (t) => {
  for (const [file, manager] of [
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['pnpm-lock.yaml', 'pnpm'],
  ]) {
    const directory = await fixture(t, {
      'package.json': { scripts: { start: 'node main.js' } },
      [file]: '',
    });
    assert.equal((await detectProject(directory)).defaultCommand, `${manager} run start`);
  }
  assert.equal((await detectProject(await fixture(t))).defaultCommand, '');
});

test('项目库并发保存不丢失数据，重启后恢复收藏和视图', async (t) => {
  const directory = await fixture(t, { 'a/placeholder': '', 'b/placeholder': '' });
  const file = path.join(directory, 'data/projects.json');
  const store = await ProjectStore.open(file);
  const [a, b] = await Promise.all([
    store.saveProject(configuration(path.join(directory, 'a'))),
    store.saveProject(configuration(path.join(directory, 'b'), { name: '第二个项目' })),
  ]);
  assert.equal(store.snapshot().projects.length, 2);
  await Promise.all([
    store.setFavorite(a.id, true),
    store.saveSettings({ view: 'list' }),
    store.markStarted(b.id),
  ]);
  const restored = await ProjectStore.open(file);
  assert.equal(restored.snapshot().settings.view, 'list');
  assert.equal(restored.snapshot().projects.find((item) => item.id === a.id).favorite, true);
  assert.ok(restored.snapshot().projects.find((item) => item.id === b.id).lastStartedAt);
});

test('重复项目路径不能导入，删除分类和项目不删除源码', async (t) => {
  const directory = await fixture(t, { 'source/main.js': 'keep-me' });
  const store = await ProjectStore.open(path.join(directory, 'projects.json'));
  const project = await store.saveProject(configuration(path.join(directory, 'source')));
  await assert.rejects(
    () => store.saveProject(configuration(path.join(directory, 'source'))),
    /已经在项目库/,
  );
  await store.removeCategory('web');
  assert.equal(store.snapshot().projects[0].categoryId, '');
  await store.removeProject(project.id);
  assert.equal(store.snapshot().projects.length, 0);
  assert.equal(await fs.readFile(path.join(directory, 'source/main.js'), 'utf8'), 'keep-me');
});

test('配置导入按路径去重，分类映射且不保留自动打开网页', async (t) => {
  const directory = await fixture(t, { 'source/main.js': '' });
  const store = await ProjectStore.open(path.join(directory, 'projects.json'));
  const raw = {
    ...structuredClone(DEFAULT_STATE),
    projects: [configuration(path.join(directory, 'source'), { autoOpen: true })],
  };
  assert.deepEqual(await store.importLibrary(raw), { added: 1, skipped: 0 });
  assert.equal(store.snapshot().projects[0].autoOpen, false);
  assert.deepEqual(await store.importLibrary(raw), { added: 0, skipped: 1 });
  assert.equal(store.snapshot().categories.length, 3);
  assert.equal(store.snapshot().projects[0].categoryId, 'web');
});

test('无效导入整体回滚，队列后续仍然可用', async (t) => {
  const directory = await fixture(t);
  const store = await ProjectStore.open(path.join(directory, 'projects.json'));
  await assert.rejects(
    () =>
      store.importLibrary({
        version: 1,
        categories: [{ id: 'x', name: '临时分类', color: '#ff0000' }],
        projects: [{ path: 'relative', name: '无效' }],
      }),
    /完整/,
  );
  assert.equal(store.snapshot().categories.length, 3);
  await store.saveCategory({ name: '有效分类', color: '#ff0000' });
  assert.equal(store.snapshot().categories.length, 4);
});

test('损坏的项目库报告错误且不会覆盖原始配置', async (t) => {
  const directory = await fixture(t, { 'projects.json': '{broken-json' });
  const file = path.join(directory, 'projects.json');
  await assert.rejects(() => ProjectStore.open(file), /原文件已保留/);
  assert.equal(await fs.readFile(file, 'utf8'), '{broken-json');
});

test('服务端口持久化并兼容旧项目，非法端口不能保存', async (t) => {
  const directory = await fixture(t);
  const file = path.join(directory, 'projects.json');
  const store = await ProjectStore.open(file);
  const project = await store.saveProject(configuration(directory, { port: '4200' }));
  assert.equal((await ProjectStore.open(file)).snapshot().projects[0].port, 4200);
  await assert.rejects(() => store.saveProject({ ...project, port: '3000 & taskkill' }), /端口/);
  assert.equal(store.snapshot().projects[0].port, 4200);
  await store.saveProject({ ...project, port: '' });
  assert.equal(store.snapshot().projects[0].port, null);
});
