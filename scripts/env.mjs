import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = fileURLToPath(new URL('../', import.meta.url));

/** 把工具缓存、临时文件及开发数据定向到项目内，不修改系统配置。 */
export async function localEnvironment() {
  const temporary = path.join(projectRoot, '.tmp');
  await fs.mkdir(temporary, { recursive: true });
  for (const file of ['npm-user.conf', 'npm-global.conf'])
    await fs.writeFile(path.join(temporary, file), '');
  const env = {
    ...process.env,
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
    NPM_CONFIG_CACHE: path.join(projectRoot, '.cache/npm'),
    NPM_CONFIG_USERCONFIG: path.join(temporary, 'npm-user.conf'),
    NPM_CONFIG_GLOBALCONFIG: path.join(temporary, 'npm-global.conf'),
    ELECTRON_CACHE: path.join(projectRoot, '.cache/electron'),
    ELECTRON_BUILDER_CACHE: path.join(projectRoot, '.cache/electron-builder'),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
