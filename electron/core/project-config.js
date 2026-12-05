import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';

const MAX_BYTES = 256 * 1024;
const FILE_LIMIT = 100;
const ENTRY_LIMIT = 1200;
const DIRECTORY_LIMIT = 24;
const TEXT_EXTENSIONS = new Set(['json', 'yaml', 'yml', 'toml', 'ini', 'properties']);
const CODE_EXTENSIONS = new Set(['js', 'ts', 'mjs', 'cjs', 'mts', 'cts']);
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sameFile = (left, right) => left && right && left.dev === right.dev && left.ino === right.ino;

/** 所有错误均使用固定中文说明，不把配置正文或系统返回的路径写入错误。 */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function mapError(error, action) {
  if (error?.code?.startsWith('CONFIG_')) return error;
  if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code))
    return failure('CONFIG_READ_ONLY', '文件或目录不可写，请检查访问权限。');
  if (error?.code === 'EEXIST')
    return failure('CONFIG_CONFLICT', '配置文件已由其他程序创建，请重新读取后再保存。');
  return failure('CONFIG_IO_ERROR', `无法${action}配置文件，请检查文件状态和访问权限。`);
}

/** 文件路径只接受规定范围的相对路径，拒绝 Windows 别名、设备名和遍历路径。 */
function configType(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 240 ||
    name.includes('\\') ||
    path.isAbsolute(name)
  )
    throw failure('CONFIG_INVALID_PATH', '配置文件路径不在允许编辑的范围内。');
  if (/\.devdock-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/i.test(name))
    throw failure('CONFIG_INVALID_PATH', '工具临时文件不能作为项目配置编辑。');
  const parts = name.split('/');
  if (
    parts.some(
      (part) =>
        !/^[\p{L}\p{N}_.-]+$/u.test(part) ||
        ['.', '..'].includes(part) ||
        part.endsWith('.') ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  )
    throw failure('CONFIG_INVALID_PATH', '配置文件路径不在允许编辑的范围内。');
  const basename = parts.at(-1);
  const lower = basename.toLowerCase();
  const extension = lower.split('.').at(-1);
  const rootFile = parts.length === 1;
  const directoryDepth =
    parts[0] === 'config'
      ? parts.length - 2
      : parts.slice(0, 3).join('/') === 'src/main/resources'
        ? parts.length - 4
        : -1;
  const knownConfig = /\.config\.(?:json|ya?ml|toml|ini|properties|[cm]?[jt]s|mts|cts)$/i.test(
    lower,
  );
  const jsonc = /^(?:tsconfig|jsconfig)(?:\.[a-z0-9_-]+)*\.json$/i.test(lower);
  const env = /^\.env(?:\.[a-z0-9][a-z0-9._-]*)?$/i.test(lower);
  const knownRoot =
    lower === 'package.json' ||
    jsonc ||
    lower === 'pyproject.toml' ||
    lower === '.npmrc' ||
    lower === '.yarnrc.yml' ||
    /^appsettings(?:\.[a-z0-9_-]+)*\.json$/i.test(lower) ||
    /^(?:compose|docker-compose)(?:[.-][a-z0-9_.-]+)?\.ya?ml$/i.test(lower) ||
    /^config\.(?:json|ya?ml|toml|ini|properties)$/i.test(lower) ||
    /^application[\w.-]*\.(?:ya?ml|properties)$/i.test(lower) ||
    knownConfig;
  const allowed = rootFile
    ? env || knownRoot
    : directoryDepth >= 0 &&
      directoryDepth <= 2 &&
      (TEXT_EXTENSIONS.has(extension) || (knownConfig && CODE_EXTENSIONS.has(extension)));
  if (!allowed) throw failure('CONFIG_INVALID_PATH', '该文件不是支持编辑的项目配置文件。');
  return {
    parts,
    kind: env
      ? 'env'
      : lower === '.npmrc'
        ? 'ini'
        : jsonc
          ? 'jsonc'
          : extension === 'yml'
            ? 'yaml'
            : CODE_EXTENSIONS.has(extension)
              ? 'javascript'
              : extension,
    jsonMode: jsonc ? 'jsonc' : extension === 'json' ? 'strict' : null,
  };
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** 严格 UTF-8 解码且保留 BOM 与换行；拒绝二进制控制字节。 */
function decode(buffer) {
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw failure('CONFIG_NOT_TEXT', '配置文件不是有效的 UTF-8 文本，不能在此编辑。');
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(content))
    throw failure('CONFIG_NOT_TEXT', '配置文件包含非文本内容，不能在此编辑。');
  return content;
}

/** JSONC 仅去除注释和末尾逗号后验证，不执行配置或改变最终保存的原文。 */
function validateJson(content, mode) {
  if (!mode) return;
  let value = content.replace(/^\uFEFF/, '');
  if (mode === 'jsonc') {
    value = value.replace(
      /("(?:\\.|[^"\\])*")|\/\*[^]*?\*\/|\/\/[^\r\n]*/g,
      (match, quoted) => quoted || ' ',
    );
    value = value.replace(
      /("(?:\\.|[^"\\])*")|,\s*([}\]])/g,
      (match, quoted, closing) => quoted || closing,
    );
  }
  try {
    JSON.parse(value);
  } catch {
    throw failure(
      'CONFIG_INVALID_JSON',
      mode === 'jsonc'
        ? 'JSONC 格式无效，请检查注释、逗号和括号后再保存。'
        : 'JSON 格式无效，请检查逗号、引号和括号后再保存。',
    );
  }
}

/** 可注入文件系统以验证冲突和路径竞态；默认仅使用 Node 文件 API。 */
export function createProjectConfigApi({ fileSystem = fs } = {}) {
  const io = fileSystem;

  async function rootDirectory(project) {
    if (
      !project ||
      typeof project.path !== 'string' ||
      !path.isAbsolute(project.path) ||
      project.path.includes('\0')
    )
      throw failure('CONFIG_INVALID_PROJECT', '项目目录无效，请重新选择项目文件夹。');
    const root = await io.realpath(project.path);
    if (!(await io.stat(root)).isDirectory())
      throw failure('CONFIG_INVALID_PROJECT', '项目目录无效，请重新选择项目文件夹。');
    return root;
  }

  /** 逐级核对父目录及真实路径，不跟随项目内的符号链接。 */
  async function resolveTarget(project, name) {
    const type = configType(name);
    const root = await rootDirectory(project);
    let parent = root;
    let parentStat = await io.lstat(root);
    for (const part of type.parts.slice(0, -1)) {
      parent = path.join(parent, part);
      try {
        parentStat = await io.lstat(parent);
      } catch (error) {
        if (error.code === 'ENOENT')
          throw failure('CONFIG_PARENT_MISSING', '配置文件的父目录不存在，请先在项目中创建目录。');
        throw error;
      }
      if (
        parentStat.isSymbolicLink() ||
        !parentStat.isDirectory() ||
        !inside(root, await io.realpath(parent))
      )
        throw failure('CONFIG_INVALID_PATH', '配置文件父目录不安全，不能读取或保存。');
    }
    const absolute = path.join(parent, type.parts.at(-1));
    let stat = null;
    try {
      stat = await io.lstat(absolute);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (
      stat &&
      (stat.isSymbolicLink() || !stat.isFile() || !inside(root, await io.realpath(absolute)))
    )
      throw failure('CONFIG_INVALID_PATH', '配置文件不是项目目录内的普通文件，不能读取或保存。');
    return { ...type, name, root, parent, parentStat, absolute, stat };
  }

  function metadata(target) {
    const { stat, parentStat } = target;
    const tooLarge = Boolean(stat && stat.size > MAX_BYTES);
    const writable = Boolean((stat || parentStat).mode & 0o222 && parentStat.mode & 0o222);
    return {
      name: target.name,
      size: stat?.size || 0,
      kind: target.kind,
      editable: !tooLarge && writable,
      reason: tooLarge ? '文件超过 256 KiB，不能在此编辑。' : writable ? '' : '文件或目录为只读。',
      jsonMode: target.jsonMode,
    };
  }

  /** 打开后再次核对文件身份，只读取上限内字节，避免增长文件和替换链接。 */
  async function readResolved(target) {
    const meta = metadata(target);
    if (!target.stat) return { ...meta, exists: false, content: '', revision: null };
    if (target.stat.size > MAX_BYTES)
      throw failure('CONFIG_TOO_LARGE', '配置文件超过 256 KiB，不能在此编辑。');
    let handle;
    let readError = null;
    try {
      handle = await io.open(target.absolute, 'r');
      const opened = await handle.stat();
      if (!opened.isFile() || !sameFile(opened, target.stat))
        throw failure('CONFIG_CONFLICT', '配置文件已变化，请重新读取后再操作。');
      if (opened.size > MAX_BYTES)
        throw failure('CONFIG_TOO_LARGE', '配置文件超过 256 KiB，不能在此编辑。');
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_BYTES || (await handle.stat()).size > MAX_BYTES)
        throw failure('CONFIG_TOO_LARGE', '配置文件超过 256 KiB，不能在此编辑。');
      const bytes = buffer.subarray(0, length);
      return { ...meta, size: length, exists: true, content: decode(bytes), revision: hash(bytes) };
    } catch (error) {
      readError = error;
      throw error;
    } finally {
      try {
        await handle?.close();
      } catch (error) {
        if (!readError) throw mapError(error, '关闭');
      }
    }
  }

  /** 列表只返回元数据，有界遍历已知配置目录，正文在点开时才读取。 */
  async function listProjectConfigs(project) {
    try {
      const root = await rootDirectory(project);
      const files = [];
      const warnings = [];
      const budget = { entries: 0, directories: 0, truncated: false };
      async function scan(relative = '', depth = 0) {
        if (
          budget.directories >= DIRECTORY_LIMIT ||
          budget.entries >= ENTRY_LIMIT ||
          files.length >= FILE_LIMIT
        ) {
          budget.truncated = true;
          return;
        }
        let directory = root;
        try {
          for (const part of relative ? relative.split('/') : []) {
            directory = path.join(directory, part);
            const stat = await io.lstat(directory);
            if (
              stat.isSymbolicLink() ||
              !stat.isDirectory() ||
              !inside(root, await io.realpath(directory))
            ) {
              warnings.push('已跳过符号链接或不安全的配置目录。');
              return;
            }
          }
        } catch (error) {
          if (error.code === 'ENOENT') return;
          throw error;
        }
        budget.directories++;
        const directoryHandle = await io.opendir(directory);
        for await (const entry of directoryHandle) {
          if (budget.entries >= ENTRY_LIMIT || files.length >= FILE_LIMIT) {
            budget.truncated = true;
            break;
          }
          budget.entries++;
          const name = relative ? `${relative}/${entry.name}` : entry.name;
          if (relative && depth < 2 && entry.isDirectory()) {
            await scan(name, depth + 1);
            continue;
          }
          try {
            configType(name);
          } catch {
            continue;
          }
          try {
            const target = await resolveTarget(project, name);
            if (target.stat) files.push(metadata(target));
          } catch (error) {
            files.push({
              name,
              size: 0,
              kind: configType(name).kind,
              editable: false,
              reason:
                error.code === 'CONFIG_INVALID_PATH'
                  ? '符号链接或文件路径不安全，不能编辑。'
                  : '无法访问配置文件。',
              jsonMode: configType(name).jsonMode,
            });
          }
        }
      }
      await scan();
      await scan('config');
      await scan('src/main/resources');
      files.sort((left, right) => left.name.localeCompare(right.name));
      return {
        files,
        limit: FILE_LIMIT,
        maxBytes: MAX_BYTES,
        truncated: budget.truncated,
        warnings,
      };
    } catch (error) {
      throw mapError(error, '列出');
    }
  }

  /** 点开时返回原样 UTF-8 内容与哈希；合规的新文件可返回明确的 null revision。 */
  async function readProjectConfig(project, name) {
    try {
      return await readResolved(await resolveTarget(project, name));
    } catch (error) {
      throw mapError(error, '读取');
    }
  }

  /** 保存先比较版本，再以同目录独占临时文件原子替换；失败仅清理本次创建的文件。 */
  async function saveProjectConfig(project, request) {
    let temporary = null;
    let temporaryIdentity = null;
    let handle;
    let operationError = null;
    async function cleanup() {
      if (!temporary || !temporaryIdentity) return;
      try {
        const stat = await io.lstat(temporary);
        if (!stat.isSymbolicLink() && sameFile(stat, temporaryIdentity)) await io.unlink(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    try {
      if (
        !request ||
        !Object.prototype.hasOwnProperty.call(request, 'revision') ||
        !(
          request.revision === null ||
          (typeof request.revision === 'string' && /^[a-f0-9]{64}$/i.test(request.revision))
        )
      )
        throw failure(
          'CONFIG_INVALID_REVISION',
          '保存时必须携带读取到的文件版本；新文件版本必须为 null。',
        );
      if (typeof request.content !== 'string')
        throw failure('CONFIG_NOT_TEXT', '配置内容必须是 UTF-8 文本。');
      if (request.content.length > MAX_BYTES)
        throw failure('CONFIG_TOO_LARGE', '配置内容超过 256 KiB，不能保存。');
      const bytes = Buffer.from(request.content, 'utf8');
      if (bytes.length > MAX_BYTES)
        throw failure('CONFIG_TOO_LARGE', '配置内容超过 256 KiB，不能保存。');
      if (decode(bytes) !== request.content)
        throw failure('CONFIG_NOT_TEXT', '配置内容包含无效的 Unicode 字符。');
      let target = await resolveTarget(project, request.name);
      validateJson(request.content, target.jsonMode);
      let current = await readResolved(target);
      const expected = request.revision?.toLowerCase() ?? null;
      if (current.revision !== expected)
        throw failure('CONFIG_CONFLICT', '配置文件已被其他程序修改，请重新读取后再保存。');
      if (!current.editable) throw failure('CONFIG_READ_ONLY', '文件或目录为只读，不能保存。');
      if (current.exists && current.content === request.content) return current;
      const original = target;
      temporary = path.join(target.parent, `.${target.parts.at(-1)}.devdock-${randomUUID()}.tmp`);
      handle = await io.open(temporary, 'wx', 0o600);
      temporaryIdentity = await handle.stat();
      target = await resolveTarget(project, request.name);
      if (
        target.root !== original.root ||
        !sameFile(target.parentStat, original.parentStat) ||
        !inside(target.root, await io.realpath(temporary))
      )
        throw failure('CONFIG_INVALID_PATH', '配置目录在保存期间发生变化，已取消保存。');
      const temporaryStat = await io.lstat(temporary);
      if (temporaryStat.isSymbolicLink() || !sameFile(temporaryStat, temporaryIdentity))
        throw failure('CONFIG_CONFLICT', '临时文件已变化，已取消保存。');
      await handle.writeFile(bytes);
      await handle.sync();
      if (original.stat) await handle.chmod(original.stat.mode & 0o777);
      const completedHandle = handle;
      handle = null;
      await completedHandle.close();
      target = await resolveTarget(project, request.name);
      if (target.root !== original.root || !sameFile(target.parentStat, original.parentStat))
        throw failure('CONFIG_INVALID_PATH', '配置目录在保存期间发生变化，已取消保存。');
      current = await readResolved(target);
      if (current.revision !== expected)
        throw failure('CONFIG_CONFLICT', '配置文件已被其他程序修改，请重新读取后再保存。');
      if (!current.editable) throw failure('CONFIG_READ_ONLY', '文件或目录为只读，不能保存。');
      const finalTemporary = await io.lstat(temporary);
      if (
        finalTemporary.isSymbolicLink() ||
        !sameFile(finalTemporary, temporaryIdentity) ||
        !inside(target.root, await io.realpath(temporary))
      )
        throw failure('CONFIG_CONFLICT', '临时文件已变化，已取消保存。');
      if (current.exists) {
        await io.rename(temporary, target.absolute);
        temporary = null;
      } else {
        // hard link 提供新文件原子可见且禁止覆盖，避免 rename 覆盖最后一刻创建的文件。
        await io.link(temporary, target.absolute);
      }
      const warnings = [];
      try {
        await cleanup();
      } catch {
        warnings.push('配置已保存，但临时文件未能清理。请检查项目目录的删除权限。');
      }
      temporary = null;
      return {
        ...metadata({
          ...target,
          stat: { size: bytes.length, mode: original.stat?.mode || 0o600 },
        }),
        size: bytes.length,
        exists: true,
        content: request.content,
        revision: hash(bytes),
        warnings,
      };
    } catch (error) {
      operationError = mapError(error, '保存');
      throw operationError;
    } finally {
      let releaseError = null;
      try {
        await handle?.close();
      } catch (error) {
        releaseError = error;
      }
      try {
        await cleanup();
      } catch (error) {
        releaseError ||= error;
      }
      if (releaseError && !operationError) throw mapError(releaseError, '清理临时');
    }
  }

  return { listProjectConfigs, readProjectConfig, saveProjectConfig };
}

export const { listProjectConfigs, readProjectConfig, saveProjectConfig } =
  createProjectConfigApi();
