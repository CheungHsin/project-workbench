import { build } from 'vite';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { projectRoot, localEnvironment } from './env.mjs';
import { generateIcon } from './icon.mjs';

/** 构建并生成 Windows 便携版，缓存和产物均保存在项目内。 */
async function main() {
  const env = await localEnvironment();
  await generateIcon();
  await build({ root: projectRoot });
  const require = createRequire(import.meta.url);
  const cli = require.resolve('electron-builder/out/cli/cli.js');
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, '--win', 'portable'], {
      cwd: projectRoot,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`打包失败，退出码 ${code}`)),
    );
  });
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
