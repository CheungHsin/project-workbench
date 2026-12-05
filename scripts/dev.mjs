import { createServer } from 'vite';
import { spawn } from 'node:child_process';
import electron from 'electron';
import path from 'node:path';
import { projectRoot, localEnvironment } from './env.mjs';

/** 用户主动运行 npm run dev 时启动 Vite 与 Electron，退出桌面窗口后清理服务。 */
async function main() {
  const env = await localEnvironment();
  const server = await createServer({ root: projectRoot });
  await server.listen();
  server.printUrls();
  const child = spawn(electron, [projectRoot], {
    cwd: projectRoot,
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...env,
      DEVDOCK_RENDERER_URL: 'http://127.0.0.1:5173',
      DEVDOCK_DATA_DIR: path.join(projectRoot, '.tmp/app-data'),
    },
  });
  child.once('error', async (error) => {
    console.error(error.message);
    await server.close();
    process.exitCode = 1;
  });
  child.once('close', async (code) => {
    await server.close();
    process.exitCode = code || 0;
  });
  process.once('SIGINT', async () => {
    if (process.platform === 'win32' && child.pid)
      spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        cwd: projectRoot,
        windowsHide: true,
        stdio: 'ignore',
      });
    else child.kill('SIGTERM');
    await server.close();
  });
}
main().catch((error) => {
  console.error(`开发模式启动失败：${error.message}`);
  process.exitCode = 1;
});
