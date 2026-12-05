import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { projectRoot, localEnvironment } from './env.mjs';

/** 静态检查主进程及脚本语法；JSX 由生产构建负责验证。 */
async function visit(directory) {
  const results = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) results.push(...(await visit(file)));
    else if (/\.(js|mjs|cjs)$/.test(entry.name)) results.push(file);
  }
  return results;
}
const env = await localEnvironment();
const files = (
  await Promise.all(
    ['electron', 'scripts', 'src', 'tests'].map((directory) =>
      visit(path.join(projectRoot, directory)),
    ),
  )
).flat();
files.push(path.join(projectRoot, 'vite.config.js'));
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], {
    cwd: projectRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0 || result.error) {
    console.error(result.stderr || result.error?.message);
    process.exit(1);
  }
}
console.log(`已通过 ${files.length} 个 JavaScript 文件的语法检查`);
