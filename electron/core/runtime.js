import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { runWindowsCommand } from './ports.js';
import { findPortConflict } from './port-conflict.js';

const ACTIVE = new Set(['starting', 'running', 'stopping', 'partial']);
export const isActive = (status) => ACTIVE.has(status);
export const cleanOutput = (value) =>
  value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');

/** 仅从输出提取本机 HTTP 地址，绑定所有网卡时改为 localhost。 */
export function findLocalUrl(value) {
  const matches =
    cleanOutput(value).match(
      /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\])(?::\d+)?(?:\/[^\s<>"'\x1b]*)?(?=$|[\s<>"'),;])/gi,
    ) || [];
  for (const match of matches) {
    try {
      const url = new URL(match.replace(/[),;。]+$/, ''));
      if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost';
      if (url.username || url.password || (url.port && Number(url.port) > 65535)) continue;
      return url.toString();
    } catch {
      /* 跳过不完整的分块输出。 */
    }
  }
  return '';
}

/** 终止本应用创建的整个进程树，不根据端口或进程名杀进程。 */
async function killProcessTree(pid, { cwd, timeoutMs } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('无效的进程标识');
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    return;
  }
  await runWindowsCommand('taskkill.exe', ['/PID', String(pid), '/T', '/F'], cwd, {
    timeoutMs,
  });
}

/** 超时独立结束等待，即使底层工具没有发出 close 也能恢复操作。 */
async function within(promise, timeout, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 提取本次运行的端口冲突诊断，优先展示可处理的原因。 */
function portFailure(record) {
  const conflict = findPortConflict(record.logs.map((entry) => entry.text).join('\n'));
  if (!conflict) return '';
  const subject = conflict.port ? `端口 ${conflict.port}` : '服务端口';
  return `${subject} 已被占用，项目未能启动。请通过“端口与进程”检查占用者，或修改项目实际使用的端口。`;
}

export class ProjectRuntime extends EventEmitter {
  constructor({
    spawnProcess = spawn,
    killTree = killProcessTree,
    directoryStat = fs.stat,
    checkPort = async () => {},
    stopTimeout = 8000,
    startTimeout = 15000,
  } = {}) {
    super();
    this.spawnProcess = spawnProcess;
    this.killTree = killTree;
    this.directoryStat = directoryStat;
    this.checkPort = checkPort;
    this.stopTimeout = stopTimeout;
    this.startTimeout = startTimeout;
    this.records = new Map();
    this.sequence = 0;
  }

  snapshot(id) {
    const record = this.records.get(id);
    return record
      ? {
          status: record.status,
          pid: record.child?.pid || null,
          startedAt: record.startedAt,
          exitCode: record.exitCode,
          url: record.url,
          error: record.error,
        }
      : { status: 'stopped', pid: null, startedAt: null, exitCode: null, url: '', error: '' };
  }

  snapshots() {
    return Object.fromEntries([...this.records.keys()].map((id) => [id, this.snapshot(id)]));
  }
  logs(id) {
    return [...(this.records.get(id)?.logs || [])];
  }
  activeIds() {
    return [...this.records].filter(([, record]) => isActive(record.status)).map(([id]) => id);
  }
  publish(id) {
    this.emit('event', { type: 'runtime', projectId: id, runtime: this.snapshot(id) });
  }

  /** 日志保留最近 800 行及 600 KB 文本，防止长期运行耗尽内存。 */
  append(id, stream, value) {
    const record = this.records.get(id);
    if (!record) return;
    const text = cleanOutput(String(value)).slice(0, 20000);
    const entry = { id: ++this.sequence, timestamp: new Date().toISOString(), stream, text };
    record.logs.push(entry);
    record.logSize += text.length;
    while (record.logs.length > 800 || record.logSize > 600000)
      record.logSize -= record.logs.shift().text.length;
    this.emit('event', { type: 'log', projectId: id, entry });
    if (record.status === 'error' && record.started) {
      const error = portFailure(record);
      if (error && error !== record.error) {
        record.error = error;
        this.publish(id);
      }
    }
  }

  clearLogs(id) {
    const record = this.records.get(id);
    if (record) {
      record.logs = [];
      record.logSize = 0;
    }
    this.emit('event', { type: 'logs-cleared', projectId: id });
  }

  /** 同步占用启动状态后再检查目录，防止连续点击产生多个进程。 */
  start(project) {
    const previous = this.records.get(project.id);
    if (previous && isActive(previous.status))
      return previous.ready
        ? previous.ready.then(() => this.snapshot(project.id))
        : Promise.resolve(this.snapshot(project.id));
    if (!project.command?.trim()) return Promise.reject(new Error('请先为项目配置启动命令'));
    let settle;
    let cancelStartup;
    let settleSpawn;
    const record = {
      status: 'starting',
      child: null,
      startedAt: null,
      exitCode: null,
      url: '',
      error: '',
      logs: [],
      logSize: 0,
      cwd: project.path,
      started: false,
      finished: false,
      stopRequested: false,
      treeStopping: false,
      stopPromise: null,
      cancelled: new Promise((resolve) => {
        cancelStartup = () => resolve(null);
      }),
      cancelStartup,
      spawned: new Promise((resolve) => {
        settleSpawn = resolve;
      }),
      settleSpawn,
      closed: new Promise((resolve) => {
        settle = resolve;
      }),
      settle,
    };
    this.records.set(project.id, record);
    this.publish(project.id);
    record.ready = this.launch(project, record);
    return record.ready;
  }

  async launch(project, record) {
    const id = project.id;
    try {
      const directory = await within(
        Promise.race([this.directoryStat(project.path), record.cancelled]),
        this.startTimeout,
        '检查项目目录超时，请确认目录可访问后重试',
      );
      if (this.records.get(id) !== record || record.finished) return this.snapshot(id);
      if (!directory || record.stopRequested) {
        this.finish(id, record, 0);
        return this.snapshot(id);
      }
      if (!directory.isDirectory()) throw new Error('项目目录不是文件夹');
      await within(
        Promise.race([this.checkPort(project), record.cancelled]),
        this.startTimeout,
        '检查服务端口超时，请重试',
      );
      if (this.records.get(id) !== record || record.finished) return this.snapshot(id);
      if (record.stopRequested) {
        this.finish(id, record, 0);
        return this.snapshot(id);
      }
      this.append(id, 'system', `$ ${project.command}\n运行目录：${project.path}`);
      const command =
        process.platform === 'win32' ? `chcp 65001>nul && ${project.command}` : project.command;
      const child = this.spawnProcess(command, {
        cwd: project.path,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', FORCE_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      record.child = child;
      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
      const tails = { stdout: '', stderr: '' };
      const receive = (stream, text) => {
        if (this.records.get(id) !== record) return;
        tails[stream] += text;
        const lines = tails[stream].split(/\r\n|\n|\r/);
        tails[stream] = lines.pop();
        for (const line of lines) {
          const url = findLocalUrl(line);
          if (url && url !== record.url) {
            record.url = url;
            this.publish(id);
          }
          if (line) this.append(id, stream, line);
        }
        if (tails[stream].length > 20000) {
          this.append(id, stream, tails[stream]);
          tails[stream] = '';
        }
      };
      child.stdout?.on('data', (chunk) =>
        receive('stdout', decoders.stdout.write(Buffer.from(chunk))),
      );
      child.stderr?.on('data', (chunk) =>
        receive('stderr', decoders.stderr.write(Buffer.from(chunk))),
      );
      child.once('spawn', () => {
        record.settleSpawn();
        if (this.records.get(id) !== record || record.finished) return;
        record.started = true;
        record.status = record.stopRequested ? 'stopping' : 'running';
        record.startedAt = new Date().toISOString();
        this.publish(id);
        if (!record.stopRequested) this.emit('started', id);
      });
      child.once('error', (error) => {
        record.settleSpawn();
        if (this.records.get(id) !== record || record.finished) return;
        record.finished = true;
        record.status = 'error';
        record.error = error.message;
        this.append(id, 'stderr', `启动失败：${error.message}`);
        record.child = null;
        record.settle();
        this.publish(id);
      });
      child.once('exit', (code, signal) => {
        record.settleSpawn();
        this.finish(id, record, code, signal);
      });
      child.once('close', (code, signal) => {
        record.settleSpawn();
        if (this.records.get(id) !== record) return;
        for (const stream of ['stdout', 'stderr']) {
          receive(stream, decoders[stream].end());
          if (tails[stream]) this.append(id, stream, tails[stream]);
          tails[stream] = '';
        }
        this.finish(id, record, code, signal);
      });
      return this.snapshot(id);
    } catch (error) {
      if (this.records.get(id) !== record || record.finished) return this.snapshot(id);
      record.finished = true;
      record.status = 'error';
      record.error = error.message;
      this.append(id, 'stderr', `启动失败：${error.message}`);
      record.settle();
      this.publish(id);
      throw new Error(`无法启动项目：${error.message}`);
    }
  }

  /** 以命令进程 exit 收敛状态，避免后代继承输出管道导致 close 永远不到达。 */
  finish(id, record, code, signal) {
    if (this.records.get(id) !== record || record.finished) return;
    record.finished = true;
    record.exitCode = code;
    record.child = null;
    record.status = record.treeStopping
      ? 'stopping'
      : record.stopRequested || code === 0
        ? 'stopped'
        : 'error';
    record.error =
      record.status === 'error'
        ? portFailure(record) || `进程退出，退出码 ${code ?? signal ?? '未知'}`
        : '';
    this.append(
      id,
      'system',
      record.treeStopping
        ? '启动命令已退出，正在等待进程树停止'
        : record.stopRequested
          ? '项目已停止'
          : `进程已退出（${code ?? signal ?? '未知'}）`,
    );
    record.settle();
    this.publish(id);
  }

  /** 启动检查可立即取消；停止整体有界，重复停止共享同一操作。 */
  stop(id) {
    const record = this.records.get(id);
    if (!record) return Promise.resolve(this.snapshot(id));
    if (record.stopPromise) return record.stopPromise;
    if (!isActive(record.status)) return Promise.resolve(this.snapshot(id));
    record.stopRequested = true;
    record.treeStopping = Boolean(record.child);
    record.status = 'stopping';
    this.publish(id);
    if (!record.child) {
      record.cancelStartup();
      this.finish(id, record, 0);
      return Promise.resolve(this.snapshot(id));
    }
    record.stopPromise = within(
      (async () => {
        if (record.child && !record.child.pid) await record.spawned;
        if (record.child?.pid) {
          try {
            await this.killTree(record.child.pid, { cwd: record.cwd, timeoutMs: this.stopTimeout });
          } catch (error) {
            if (record.child?.exitCode != null || record.child?.signalCode)
              this.finish(id, record, record.child.exitCode, record.child.signalCode);
            else if (record.child) throw error;
          }
        }
        if (record.child) await record.closed;
      })(),
      this.stopTimeout,
      '停止超时，请重试；如命令窗口已退出，可检查端口并清理残留进程',
    )
      .then(() => {
        record.treeStopping = false;
        if (this.records.get(id) === record && record.finished && record.status === 'stopping') {
          record.status = 'stopped';
          record.error = '';
          this.append(id, 'system', '项目已停止');
          this.publish(id);
        }
        return this.snapshot(id);
      })
      .catch((error) => {
        record.treeStopping = false;
        if (this.records.get(id) === record) {
          if (record.child) {
            record.status = record.started ? 'running' : 'starting';
            record.stopRequested = false;
            record.error = `停止失败：${error.message}`;
          } else if (record.status === 'stopping') {
            record.status = 'stopped';
            record.error = `启动命令已退出，但停止工具未完成：${error.message}`;
          }
          this.append(id, 'stderr', record.error || error.message);
          this.publish(id);
        }
        throw error;
      })
      .finally(() => {
        record.treeStopping = false;
        record.stopPromise = null;
      });
    return record.stopPromise;
  }
  async stopAll() {
    const results = await Promise.allSettled(this.activeIds().map((id) => this.stop(id)));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length)
      throw new Error(failures.map((result) => result.reason.message).join('；'));
  }
}
