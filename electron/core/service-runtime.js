import { EventEmitter } from 'node:events';
import { isActive } from './runtime.js';
import { getProjectServices } from './services.js';

const idle = () => ({
  status: 'stopped',
  pid: null,
  startedAt: null,
  exitCode: null,
  url: '',
  error: '',
});

/** 每个入口交给独立进程记录，界面和项目操作仍只使用根项目标识。 */
export class ProjectServiceRuntime extends EventEmitter {
  constructor({ runtime, projectById }) {
    super();
    this.runtime = runtime;
    this.projectById = projectById;
    this.groups = new Map();
    this.keys = new Map();
    this.sequence = 0;
    runtime.on('event', (event) => this.forward(event));
    runtime.on('started', (key) => {
      const target = this.keys.get(key);
      const group = target && this.groups.get(target.projectId);
      if (!group || group.startedNotified) return;
      group.startedNotified = true;
      this.emit('started', target.projectId);
    });
  }

  /** 停止后的配置可重新读取；运行期间保留实际启动的服务，支持删除后的退出清理。 */
  group(id, project) {
    let group = this.groups.get(id);
    if (!group) {
      if (!project) {
        try {
          project = this.projectById(id);
        } catch {
          return null;
        }
      }
      if (!project) return null;
      group = {
        project,
        services: [],
        logs: [],
        logSize: 0,
        startedAt: null,
        startedNotified: false,
      };
      this.groups.set(id, group);
    }
    if (!group.startToken && !group.stopPromise && !this.hasActive(group)) {
      if (!project) {
        try {
          project = this.projectById(id);
        } catch {
          // 项目可能已删除，退出时仍需保留旧记录。
        }
      }
      if (project) {
        group.project = project;
        group.services = getProjectServices(project).map((config) => {
          const key = JSON.stringify([id, config.id]);
          this.keys.set(key, { projectId: id, serviceId: config.id });
          return { config, key };
        });
      }
    }
    return group;
  }

  hasActive(group) {
    return group.services.some(({ key }) => isActive(this.runtime.snapshot(key).status));
  }

  /** 聚合状态保留部分成功服务，不能将仍在运行的入口误报为已停止。 */
  snapshot(id) {
    const group = this.group(id);
    if (!group) return { ...idle(), services: [] };
    const services = group.services.map(({ config, key }) => ({
      ...config,
      ...this.runtime.snapshot(key),
    }));
    const configured = services.filter((service) => service.command.trim());
    const statuses = configured.map((service) => service.status);
    let status = 'stopped';
    if (statuses.includes('stopping')) status = 'stopping';
    else if (statuses.includes('starting')) status = 'starting';
    else if (statuses.length && statuses.every((value) => value === 'running')) status = 'running';
    else if (statuses.some(isActive)) status = 'partial';
    else if (statuses.includes('error')) status = 'error';
    const startedAt = services
      .filter((service) => isActive(service.status))
      .map((service) => service.startedAt)
      .filter(Boolean)
      .sort()[0];
    if (startedAt && !group.startedAt) group.startedAt = startedAt;
    const errors = configured.filter((service) => service.error);
    // 前后端项目等待前端地址，避免后端先输出时自动打开接口服务。
    const webServices = services.length > 1 ? services.slice(1) : services;
    const preferredUrl =
      webServices.find((service) => service.url && isActive(service.status)) ||
      ((status === 'stopped' || status === 'error') && webServices.find((service) => service.url));
    const selected =
      services.find((service) => service.id === 'main' && service.pid) ||
      services.find((service) => service.pid);
    return {
      status,
      pid: selected?.pid || null,
      startedAt: group.startedAt,
      exitCode:
        services.find((service) => service.status === 'error')?.exitCode ??
        services.find((service) => service.id === 'main')?.exitCode ??
        null,
      url: preferredUrl?.url || '',
      error: errors
        .map((service) =>
          services.length > 1 ? `${service.name}：${service.error}` : service.error,
        )
        .join('；'),
      services,
    };
  }

  snapshots() {
    return Object.fromEntries([...this.groups.keys()].map((id) => [id, this.snapshot(id)]));
  }

  logs(id, serviceId) {
    return (this.groups.get(id)?.logs || []).filter(
      (entry) => !serviceId || entry.serviceId === serviceId,
    );
  }

  activeIds() {
    return [...this.groups].filter(([, group]) => this.hasActive(group)).map(([id]) => id);
  }

  publish(id) {
    this.emit('event', { type: 'runtime', projectId: id, runtime: this.snapshot(id) });
  }

  /** 日志重编号并带来源，跨入口保持接收顺序且整体内存有界。 */
  forward(event) {
    const target = this.keys.get(event.projectId);
    const group = target && this.groups.get(target.projectId);
    if (!group) return;
    if (event.type === 'log') {
      const service = group.services.find(({ config }) => config.id === target.serviceId);
      if (!service) return;
      const entry = {
        ...event.entry,
        id: ++this.sequence,
        serviceId: target.serviceId,
        serviceName: service.config.name,
      };
      group.logs.push(entry);
      group.logSize += entry.text.length;
      while (group.logs.length > 800 || group.logSize > 600000)
        group.logSize -= group.logs.shift().text.length;
      this.emit('event', { type: 'log', projectId: target.projectId, entry });
    } else if (event.type === 'logs-cleared') {
      this.dropLogs(group, target.serviceId);
      if (!group.suppressClear) this.emit('event', { type: 'logs-cleared', ...target });
    } else if (event.type === 'runtime') {
      this.publish(target.projectId);
    }
  }

  dropLogs(group, serviceId) {
    group.logs = serviceId ? group.logs.filter((entry) => entry.serviceId !== serviceId) : [];
    group.logSize = group.logs.reduce((size, entry) => size + entry.text.length, 0);
  }

  /** 清空某入口不会抹除其他入口；项目清空只发一个整体事件。 */
  clearLogs(id, serviceId) {
    const group = this.group(id);
    if (!group) return;
    if (serviceId) {
      const service = group.services.find(({ config }) => config.id === serviceId);
      if (!service) throw new Error('启动入口不存在');
      this.runtime.clearLogs(service.key);
      return;
    }
    group.suppressClear = true;
    try {
      for (const service of group.services) this.runtime.clearLogs(service.key);
    } finally {
      group.suppressClear = false;
    }
    this.dropLogs(group);
    this.emit('event', { type: 'logs-cleared', projectId: id });
  }

  /** 同步登记所有入口后并行检查启动，失败入口可单独重试而不重启成功入口。 */
  start(project) {
    const group = this.group(project.id, project);
    if (group.stopPromise) return Promise.reject(new Error('项目正在停止，请稍后再启动'));
    if (group.startToken) return group.startToken.promise;
    const services = group.services.filter(({ config }) => config.command.trim());
    if (!services.length) return Promise.reject(new Error('请先为项目配置启动命令'));
    const pending = services.filter(({ key }) => !isActive(this.runtime.snapshot(key).status));
    if (!pending.length) return Promise.resolve(this.snapshot(project.id));
    if (!this.hasActive(group)) {
      group.startedAt = null;
      group.startedNotified = false;
    }
    const token = { cancelled: false, promise: null };
    group.startToken = token;
    const launches = pending.map(({ config, key }) => {
      this.dropLogs(group, config.id);
      this.emit('event', { type: 'service-starting', projectId: project.id, serviceId: config.id });
      return this.runtime.start({
        ...group.project,
        ...config,
        id: key,
        projectId: project.id,
        serviceId: config.id,
      });
    });
    token.promise = Promise.allSettled(launches)
      .then((results) => {
        const snapshot = this.snapshot(project.id);
        const failures = results.filter((result) => result.status === 'rejected');
        if (!token.cancelled && failures.length && !this.hasActive(group))
          throw new Error(failures.map((result) => result.reason.message).join('；'));
        return snapshot;
      })
      .finally(() => {
        if (group.startToken === token) group.startToken = null;
      });
    return token.promise;
  }

  /** 所有入口都尝试停止，单个失败不阻止其他进程树清理。 */
  stop(id) {
    const group = this.group(id);
    if (!group) return Promise.resolve(this.snapshot(id));
    if (group.stopPromise) return group.stopPromise;
    if (group.startToken) {
      group.startToken.cancelled = true;
      group.startToken = null;
    }
    const stops = group.services.map(({ key }) => this.runtime.stop(key));
    group.stopPromise = Promise.allSettled(stops)
      .then((results) => {
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length)
          throw new Error(failures.map((result) => result.reason.message).join('；'));
        return this.snapshot(id);
      })
      .finally(() => {
        group.stopPromise = null;
      });
    return group.stopPromise;
  }

  async stopAll() {
    const results = await Promise.allSettled(this.activeIds().map((id) => this.stop(id)));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length)
      throw new Error(failures.map((result) => result.reason.message).join('；'));
  }

  serviceProject(id, serviceId = 'main') {
    const group = this.group(id);
    const service = group?.services.find(({ config }) => config.id === serviceId);
    if (!service) throw new Error('启动入口不存在');
    const { services, ...project } = group.project;
    return {
      ...project,
      ...service.config,
      serviceName: service.config.name,
      id,
      projectId: id,
      serviceId,
    };
  }

  serviceSnapshot(id, serviceId = 'main') {
    const group = this.group(id);
    const service = group?.services.find(({ config }) => config.id === serviceId);
    if (!service) throw new Error('启动入口不存在');
    return { ...service.config, ...this.runtime.snapshot(service.key) };
  }

  stopService(id, serviceId = 'main') {
    const group = this.group(id);
    const service = group?.services.find(({ config }) => config.id === serviceId);
    if (!service) return Promise.reject(new Error('启动入口不存在'));
    if (group.startToken) {
      group.startToken.cancelled = true;
      group.startToken = null;
    }
    return this.runtime.stop(service.key).then(() => this.serviceSnapshot(id, serviceId));
  }

  /** 识别任一受管服务本身或后代进程，避免仅凭主服务 PID 误判前端占用。 */
  findManagedOwner(owner) {
    for (const [projectId, group] of this.groups) {
      for (const { config, key } of group.services) {
        const snapshot = this.runtime.snapshot(key);
        if (
          isActive(snapshot.status) &&
          snapshot.pid &&
          (owner.pid === snapshot.pid || owner.ancestors?.includes(snapshot.pid))
        )
          return { projectId, serviceId: config.id };
      }
    }
    return null;
  }
}

export { ProjectServiceRuntime as ServiceRuntime };
