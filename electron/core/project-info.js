import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const README_LIMIT = 256 * 1024;
const DESCRIPTION_LIMIT = 400;

const compact = (value, limit = DESCRIPTION_LIMIT) => {
  const text = String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
};

/** 只保留说明文字，不渲染 HTML、图片或链接，也不执行文档中的任何内容。 */
function plainText(value) {
  return value
    .replace(/\[!\[[^\]]*\]\([^\n]*?\)\]\([^\n]*?\)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)|!\[[^\]]*\]\[[^\]]*\]/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)|\[([^\]]+)\]\[[^\]]*\]/g, '$1$2')
    .replace(/<[^>]*>/g, '')
    .replace(/[*_`~]/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .trim();
}

/** 提取标题与首个介绍段落，跳过 frontmatter、徽章、代码块和 HTML 块。 */
export function summarizeReadme(content) {
  const lines = content
    .replace(/^\uFEFF/, '')
    .replace(/<!--[^]*?(?:-->|$)/g, '')
    .replace(/^\s*---\s*\r?\n[^]*?(?:\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)|$)/, '')
    .split(/\r?\n/);
  let title = '';
  let description = '';
  let paragraph = [];
  let fence = '';
  let htmlBlock = '';
  const finish = () => {
    const text = compact(paragraph.join(' '));
    paragraph = [];
    if (!description && (text.match(/[\p{L}\p{N}]/gu)?.length || 0) >= 4) description = text;
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    const marker = line.match(/^(`{3,}|~{3,})/);
    if (marker) {
      finish();
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = '';
      continue;
    }
    if (fence) continue;
    if (htmlBlock) {
      if (new RegExp(`</${htmlBlock}\\s*>`, 'i').test(line)) htmlBlock = '';
      continue;
    }
    if (/^</.test(line)) {
      finish();
      const tag = line.match(/^<([a-z][\w-]*)\b/i)?.[1];
      if (
        tag &&
        !/\/\s*>$/.test(line) &&
        !new RegExp(`</${tag}\\s*>`, 'i').test(line) &&
        !/^(?:img|br|hr|input|meta|link)$/i.test(tag)
      )
        htmlBlock = tag;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    const setext = lines[index + 1]?.trim().match(/^(={3,}|-{3,})$/);
    if (heading || (line && setext)) {
      finish();
      if (!title && (heading?.[1] === '#' || setext))
        title = compact(plainText(heading ? heading[2] : line), 160);
      if (!heading) index++;
      continue;
    }
    if (
      !line ||
      /^(?:[-*_]\s*){3,}$/.test(line) ||
      /^(?:[-+*]\s|\d+[.)]\s|>|\||\[[^\]]+\]:)/.test(line)
    ) {
      finish();
      continue;
    }
    const text = plainText(line);
    if (
      !text ||
      /^(?:English|简体中文|繁體中文|中文|日本語|EN|CN)(?:\s*[|/·]\s*(?:English|简体中文|繁體中文|中文|日本語|EN|CN))+$/i.test(
        text,
      )
    ) {
      finish();
      continue;
    }
    paragraph.push(text);
  }
  finish();
  return { title, description };
}

/** 在项目根目录有界读取说明，拒绝符号链接文档，超大文件只取前 256 KB。 */
export async function readProjectReadme(directory, entries, fallbackDescription = '') {
  const root = await fs.realpath(directory);
  const items = entries || (await fs.readdir(root, { withFileTypes: true }));
  const rank = (name) => {
    const lower = name.toLowerCase();
    return [
      'readme.md',
      'readme.zh-cn.md',
      'readme_zh.md',
      'readme.markdown',
      'readme.txt',
    ].indexOf(lower);
  };
  const names = items
    .filter((entry) => /^readme(?:[._-].*)?\.(?:md|markdown|txt)$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort(
      (a, b) => (rank(a) < 0 ? 99 : rank(a)) - (rank(b) < 0 ? 99 : rank(b)) || a.localeCompare(b),
    )
    .slice(0, 8);
  const warnings = [];
  let readme = null;
  let summary = { title: '', description: '' };
  for (const name of names) {
    const candidate = path.join(root, name);
    let handle;
    try {
      const info = await fs.lstat(candidate);
      if (info.isSymbolicLink() || !info.isFile()) {
        warnings.push(`${name} 不是普通文件，已跳过读取。`);
        continue;
      }
      const actual = await fs.realpath(candidate);
      const relative = path.relative(root, actual);
      if (
        !relative ||
        relative.startsWith(`..${path.sep}`) ||
        relative === '..' ||
        path.isAbsolute(relative)
      )
        throw new Error('说明文件超出项目目录');
      handle = await fs.open(actual, 'r');
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('说明文件不是普通文件');
      const buffer = Buffer.alloc(README_LIMIT + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const truncated = bytesRead > README_LIMIT || stat.size > README_LIMIT;
      const decoder = new StringDecoder('utf8');
      let content = decoder.write(buffer.subarray(0, Math.min(bytesRead, README_LIMIT)));
      if (!truncated) content += decoder.end();
      content = content.replace(/^\uFEFF/, '');
      readme = { name, content, truncated };
      summary = summarizeReadme(content);
      break;
    } catch (error) {
      warnings.push(`${name} 无法读取：${error.message}`);
    } finally {
      await handle?.close();
    }
  }
  const fallback = typeof fallbackDescription === 'string' ? compact(fallbackDescription) : '';
  return {
    ...summary,
    description: summary.description || fallback,
    descriptionSource: summary.description ? readme.name : fallback ? 'package.json' : '',
    readme,
    warnings,
  };
}

/** 单次读取当前项目资料，不扫描子项目、不修改已有用途说明，也不执行推荐命令。 */
export async function readProjectInfo(project) {
  if (
    !project ||
    typeof project.path !== 'string' ||
    !path.isAbsolute(project.path) ||
    project.path.includes('\0')
  )
    throw new Error('项目目录无效，请重新选择文件夹');
  const { inspectProjectDirectory } = await import('./detector.js');
  const { entries, ...info } = await inspectProjectDirectory(project.path);
  return info;
}
