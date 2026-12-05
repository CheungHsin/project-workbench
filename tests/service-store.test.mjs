import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ProjectStore, DEFAULT_STATE } from '../electron/core/store.js';

const temporaryRoot = path.resolve('.tmp/tests');

/** 在项目内创建独立的前后端目录，清理时校验目标边界。 */
async function fixture(t) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'service-store-'));
  const backend = path.join(directory, 'backend');
  const frontend = path.join(directory, 'frontend');
  await Promise.all([fs.mkdir(backend), fs.mkdir(frontend)]);
  t.after(async () => {
    if (!path.resolve(directory).startsWith(temporaryRoot + path.sep))
      throw new Error('测试目录越界');
    await fs.rm(directory, { recursive: true, force: true });
  });
  const file = path.join(directory, 'projects.json');
  const project = {
    name: '理科专项',
    path: backend,
    command: 'java -jar app.jar',
    port: 8553,
    launchMode: 'fullstack',
    serviceName: '后端',
    categoryId: 'service',
    services: [
      {
        id: 'frontend',
        name: '前端',
        path: frontend,
        command: 'npm run dev -- --port 5175 --strictPort',
        port: '5175',
        technology: 'Vue',
      },
    ],
  };
  return { directory, backend, frontend, file, project, store: await ProjectStore.open(file) };
}

test('旧项目缺少模式与服务字段时按单项目恢复', async (t) => {
  const { file, project } = await fixture(t);
  const { launchMode, serviceName, services, ...old } = project;
  await fs.writeFile(
    file,
    JSON.stringify({ ...DEFAULT_STATE, projects: [{ ...old, id: 'legacy' }] }),
  );
  const restored = (await ProjectStore.open(file)).snapshot().projects[0];
  assert.equal(restored.launchMode, 'single');
  assert.equal(restored.serviceName, '主服务');
  assert.deepEqual(restored.services, []);
});

test('前后端的目录、命令、独立端口与稳定标识均持久化，重启恢复不丢失', async (t) => {
  const { file, project, store } = await fixture(t);
  const saved = await store.saveProject(project);
  assert.equal(saved.launchMode, 'fullstack');
  assert.equal(saved.serviceName, '后端');
  assert.equal(saved.port, 8553);
  assert.equal(saved.services[0].port, 5175);
  assert.equal(saved.services[0].id, 'frontend');
  assert.deepEqual((await ProjectStore.open(file)).snapshot().projects[0], saved);
  const updated = await store.saveProject({
    ...saved,
    services: [{ ...saved.services[0], command: 'npm run start' }],
  });
  assert.equal(updated.services[0].id, saved.services[0].id);
  assert.equal(updated.services[0].command, 'npm run start');
});

test('单项目模式保留未填写的前端草稿，重新选择前后端模式必须补齐配置', async (t) => {
  const { project, store, file } = await fixture(t);
  const draft = {
    ...project,
    launchMode: 'single',
    command: '',
    services: [{ ...project.services[0], path: '', command: '' }],
  };
  const saved = await store.saveProject(draft);
  assert.equal(saved.services[0].path, '');
  assert.equal(saved.services[0].command, '');
  assert.deepEqual((await ProjectStore.open(file)).snapshot().projects[0].services, saved.services);
  await assert.rejects(() => store.saveProject({ ...saved, launchMode: 'fullstack' }), /服务目录/);
  await assert.rejects(
    () => store.saveProject({ ...saved, launchMode: 'fullstack', services: project.services }),
    /后端和前端的启动命令/,
  );
  assert.equal(store.snapshot().projects[0].launchMode, 'single');
});

test('切回单项目保留前端配置，隐藏的失效前端目录不阻止保存单项目', async (t) => {
  const { project, store, frontend } = await fixture(t);
  const saved = await store.saveProject(project);
  await fs.rmdir(frontend);
  const single = await store.saveProject({ ...saved, launchMode: 'single' });
  assert.equal(single.launchMode, 'single');
  assert.deepEqual(single.services, saved.services);
  await assert.rejects(
    () => store.saveProject({ ...single, launchMode: 'fullstack' }),
    /前端.*目录不可用/,
  );
});

test('无模式但包含有效额外服务的记录兼容恢复为前后端项目', async (t) => {
  const { project, store } = await fixture(t);
  const { launchMode, serviceName, ...legacyGroup } = project;
  const saved = await store.saveProject(legacyGroup);
  assert.equal(saved.launchMode, 'fullstack');
  assert.equal(saved.serviceName, '后端');
});

test('无标识的服务首次保存会生成安全标识且后续保持不变', async (t) => {
  const { project, store } = await fixture(t);
  const { id, ...frontend } = project.services[0];
  const saved = await store.saveProject({ ...project, services: [frontend] });
  assert.match(saved.services[0].id, /^[A-Za-z0-9_-]{1,100}$/);
  assert.equal((await store.saveProject(saved)).services[0].id, saved.services[0].id);
});

test('拒绝损坏的服务列表、危险标识、重复标识、非法端口及相对路径', async (t) => {
  const { project, store } = await fixture(t);
  const service = project.services[0];
  const invalid = [
    [{ ...project, launchMode: 'unknown' }, /启动方式/],
    [{ ...project, services: {} }, /服务列表/],
    [{ ...project, services: [null] }, /服务配置/],
    [
      { ...project, services: Array.from({ length: 8 }, (_, i) => ({ ...service, id: 's' + i })) },
      /最多配置 8/,
    ],
    [{ ...project, services: [{ ...service, id: 'main' }] }, /服务标识/],
    [{ ...project, services: [{ ...service, id: '../frontend' }] }, /服务标识/],
    [{ ...project, services: [service, service] }, /不能重复/],
    [{ ...project, services: [{ ...service, port: '5175 && echo invalid' }] }, /端口/],
    [{ ...project, services: [{ ...service, path: 'relative' }] }, /完整.*服务目录/],
    [{ ...project, services: [{ ...service, name: '' }] }, /服务名称/],
    [{ ...project, services: [{ ...service, command: '' }] }, /后端和前端的启动命令/],
    [{ ...project, services: [] }, /后端和前端的启动命令/],
  ];
  for (const [input, pattern] of invalid)
    await assert.rejects(() => store.saveProject(input), pattern);
  assert.equal(store.snapshot().projects.length, 0);
});

test('前端目录为文件时保存整体回滚，原配置和后端命令保持可用', async (t) => {
  const { project, store, directory, file } = await fixture(t);
  const saved = await store.saveProject(project);
  const before = await fs.readFile(file, 'utf8');
  const plainFile = path.join(directory, 'not-a-directory');
  await fs.writeFile(plainFile, 'plain');
  await assert.rejects(
    () =>
      store.saveProject({
        ...saved,
        command: 'modified',
        services: [{ ...saved.services[0], path: plainFile }],
      }),
    /前端.*不是文件夹/,
  );
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.equal(store.snapshot().projects[0].command, saved.command);
});

test('导入前后端配置只做归一化和去重，不探测目录或启动服务', async (t) => {
  const { project, store, directory, file } = await fixture(t);
  const external = {
    ...project,
    path: path.join(directory, 'missing-backend'),
    autoOpen: true,
    services: [{ ...project.services[0], path: path.join(directory, 'missing-frontend') }],
  };
  assert.deepEqual(await store.importLibrary({ ...DEFAULT_STATE, projects: [external] }), {
    added: 1,
    skipped: 0,
  });
  const imported = store.snapshot().projects[0];
  assert.equal(imported.autoOpen, false);
  assert.equal(imported.launchMode, 'fullstack');
  assert.equal(imported.services[0].port, 5175);
  assert.deepEqual((await ProjectStore.open(file)).snapshot().projects[0], imported);
  assert.deepEqual(await store.importLibrary({ ...DEFAULT_STATE, projects: [external] }), {
    added: 0,
    skipped: 1,
  });
});
