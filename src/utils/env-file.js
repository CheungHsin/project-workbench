const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORMAT = 'env-file-v1';

/** 拆分并保留每行自己的换行符，避免格式化时改动未编辑的文本。 */
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (const match of text.matchAll(/\r\n|\n|\r/g)) {
    lines.push({ raw: text.slice(start, match.index), eol: match[0] });
    start = match.index + match[0].length;
  }
  if (start < text.length) lines.push({ raw: text.slice(start), eol: '' });
  return lines;
}

/** 只解读无需推测转义或变量展开的单行值，其余保留原文并要求原文编辑。 */
function parseValue(source) {
  const first = source[0];
  if (first === "'" || first === '"') {
    let end = -1;
    for (let index = 1; index < source.length; index++) {
      if (source[index] === first && (first === "'" || source[index - 1] !== '\\')) {
        end = index;
        break;
      }
    }
    if (end < 0) return { rawOnly: true, reason: '包含多行或未闭合的引号' };
    const value = source.slice(1, end);
    const suffix = source.slice(end + 1);
    if (!/^[ \t]*(?:#.*)?$/.test(suffix)) return { rawOnly: true, reason: '引号后包含复杂表达式' };
    const quote = first === "'" ? 'single' : 'double';
    if (/[$`]/.test(value))
      return { value, quote, suffix, rawOnly: true, reason: '包含变量展开或命令表达式' };
    if (quote === 'double' && value.includes('\\'))
      return { value, quote, suffix, rawOnly: true, reason: '双引号值包含需要原文保留的转义' };
    return { value, quote, suffix, rawOnly: false };
  }
  const commentAt = source.indexOf('#');
  const beforeComment = commentAt < 0 ? source : source.slice(0, commentAt);
  const value = beforeComment.replace(/[ \t]+$/, '');
  const suffix = beforeComment.slice(value.length) + (commentAt < 0 ? '' : source.slice(commentAt));
  if (/[$`'"\x00]/.test(value) || value.endsWith('\\'))
    return { value, quote: null, suffix, rawOnly: true, reason: '包含复杂表达式、混合引号或续行' };
  return { value, quote: null, suffix, rawOnly: false };
}

/** 解析 .env 的可编辑行；注释、空行、BOM、换行及不支持语法始终保留原文。 */
export function parseEnvFile(text) {
  if (typeof text !== 'string') throw new Error('环境文件内容必须是文本');
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? text.slice(1) : text;
  const lines = splitLines(body);
  const entries = [];
  const issues = [];
  const keys = new Set();
  lines.forEach((line, index) => {
    if (/^[ \t]*(?:#.*)?$/.test(line.raw)) return;
    const match = line.raw.match(
      /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)(.*)$/,
    );
    if (!match) {
      issues.push(`第 ${index + 1} 行不是可安全编辑的变量赋值，请使用原文编辑`);
      return;
    }
    const [, prefix, key, separator, source] = match;
    const value = parseValue(source);
    const entry = {
      id: `env-line-${index + 1}`,
      key,
      value: value.value ?? source,
      quote: value.quote ?? null,
      exported: /\bexport[ \t]+$/.test(prefix),
      editable: !value.rawOnly,
      rawOnly: Boolean(value.rawOnly),
    };
    if (value.rawOnly) issues.push(`第 ${index + 1} 行${value.reason}，请使用原文编辑`);
    if (keys.has(key)) issues.push(`变量 ${key} 重复出现，请使用原文编辑后消除重复`);
    keys.add(key);
    line.entry = { ...entry };
    line.prefix = prefix;
    line.separator = separator;
    line.suffix = value.suffix ?? '';
    entries.push(entry);
  });
  if (text.includes('\0')) issues.push('内容包含 NUL 字符，请使用原文编辑并移除');
  return {
    format: FORMAT,
    originalText: text,
    bom,
    lineEnding: lines.find((line) => line.eol)?.eol || '\n',
    trailingNewline: /[\r\n]$/.test(body),
    lines,
    entries,
    rawOnly: issues.length > 0,
    issues,
  };
}

/** 编辑值保持已有引号策略；需要推测转义或展开时明确拒绝并提示使用原文。 */
function encodeValue(value, quote, isNew) {
  if (/[$`]/.test(value)) throw new Error('值包含变量展开或命令表达式，请切换原文编辑');
  if (quote === 'single') {
    if (value.includes("'")) throw new Error('值包含单引号，无法保持原有引号规则，请切换原文编辑');
    return `'${value}'`;
  }
  if (quote === 'double') {
    if (/["\\]/.test(value))
      throw new Error('值包含双引号或转义字符，无法保持原有引号规则，请切换原文编辑');
    return `"${value}"`;
  }
  if (!/^[ \t]|[ \t]$|[#'"\r\n]/.test(value) && !value.endsWith('\\')) return value;
  if (!isNew) throw new Error('此值需要更改原有引号规则，请切换原文编辑');
  if (!value.includes("'")) return `'${value}'`;
  if (!/["\\]/.test(value)) return `"${value}"`;
  throw new Error('值包含复杂引号或转义，请切换原文编辑');
}

/** 校验变量名及单行值，错误信息不包含变量值，避免泄露密钥。 */
function validateEntries(entries) {
  const keys = new Set();
  const ids = new Set();
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry.key !== 'string' || !KEY.test(entry.key))
      throw new Error(`第 ${index + 1} 个变量名无效，只能使用字母、数字和下划线，且不能以数字开头`);
    if (keys.has(entry.key)) throw new Error(`变量 ${entry.key} 重复，请使用不同的变量名`);
    keys.add(entry.key);
    if (entry.id != null) {
      if (typeof entry.id !== 'string' || !entry.id || ids.has(entry.id))
        throw new Error('变量行标识重复或无效，请重新打开文件后重试');
      ids.add(entry.id);
    }
    if (typeof entry.value !== 'string') throw new Error(`变量 ${entry.key} 的值必须是文本`);
    if (/[\0\r\n]/.test(entry.value))
      throw new Error(`变量 ${entry.key} 的值不能包含 NUL 或换行，请使用原文编辑多行值`);
  }
}

/** 仅重写被修改的赋值行；删除行后仍保留注释，新变量追加到文件末尾。 */
export function serializeEnvFile(model, entries = model?.entries) {
  if (model?.format !== FORMAT || !Array.isArray(model.lines) || !Array.isArray(entries))
    throw new Error('环境文件编辑模型无效，请重新打开文件');
  const originals = model.lines.filter((line) => line.entry).map((line) => line.entry);
  const unchanged =
    entries.length === originals.length &&
    originals.every(
      (original, index) =>
        entries[index]?.id === original.id &&
        entries[index]?.key === original.key &&
        entries[index]?.value === original.value,
    );
  if (model.rawOnly) {
    if (unchanged) return model.originalText;
    throw new Error('文件包含不能可靠表格编辑的内容，请切换原文编辑');
  }
  validateEntries(entries);
  const byId = new Map(
    entries.filter((entry) => entry.id != null).map((entry) => [entry.id, entry]),
  );
  const originalIds = new Set(originals.map((entry) => entry.id));
  const output = [];
  for (const line of model.lines) {
    if (!line.entry) {
      output.push({ raw: line.raw, eol: line.eol });
      continue;
    }
    const edited = byId.get(line.entry.id);
    if (!edited) continue;
    if (edited.key === line.entry.key && edited.value === line.entry.value) {
      output.push({ raw: line.raw, eol: line.eol });
      continue;
    }
    const value = encodeValue(edited.value, line.entry.quote, false);
    output.push({
      raw: `${line.prefix}${edited.key}${line.separator}${value}${line.suffix}`,
      eol: line.eol,
    });
  }
  const added = entries.filter((entry) => entry.id == null || !originalIds.has(entry.id));
  if (added.length && output.length && !output.at(-1).eol) output.at(-1).eol = model.lineEnding;
  added.forEach((entry, index) => {
    output.push({
      raw: `${entry.key}=${encodeValue(entry.value, null, true)}`,
      eol: index < added.length - 1 || model.trailingNewline ? model.lineEnding : '',
    });
  });
  return model.bom + output.map((line) => line.raw + line.eol).join('');
}
