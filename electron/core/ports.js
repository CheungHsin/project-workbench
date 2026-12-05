import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { findPortConflict } from './port-conflict.js';

/** 端口必须是合法整数，禁止将任意文本带入系统命令。 */
export function validatePort(value) {
  const port =
    typeof value === 'number' ? value : /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('端口必须是 1 至 65535 的整数');
  return port;
}
const optionalPort = (value) => {
  try {
    return validatePort(value);
  } catch {
    return null;
  }
};
/** 只识别 Java JAR 的生效参数：-D 必须位于 -jar 前，应用参数覆盖系统属性。 */
function springCommandPort(command) {
  const tokens = (command || '').match(/(?:[^\s"';&|]+|"[^"]*"|'[^']*')+|[;&|]+/g) || [];
  const commands = [[]];
  for (const token of tokens) {
    if (/^[;&|]+$/.test(token)) commands.push([]);
    else commands.at(-1).push(token.replace(/["']/g, ''));
  }
  for (const words of commands) {
    if (!/(?:^|[\\/])java(?:\.exe)?$/i.test(words[0] || '')) continue;
    const jar = words.indexOf('-jar');
    if (jar < 1 || !words[jar + 1]) continue;
    const application = words.slice(jar + 2).find((word) => /^--server\.port=/.test(word));
    if (application) return optionalPort(application.slice('--server.port='.length));
    const property = words
      .slice(1, jar)
      .filter((word) => /^-Dserver\.port=/.test(word))
      .at(-1);
    if (property) return optionalPort(property.slice('-Dserver.port='.length));
  }
  return null;
}

const commandPort = (command) =>
  springCommandPort(command) ||
  optionalPort(
    command?.match(
      /(?:--port(?:=|\s+)|(?:^|\s)-p\s+|(?:^|[\s;&|])PORT\s*=\s*["']?)(\d{1,5})(?=[\s"';&]|$)/i,
    )?.[1],
  );

/** 有界读取已知配置，仅返回端口信息，不把其他环境变量交给界面。 */
async function smallFile(file) {
  try {
    if ((await fs.stat(file)).size > 128 * 1024) return '';
    return await fs.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

/** 异常时优先实际冲突端口；预检可只采用用户配置和命令中的明确端口。 */
export async function inferProjectPort(
  project,
  runtime = {},
  { includeDefaults = true, explicitOnly = false } = {},
) {
  if (runtime.status === 'error') {
    const logs = Array.isArray(runtime.logs)
      ? runtime.logs
          .map((entry) => (typeof entry === 'string' ? entry : entry?.text || ''))
          .join('\n')
      : '';
    const conflict = findPortConflict(logs + '\n' + (runtime.error || ''));
    if (conflict?.port) return { port: conflict.port, source: '运行日志中报告的冲突端口' };
  }
  if (project.port) return { port: validatePort(project.port), source: '项目中设置的服务端口' };
  const fromCommand = commandPort(project.command);
  if (fromCommand) return { port: fromCommand, source: '启动命令中的端口' };
  if (explicitOnly) return { port: null, source: '尚未设置明确的服务端口' };
  if (runtime.url) {
    try {
      const url = new URL(runtime.url);
      return {
        port: validatePort(url.port || (url.protocol === 'https:' ? 443 : 80)),
        source: '运行日志中的访问地址',
      };
    } catch {
      /* 继续检查项目配置。 */
    }
  }
  let manifest;
  try {
    manifest = JSON.parse(await smallFile(path.join(project.path, 'package.json')));
  } catch {
    /* 非 Node 项目无需清单。 */
  }
  const script = project.command?.match(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:./-]+)/)?.[1];
  const scriptPort = commandPort(manifest?.scripts?.[script]);
  if (scriptPort) return { port: scriptPort, source: `package.json 的 ${script} 脚本` };
  const development = /\b(?:dev|serve|develop)\b/.test(project.command || '');
  let environmentPort;
  const frontend =
    ['React', 'Vue', 'Next.js', 'Nuxt', 'Svelte', 'Astro', 'Angular'].includes(
      project.technology,
    ) || project.tags?.includes('Vite');
  const environmentFiles = [
    '.env',
    ...(frontend ? ['.env.local'] : []),
    ...(development && frontend ? ['.env.development', '.env.development.local'] : []),
  ];
  for (const name of environmentFiles) {
    const content = await smallFile(path.join(project.path, name));
    const matches = [
      ...content.matchAll(
        /^\s*(?:export\s+)?(?:PORT|VITE_PORT|SERVER_PORT)\s*=\s*["']?(\d{1,5})["']?\s*(?:#.*)?$/gm,
      ),
    ];
    const port = optionalPort(matches.at(-1)?.[1]);
    if (port) environmentPort = { port, source: `${name} 中的端口配置` };
  }
  if (environmentPort) return environmentPort;
  for (const name of ['vite.config.js', 'vite.config.ts', 'vite.config.mjs', 'vite.config.mts']) {
    const content = await smallFile(path.join(project.path, name));
    const port = optionalPort(content.match(/\bport\s*:\s*(\d{1,5})\b/)?.[1]);
    if (port) return { port, source: `${name} 中的端口（可修改）` };
  }
  if (!includeDefaults) return { port: null, source: '尚未识别端口，请手动填写' };
  if (
    manifest?.dependencies?.vite ||
    manifest?.devDependencies?.vite ||
    project.tags?.includes('Vite')
  )
    return { port: 5173, source: 'Vite 默认端口（可修改）' };
  const defaults = {
    'Next.js': 3000,
    Nuxt: 3000,
    Django: 8000,
    FastAPI: 8000,
    Flask: 5000,
    Laravel: 8000,
    'Spring Boot': 8080,
  };
  return {
    port: defaults[project.technology] || null,
    source: defaults[project.technology]
      ? `${project.technology} 常见端口（可修改）`
      : '尚未识别端口，请手动填写',
  };
}

/** 只解析监听行，不把客户端连接的远端端口当成占用者。 */
export function parseWindowsListeners(output, requestedPort) {
  const port = validatePort(requestedPort);
  const owners = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+(LISTENING|侦听|监听)\s+(\d+)\s*$/i);
    if (!match || Number(match[2]) !== port) continue;
    const pid = Number(match[4]);
    if (!Number.isSafeInteger(pid) || pid < 0) continue;
    const entry = owners.get(pid) || { pid, addresses: [] };
    entry.addresses.push(`${match[1]}:${port}`);
    owners.set(pid, entry);
  }
  return [...owners.values()];
}

/** Windows 工具可能输出 UTF-8、UTF-16 或本机 GBK；保留完整字节后再解码，避免分块乱码。 */
export function decodeWindowsOutput(value) {
  const buffer = Buffer.from(value);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('gb18030').decode(buffer);
  }
}

/** 系统命令设定目录、输出上限与完成期限；超时不依赖失联子进程的 close 事件。 */
export function runWindowsCommand(
  executable,
  args,
  cwd,
  { spawnProcess = spawn, timeoutMs = 12000 } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(executable, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = Buffer.alloc(0);
    let errors = Buffer.alloc(0);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`系统命令 ${executable} 执行超时，请重试`);
      error.code = 'COMMAND_TIMEOUT';
      finish(error);
      try {
        child.kill();
      } catch {
        /* 超时已经报告；无需等待或覆盖原错误。 */
      }
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      child.unref?.();
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (!settled) output = Buffer.concat([output, Buffer.from(chunk)]).subarray(-1024 * 1024);
    });
    child.stderr?.on('data', (chunk) => {
      if (!settled) errors = Buffer.concat([errors, Buffer.from(chunk)]).subarray(-16000);
    });
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (settled) return;
      const text = decodeWindowsOutput(output);
      if (code === 0) finish(null, text);
      else {
        const detail = decodeWindowsOutput(errors).trim() || text.trim();
        const error = new Error(
          `系统命令 ${executable} 执行失败（退出码 ${code ?? '未知'}）${detail ? `：${detail}` : ''}`,
        );
        error.code = 'COMMAND_FAILED';
        error.exitCode = code;
        finish(error);
      }
    });
  });
}

const PROTECTED = new Set([
  'system',
  'registry',
  'idle',
  'smss.exe',
  'csrss.exe',
  'wininit.exe',
  'winlogon.exe',
  'services.exe',
  'lsass.exe',
  'svchost.exe',
]);
export function isProtectedOwner(owner, ownPid = process.pid, parentPid = process.ppid) {
  return (
    owner.pid <= 4 ||
    owner.pid === ownPid ||
    owner.pid === parentPid ||
    PROTECTED.has(owner.name?.toLowerCase())
  );
}

export class WindowsPortInspector {
  constructor({
    cwd,
    run = runWindowsCommand,
    platform = process.platform,
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ownPid = process.pid,
    parentPid = process.ppid,
  } = {}) {
    this.cwd = cwd;
    this.run = run;
    this.platform = platform;
    this.delay = delay;
    this.ownPid = ownPid;
    this.parentPid = parentPid;
  }
  async listeners(port) {
    if (this.platform !== 'win32') throw new Error('当前端口进程管理仅支持 Windows');
    const output = await this.run('netstat.exe', ['-ano'], this.cwd);
    return parseWindowsListeners(output, port);
  }

  /** 读取 PID、创建时间及父链；父进程创建时间较新时停止追溯，防止 PID 重用。 */
  async processDetails(pids) {
    if (!pids.length) return [];
    if (pids.some((pid) => !Number.isSafeInteger(pid) || pid < 0))
      throw new Error('无效的进程标识');
    const script = `
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
      $items = @()
      foreach ($candidate in @(${pids.join(',')})) {
        $target = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $candidate)
        if (-not $target) { continue }
        $ancestors = @()
        $cursor = $target
        for ($depth = 0; $depth -lt 10; $depth++) {
          if ($cursor.ParentProcessId -le 0) { break }
          $parent = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $cursor.ParentProcessId)
          if (-not $parent -or $parent.CreationDate -gt $cursor.CreationDate) { break }
          $ancestors += [int]$parent.ProcessId
          $cursor = $parent
        }
        $created = if ($target.CreationDate) { $target.CreationDate.ToUniversalTime().ToString('o') } else { '' }
        $items += [PSCustomObject]@{ pid = [int]$target.ProcessId; name = [string]$target.Name; commandLine = [string]$target.CommandLine; executablePath = [string]$target.ExecutablePath; createdAt = $created; ancestors = @($ancestors) }
      }
      ConvertTo-Json -InputObject @($items) -Depth 4 -Compress
    `;
    const output = await this.run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      this.cwd,
    );
    const result = JSON.parse(output.trim().replace(/^\uFEFF/, '') || '[]');
    return Array.isArray(result) ? result : [result];
  }
  async owners(port) {
    const listeners = await this.listeners(port);
    const details = await this.processDetails(listeners.map((item) => item.pid));
    return listeners.map((listener) => {
      const detail = details.find((item) => item.pid === listener.pid);
      const owner = {
        ...listener,
        ...(detail || { name: '进程信息不可用', createdAt: '', ancestors: [] }),
      };
      owner.protected = isProtectedOwner(owner, this.ownPid, this.parentPid);
      owner.canTerminate = Boolean(owner.createdAt) && !owner.protected;
      return owner;
    });
  }

  /** 确认后再次验证端口与进程创建时间，绝不按进程名批量结束。 */
  async terminate(expected, port, signal) {
    validatePort(port);
    if (!Number.isSafeInteger(expected?.pid) || expected.pid <= 0)
      throw new Error('无效的进程标识');
    signal?.throwIfAborted();
    const current = (await this.owners(port)).find((item) => item.pid === expected.pid);
    signal?.throwIfAborted();
    if (!current) return { alreadyExited: true };
    if (!expected.createdAt || current.createdAt !== expected.createdAt)
      throw new Error('端口占用者已变化，请重新检查后再操作');
    if (!current.canTerminate) throw new Error('该进程受保护或无法验证身份，不能在这里结束');
    try {
      await this.run('taskkill.exe', ['/PID', String(current.pid), '/T', '/F'], this.cwd);
    } catch (error) {
      const remaining = (await this.owners(port)).find((item) => item.pid === current.pid);
      if (!remaining || (remaining.createdAt && remaining.createdAt !== current.createdAt))
        return { alreadyExited: true };
      throw error;
    }
    return { alreadyExited: false };
  }
  async waitUntilFree(port) {
    for (let attempt = 0; attempt < 20; attempt++) {
      if (!(await this.listeners(port)).length) return;
      await this.delay(150);
    }
    throw new Error(`端口 ${port} 仍有进程监听，未启动新项目。请刷新占用列表。`);
  }
}
