/** 项目操作互斥；停止可取消启动链，重启可替换尚未完成的启动。 */
export class ProjectOperations {
  constructor({ runtime, projectById }) {
    this.runtime = runtime;
    this.projectById = projectById;
    this.locks = new Map();
    this.writes = new Set();
    this.stoppingAllPromise = null;
  }

  activeIds() {
    const pending = [...this.locks]
      .filter(([, operation]) => operation.controller)
      .map(([id]) => id);
    return [...new Set([...this.runtime.activeIds(), ...pending])];
  }

  /** 配置修改和单次进程结束保持互斥，避免修改运行中的命令。 */
  async withLock(id, callback) {
    if (this.locks.has(id)) throw new Error('项目正在处理其他操作，请稍后重试');
    const operation = {};
    this.locks.set(id, operation);
    try {
      return await callback();
    } finally {
      if (this.locks.get(id) === operation) this.locks.delete(id);
    }
  }

  /** 保存操作除了项目互斥，还需被退出流程等待，避免中途退出留下未提交文件。 */
  async write(id, callback) {
    const operation = this.withLock(id, callback);
    this.writes.add(operation);
    try {
      return await operation;
    } finally {
      this.writes.delete(operation);
    }
  }

  isWriting() {
    return this.writes.size > 0;
  }

  async waitForWrites() {
    await Promise.all([...this.writes]);
  }

  /** 取消后立即释放等待方；后台读取返回后仍须复核 signal 才可继续。 */
  async launch(id, callback, replace = false) {
    if (this.stoppingAllPromise) throw new Error('正在停止所有项目，请稍后再启动');
    const previous = this.locks.get(id);
    if (previous && (!replace || !previous.controller))
      throw new Error('项目正在处理其他操作，请稍后重试');
    if (previous) this.cancel(id);
    const controller = new AbortController();
    const operation = { controller };
    this.locks.set(id, operation);
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([callback(controller.signal), cancelled]);
    } finally {
      controller.signal.removeEventListener('abort', abort);
      if (this.locks.get(id) === operation) this.locks.delete(id);
    }
  }

  cancel(id) {
    const operation = this.locks.get(id);
    if (!operation?.controller) return;
    const error = new Error('已取消启动操作');
    error.code = 'ABORT_ERR';
    operation.controller.abort(error);
    if (this.locks.get(id) === operation) this.locks.delete(id);
  }

  start(id, replace = false) {
    return this.launch(
      id,
      async (signal) => {
        const project = this.projectById(id);
        if (
          replace ||
          !['starting', 'running', 'partial'].includes(this.runtime.snapshot(id).status)
        )
          await this.runtime.stop(id);
        signal.throwIfAborted();
        return this.runtime.start(project);
      },
      replace,
    );
  }

  stop(id) {
    this.projectById(id);
    this.cancel(id);
    return this.runtime.stop(id);
  }

  /** 端口操作仅停止已核实的服务，同时取消旧的项目启动请求。 */
  stopService(id, serviceId) {
    this.projectById(id);
    this.cancel(id);
    return this.runtime.stopService
      ? this.runtime.stopService(id, serviceId)
      : this.runtime.stop(id);
  }

  /** 停止全部期间拒绝新启动，避免退出等待中漏掉后来创建的进程。 */
  stopAll() {
    if (this.stoppingAllPromise) return this.stoppingAllPromise;
    this.stoppingAllPromise = (async () => {
      for (const id of this.locks.keys()) this.cancel(id);
      await this.runtime.stopAll();
    })().finally(() => {
      this.stoppingAllPromise = null;
    });
    return this.stoppingAllPromise;
  }
}
