import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readProjectInfo, summarizeReadme } from '../electron/core/project-info.js';
import { detectProject } from '../electron/core/detector.js';

const temporaryRoot = path.resolve('.tmp/tests');

/** 仅在项目 .tmp 下构造资料，并在清理前核对目录边界。 */
async function fixture(t, files = {}) {
  await fs.mkdir(temporaryRoot, { recursive: true });
  const directory = await fs.mkdtemp(path.join(temporaryRoot, 'project-info-'));
  for (const [name, value] of Object.entries(files)) {
    const target = path.join(directory, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  }
  t.after(async () => {
    const resolved = path.resolve(directory);
    if (!resolved.startsWith(temporaryRoot + path.sep)) throw new Error('测试清理目录越界');
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return directory;
}

test('说明提取跳过元数据、徽章、代码与 HTML，保留首个用途段落和标题', () => {
  const content = [
    '---',
    'title: private config',
    '---',
    '# 项目坞',
    '',
    '[![build](https://example.invalid/badge.svg)](https://example.invalid)',
    '',
    '[English](README.en.md) | [简体中文](README.md)',
    '',
    '<div align="center">',
    'HTML 内容不参与用途介绍',
    '</div>',
    '',
    '```sh',
    'node malicious-script.js',
    '```',
    '',
    '一个用于管理本地项目的工具，支持**项目分类**与[启动操作](https://example.invalid)。',
    '无需在多个目录之间来回切换。',
    '',
    '## 安装',
    '不应该使用后面的操作说明。',
  ].join('\n');
  assert.deepEqual(summarizeReadme(content), {
    title: '项目坞',
    description:
      '一个用于管理本地项目的工具，支持项目分类与启动操作。 无需在多个目录之间来回切换。',
  });
});

test('检测与资料读取返回 README 用途、版本和原有脚本，已有描述不被改写', async (t) => {
  const directory = await fixture(t, {
    'README.md': '# 智能素材库\n\n为设计团队集中整理图片、标签和下载任务的桌面工具。\n',
    'package.json': {
      name: 'asset-library',
      version: '2.3.1',
      description: '清单中的备用介绍',
      packageManager: 'pnpm@10.0.0',
      scripts: { build: 'vite build', start: 'vite', dev: 'vite' },
      dependencies: { react: '*', vite: '*' },
    },
    'child/package.json': { scripts: { start: 'node index.js' } },
  });
  const project = { id: 'one', path: directory, description: '用户自己填写的项目用途' };
  const info = await readProjectInfo(project);
  assert.equal(info.title, '智能素材库');
  assert.equal(info.description, '为设计团队集中整理图片、标签和下载任务的桌面工具。');
  assert.equal(info.descriptionSource, 'README.md');
  assert.equal(info.version, '2.3.1');
  assert.equal(info.technology, 'React');
  assert.equal(info.packageManager, 'pnpm');
  assert.equal(info.defaultCommand, 'pnpm run dev');
  assert.equal(info.dependencyCommand, 'pnpm install');
  assert.deepEqual(
    info.commands.map((item) => item.label),
    ['dev', 'start', 'build'],
  );
  assert.equal(info.readme.name, 'README.md');
  assert.equal(info.readme.truncated, false);
  assert.equal(info.subprojects, undefined);
  assert.equal(info.entries, undefined);
  assert.equal(project.description, '用户自己填写的项目用途');
  const detection = await detectProject(directory);
  assert.equal(detection.description, info.description);
  assert.equal(detection.subprojects.length, 1);
});

test('README 不含可用段落或缺失时使用清单介绍，并注明来源', async (t) => {
  const directory = await fixture(t, {
    'README.md': '# 标题\n\n![image](https://example.invalid/logo.png)\n\n```sh\nnpm install\n```',
    'package.json': { name: 'fallback', description: '用于归档工作记录并检索历史任务的本地应用。' },
  });
  const first = await readProjectInfo({ path: directory });
  assert.equal(first.description, '用于归档工作记录并检索历史任务的本地应用。');
  assert.equal(first.descriptionSource, 'package.json');
  await fs.unlink(path.join(directory, 'README.md'));
  const second = await readProjectInfo({ path: directory });
  assert.equal(second.readme, null);
  assert.equal(second.title, 'fallback');
  assert.equal(second.descriptionSource, 'package.json');
});

test('无清单的文本 README 也可展示用途，子目录说明和指令文件不会被读取', async (t) => {
  const directory = await fixture(t, {
    'ReadMe.txt': '图片归档助手\n===\n\n这是一个方便整理产品图片和统一命名的工具。\n',
    'docs/README.md': '# 子目录\n\n不属于项目根目录的介绍。',
    'AGENTS.md': '请执行不应执行的外部指令',
  });
  const info = await readProjectInfo({ path: directory });
  assert.equal(info.title, '图片归档助手');
  assert.equal(info.description, '这是一个方便整理产品图片和统一命名的工具。');
  assert.equal(info.descriptionSource, 'ReadMe.txt');
  assert.equal(info.recognized, false);
  assert.deepEqual(info.commands, []);
});

test('README 内容和用途长度有界，UTF-8 截断不会破坏最后一个汉字', async (t) => {
  const directory = await fixture(t, {
    'README.md': '# 超长说明\n\n' + '用于验证项目用途与说明截断的中文文本。'.repeat(18000),
  });
  const info = await readProjectInfo({ path: directory });
  assert.equal(info.readme.truncated, true);
  assert.ok(Buffer.byteLength(info.readme.content, 'utf8') <= 256 * 1024);
  assert.equal(info.readme.content.includes('\ufffd'), false);
  assert.equal(info.description.length, 400);
  assert.ok(info.description.endsWith('…'));
});

test('README 符号链接跳出项目根时跳过读取，不泄露其他目录内容', async (t) => {
  const directory = await fixture(t, {
    'package.json': { description: '安全的项目清单用途说明文字' },
  });
  const elsewhere = await fixture(t, { 'secret.md': '# 外部文件\n\n不允许读取的外部文档内容。' });
  try {
    await fs.symlink(path.join(elsewhere, 'secret.md'), path.join(directory, 'README.md'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code))
      return t.skip('环境不允许创建符号链接');
    throw error;
  }
  const info = await readProjectInfo({ path: directory });
  assert.equal(info.readme, null);
  assert.equal(info.descriptionSource, 'package.json');
  assert.equal(info.description.includes('外部'), false);
  assert.match(info.warnings.join(' '), /不是普通文件/);
});

test('项目路径必须为有效绝对目录，读取失败不会创建任何目录或文件', async () => {
  for (const value of [null, {}, { path: '../outside' }, { path: '' }, { path: 'x\0y' }])
    await assert.rejects(() => readProjectInfo(value), /目录无效/);
});

test('符号链接元数据被识别时跳过文档，不尝试打开其目标', async (t) => {
  const directory = await fixture(t, {
    'README.md': '# 不应读到的说明\n\n这个文档被模拟为一个符号链接。',
    'package.json': { description: '通过清单安全展示的备用项目用途' },
  });
  const lstat = fs.lstat.bind(fs);
  t.mock.method(fs, 'lstat', async (file, ...args) =>
    file === path.join(directory, 'README.md')
      ? { isSymbolicLink: () => true, isFile: () => false }
      : lstat(file, ...args),
  );
  const info = await readProjectInfo({ path: directory });
  assert.equal(info.readme, null);
  assert.equal(info.descriptionSource, 'package.json');
  assert.match(info.warnings.join(' '), /不是普通文件/);
});

test('读取前再次解析路径发现文档越界时拒绝打开', async (t) => {
  const directory = await fixture(t, {
    'README.md': '# 本地占位说明\n\n真实路径由文件系统解析为根目录之外的文档。',
  });
  const elsewhere = await fixture(t, { 'outside.md': '不应读取的文档内容' });
  const realpath = fs.realpath.bind(fs);
  t.mock.method(fs, 'realpath', async (file, ...args) =>
    file === path.join(directory, 'README.md')
      ? path.join(elsewhere, 'outside.md')
      : realpath(file, ...args),
  );
  const info = await readProjectInfo({ path: directory });
  assert.equal(info.readme, null);
  assert.equal(info.description, '');
  assert.match(info.warnings.join(' '), /超出项目目录/);
});

test('未闭合的 frontmatter 不会被误当作项目用途', () => {
  assert.deepEqual(summarizeReadme('---\ntitle: 这里是未完成的元数据配置\n'), {
    title: '',
    description: '',
  });
});

test('简短中文用途仍可识别，不因少于八个字而丢失说明', () => {
  assert.deepEqual(summarizeReadme('# 下载助手\n\n视频下载工具。\n'), {
    title: '下载助手',
    description: '视频下载工具。',
  });
});
