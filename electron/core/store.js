import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validatePort } from './ports.js';

export const DEFAULT_STATE = {
  version: 1,
  projects: [],
  categories: [
    { id: 'web', name: '网页应用', color: '#f47742' },
    { id: 'service', name: '后端服务', color: '#6b8cf7' },
    { id: 'tool', name: '工具与实验', color: '#a17be8' },
  ],
  settings: { view: 'grid', sort: 'updated' },
};
const clone = (value) => structuredClone(value);
export const pathKey = (value) =>
  process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);

/** 校验并限制配置内容，避免损坏的导入文件污染项目库。 */
function text(value, label, max, required = false) {
  if (typeof value !== 'string') {
    if (!required && value == null) return '';
    throw new Error(`${label}必须是文本`);
  }
  const result = value.trim();
  if ((required && !result) || result.length > max || result.includes('\0'))
    throw new Error(`${label}无效或过长`);
  return result;
}

function categoryData(input, id) {
  const color = input.color || '#f47742';
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('分类颜色格式不正确');
  return { id, name: text(input.name, '分类名称', 30, true), color };
}

/** 规范额外启动服务；固定标识让编辑后的日志和运行状态仍能关联同一服务。 */
function serviceData(input, allowDraft = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('启动服务配置无效');
  const id = input.id == null ? randomUUID() : text(input.id, '服务标识', 100, true);
  if (!/^[A-Za-z0-9_-]+$/.test(id) || id === 'main') throw new Error('服务标识无效');
  const directory = text(input.path, '服务目录', 2048, !allowDraft);
  if (directory && !path.isAbsolute(directory)) throw new Error('请填写完整的服务目录路径');
  return {
    id,
    name: text(input.name, '服务名称', 40, true),
    path: directory ? path.normalize(directory) : '',
    command: text(input.command, '服务启动命令', 4000),
    port: input.port == null || input.port === '' ? null : validatePort(input.port),
    technology: text(input.technology || '自定义', '服务技术栈', 40),
  };
}

/** 只保留可支持的字段；导入配置不会执行任何命令。 */
function projectData(input, existing, categories) {
  const directory = text(input.path, '项目目录', 2048, true);
  if (!path.isAbsolute(directory)) throw new Error('请填写完整的项目目录路径');
  const categoryId = typeof input.categoryId === 'string' ? input.categoryId : '';
  if (categoryId && !categories.some((item) => item.id === categoryId))
    throw new Error('项目分类不存在');
  if (input.launchMode != null && !['single', 'fullstack'].includes(input.launchMode))
    throw new Error('项目启动方式无效');
  const launchMode = input.launchMode || (input.services?.length ? 'fullstack' : 'single');
  if (input.services != null && !Array.isArray(input.services)) throw new Error('启动服务列表无效');
  if ((input.services?.length || 0) > 7) throw new Error('一个项目最多配置 8 个启动服务');
  const services = (input.services || []).map((service) =>
    serviceData(service, launchMode === 'single'),
  );
  const command = text(input.command, '启动命令', 4000);
  if (launchMode === 'fullstack' && (!command || !services[0]?.command))
    throw new Error('请分别填写后端和前端的启动命令');
  if (new Set(services.map((service) => service.id)).size !== services.length)
    throw new Error('启动服务标识不能重复');
  const now = new Date().toISOString();
  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map((tag) => text(tag, '标签', 24, true)))].slice(0, 8)
    : [];
  return {
    id: existing?.id || randomUUID(),
    name: text(input.name, '项目名称', 80, true),
    path: path.normalize(directory),
    command,
    launchMode,
    serviceName: text(
      input.serviceName || (launchMode === 'fullstack' ? '后端' : '主服务'),
      '主服务名称',
      40,
      true,
    ),
    services,
    port: input.port == null || input.port === '' ? null : validatePort(input.port),
    technology: text(input.technology || '自定义', '技术栈', 40),
    packageManager: text(input.packageManager || '', '包管理器', 20),
    description: text(input.description, '项目描述', 400),
    categoryId,
    tags,
    favorite: input.favorite === true,
    autoOpen: input.autoOpen === true,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    lastStartedAt: existing?.lastStartedAt || null,
  };
}

export class ProjectStore {
  constructor(file, state) {
    this.file = file;
    this.state = state;
    this.queue = Promise.resolve();
  }

  /** 恢复项目库，损坏的文件会报错并保留原文件。 */
  static async open(file) {
    let state = clone(DEFAULT_STATE);
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      if (raw.version !== 1 || !Array.isArray(raw.projects) || !Array.isArray(raw.categories))
        throw new Error('不支持的项目库格式');
      if (raw.projects.length > 1000 || raw.categories.length > 100)
        throw new Error('项目库超出数量限制');
      state.categories = raw.categories.map((item) =>
        categoryData(item, text(item.id, '分类标识', 100, true)),
      );
      const ids = new Set();
      const paths = new Set();
      for (const item of raw.projects) {
        const id = text(item.id, '项目标识', 100, true);
        const normalized = projectData(
          item,
          { id, createdAt: item.createdAt, lastStartedAt: item.lastStartedAt },
          state.categories,
        );
        if (ids.has(id) || paths.has(pathKey(normalized.path)))
          throw new Error('项目库含有重复项目');
        ids.add(id);
        paths.add(pathKey(normalized.path));
        state.projects.push({ ...normalized, updatedAt: item.updatedAt || normalized.updatedAt });
      }
      state.settings = {
        view: raw.settings?.view === 'list' ? 'list' : 'grid',
        sort: ['name', 'started', 'updated'].includes(raw.settings?.sort)
          ? raw.settings.sort
          : 'updated',
      };
    } catch (error) {
      if (error.code !== 'ENOENT')
        throw new Error(`无法读取项目库：${error.message}。原文件已保留：${file}`);
    }
    return new ProjectStore(file, state);
  }

  snapshot() {
    return clone(this.state);
  }

  /** 串行写入并原子替换文件；写入失败时不修改内存数据。 */
  update(mutator) {
    const operation = this.queue.then(async () => {
      const next = clone(this.state);
      const result = await mutator(next);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(next, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.rename(temporary, this.file);
      this.state = next;
      return result;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  async saveProject(input) {
    return this.update(async (next) => {
      const existing = input.id ? next.projects.find((item) => item.id === input.id) : null;
      if (input.id && !existing) throw new Error('项目不存在，请刷新后重试');
      const project = projectData(input, existing, next.categories);
      try {
        if (!(await fs.stat(project.path)).isDirectory()) throw new Error('不是文件夹');
        project.path = await fs.realpath(project.path);
      } catch (error) {
        throw new Error(`项目目录不可用：${error.message}`);
      }
      for (const service of project.launchMode === 'fullstack' ? project.services : []) {
        try {
          if (!(await fs.stat(service.path)).isDirectory()) throw new Error('不是文件夹');
          service.path = await fs.realpath(service.path);
        } catch (error) {
          throw new Error('服务「' + service.name + '」的目录不可用：' + error.message);
        }
      }
      if (
        next.projects.some(
          (item) => item.id !== project.id && pathKey(item.path) === pathKey(project.path),
        )
      )
        throw new Error('这个文件夹已经在项目库中');
      if (!existing && next.projects.length >= 1000) throw new Error('最多可保存 1000 个项目');
      next.projects = existing
        ? next.projects.map((item) => (item.id === project.id ? project : item))
        : [...next.projects, project];
      return clone(project);
    });
  }

  removeProject(id) {
    return this.update((next) => {
      next.projects = next.projects.filter((item) => item.id !== id);
    });
  }

  setFavorite(id, favorite) {
    return this.update((next) => {
      const project = next.projects.find((item) => item.id === id);
      if (!project) throw new Error('项目不存在');
      project.favorite = favorite === true;
    });
  }

  markStarted(id) {
    return this.update((next) => {
      const project = next.projects.find((item) => item.id === id);
      if (project) project.lastStartedAt = new Date().toISOString();
    });
  }

  saveCategory(input) {
    return this.update((next) => {
      const existing = input.id ? next.categories.find((item) => item.id === input.id) : null;
      if (input.id && !existing) throw new Error('分类不存在');
      const category = categoryData(input, existing?.id || randomUUID());
      if (
        next.categories.some(
          (item) =>
            item.id !== category.id && item.name.toLowerCase() === category.name.toLowerCase(),
        )
      )
        throw new Error('这个分类名称已存在');
      if (!existing && next.categories.length >= 100) throw new Error('最多可保存 100 个分类');
      next.categories = existing
        ? next.categories.map((item) => (item.id === category.id ? category : item))
        : [...next.categories, category];
      return clone(category);
    });
  }

  removeCategory(id) {
    return this.update((next) => {
      next.categories = next.categories.filter((item) => item.id !== id);
      next.projects.forEach((item) => {
        if (item.categoryId === id) item.categoryId = '';
      });
    });
  }

  saveSettings(input) {
    return this.update((next) => {
      if (['grid', 'list'].includes(input.view)) next.settings.view = input.view;
      if (['name', 'started', 'updated'].includes(input.sort)) next.settings.sort = input.sort;
    });
  }

  /** 合并配置并去重，分类按名称映射，所有导入项目保持停止状态。 */
  importLibrary(raw) {
    return this.update((next) => {
      if (raw?.version !== 1 || !Array.isArray(raw.projects) || !Array.isArray(raw.categories))
        throw new Error('请选择项目坞导出的 JSON 配置文件');
      if (raw.projects.length > 1000 || raw.categories.length > 100)
        throw new Error('导入文件超出数量限制');
      const mappings = new Map();
      for (const item of raw.categories) {
        const category = categoryData(item, randomUUID());
        const existing = next.categories.find(
          (entry) => entry.name.toLowerCase() === category.name.toLowerCase(),
        );
        if (!existing) next.categories.push(category);
        mappings.set(item.id, existing?.id || category.id);
      }
      let added = 0;
      let skipped = 0;
      for (const item of raw.projects) {
        const project = projectData(
          { ...item, categoryId: mappings.get(item.categoryId) || '', autoOpen: false },
          null,
          next.categories,
        );
        if (next.projects.some((entry) => pathKey(entry.path) === pathKey(project.path))) {
          skipped++;
          continue;
        }
        next.projects.push(project);
        added++;
      }
      if (next.projects.length > 1000 || next.categories.length > 100)
        throw new Error('合并后的项目库超出数量限制');
      return { added, skipped };
    });
  }
}
