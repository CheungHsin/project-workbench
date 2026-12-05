import { inferProjectPort, validatePort } from './ports.js';
import { isActive } from './runtime.js';

/** 端口操作协调器：按所选服务检查和释放，保持其他服务的运行状态。 */
export class PortActions {
  constructor({ inspector, runtime, projectById, confirm, stopManaged }) {
    this.inspector = inspector;
    this.runtime = runtime;
    this.projectById = projectById;
    this.confirm = confirm;
    this.stopManaged =
      stopManaged || ((id, _callerId, serviceId) => this.stopService(id, serviceId));
  }

  /** 旧版单服务运行时继续使用原接口，多服务查询只访问已保存的服务。 */
  service(id, serviceId = 'main') {
    const project = this.projectById(id);
    if (this.runtime.serviceProject) return this.runtime.serviceProject(id, serviceId);
    if (serviceId !== 'main') throw new Error('启动服务不存在，请重新打开项目');
    return project;
  }

  snapshot(id, serviceId = 'main') {
    return this.runtime.serviceSnapshot
      ? this.runtime.serviceSnapshot(id, serviceId)
      : this.runtime.snapshot(id);
  }

  stopService(id, serviceId = 'main') {
    return this.runtime.stopService
      ? this.runtime.stopService(id, serviceId)
      : this.runtime.stop(id);
  }

  async diagnose(id, requestedPort, serviceId = 'main') {
    const project = this.service(id, serviceId);
    const inferred =
      requestedPort == null || requestedPort === ''
        ? await inferProjectPort(project, {
            ...this.snapshot(id, serviceId),
            logs: this.runtime.logs?.(id, serviceId),
          })
        : { port: validatePort(requestedPort), source: '手动填写的端口' };
    if (!inferred.port) return { ...inferred, owners: [], serviceId };
    const owners = (await this.inspector.owners(inferred.port)).map((owner) => {
      let managed = this.runtime.findManagedOwner?.(owner);
      if (!this.runtime.findManagedOwner) {
        const projectId = this.runtime.activeIds().find((key) => {
          const pid = this.runtime.snapshot(key).pid;
          return pid && (owner.pid === pid || owner.ancestors?.includes(pid));
        });
        if (projectId) managed = { projectId, serviceId: 'main' };
      }
      const managedProjectId = managed?.projectId || null;
      return {
        ...owner,
        managedProjectId,
        managedProjectName: managedProjectId ? this.projectById(managedProjectId).name : '',
        managedServiceId: managed?.serviceId || null,
        managedServiceName: managedProjectId
          ? this.service(managedProjectId, managed.serviceId).name
          : '',
      };
    });
    return { ...inferred, owners, serviceId };
  }

  /** 只检查用户保存或命令中明确指定的端口，不据配置猜测或结束占用者。 */
  async checkBeforeStart(project) {
    const { port } = await inferProjectPort(project, {}, { explicitOnly: true });
    if (!port) return;
    let listeners;
    try {
      listeners = await this.inspector.listeners(port);
    } catch (error) {
      throw new Error('无法检查服务端口 ' + port + '，未执行启动：' + error.message);
    }
    if (listeners.length)
      throw new Error(
        '端口 ' +
          port +
          ' 已被占用，未执行启动。请通过“端口与进程”检查占用者，或修改项目实际使用的端口。',
      );
  }

  async terminateOwner(id, expected) {
    const port = validatePort(expected?.port);
    const serviceId = expected?.serviceId || 'main';
    const fresh = await this.diagnose(id, port, serviceId);
    const owner = fresh.owners.find((item) => item.pid === expected.pid);
    if (!owner) return { alreadyExited: true, cancelled: false };
    if (!expected.createdAt || owner.createdAt !== expected.createdAt)
      throw new Error('端口占用者已变化，请重新检查后再操作');
    if (!owner.canTerminate) throw new Error('该进程受保护或无法验证身份，不能在这里结束');
    if (!(await this.confirm([owner], port, false))) return { cancelled: true };
    return this.endOwner(id, owner, port, undefined, serviceId);
  }

  async endOwner(id, owner, port, signal, serviceId = 'main') {
    signal?.throwIfAborted();
    if (owner.managedProjectId) {
      const fresh = await this.diagnose(id, port, serviceId);
      signal?.throwIfAborted();
      const current = fresh.owners.find((item) => item.pid === owner.pid);
      if (!current) return { alreadyExited: true };
      if (
        current.createdAt !== owner.createdAt ||
        current.managedProjectId !== owner.managedProjectId ||
        current.managedServiceId !== owner.managedServiceId
      )
        throw new Error('进程身份已变化，请重新检查');
      await this.stopManaged(owner.managedProjectId, id, owner.managedServiceId || 'main');
    } else await this.inspector.terminate(owner, port, signal);
    return { cancelled: false };
  }

  /** 每个等待后检查取消；释放选中服务后补启项目，不重启其他已运行的服务。 */
  async releaseAndStart(id, requestedPort, signal, serviceId = 'main') {
    signal?.throwIfAborted();
    const rootProject = this.projectById(id);
    const project = this.service(id, serviceId);
    if (!project.command?.trim()) throw new Error('请先为所选服务配置启动命令');
    const before = await this.diagnose(id, requestedPort, serviceId);
    signal?.throwIfAborted();
    if (!before.port) throw new Error('没有识别到服务端口，请先填写端口');
    if (isActive(this.snapshot(id, serviceId).status)) await this.stopService(id, serviceId);
    signal?.throwIfAborted();
    const current = await this.diagnose(id, before.port, serviceId);
    signal?.throwIfAborted();
    if (current.owners.some((owner) => !owner.canTerminate))
      throw new Error('端口存在受保护或无法验证身份的进程，未执行结束操作');
    if (current.owners.length && !(await this.confirm(current.owners, current.port, true)))
      return { cancelled: true };
    signal?.throwIfAborted();
    for (const owner of current.owners) {
      await this.endOwner(id, owner, current.port, signal, serviceId);
      signal?.throwIfAborted();
    }
    await this.inspector.waitUntilFree(current.port);
    signal?.throwIfAborted();
    const result = await this.runtime.start(rootProject);
    return { cancelled: false, runtime: result, port: current.port, serviceId };
  }
}
