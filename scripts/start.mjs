import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import electron from 'electron';
import { projectRoot, localEnvironment } from './env.mjs';

/** 用户主动启动时加载构建产物，不依赖开发服务器。 */
async function main() {
  try {
    await fs.access(path.join(projectRoot, 'dist/index.html'));
  } catch {
    throw new Error('尚未构建界面，请先运行 npm run build');
  }
  const env = await localEnvironment();
  delete env.DEVDOCK_RENDERER_URL;
  const child = spawn(electron, [projectRoot], {
    cwd: projectRoot,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...env, DEVDOCK_DATA_DIR: path.join(projectRoot, '.tmp/app-data') },
  });
  child.once('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once('close', (code) => {
    process.exitCode = code || 0;
  });
}
main().catch((error) => {
  console.error(`启动失败：${error.message}`);
  process.exitCode = 1;
});
