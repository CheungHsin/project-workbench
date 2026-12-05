import { build } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { projectRoot, localEnvironment } from './env.mjs';

/** 预编译 JSX 后在 Node/JSDOM 中验证界面，整个过程不启动浏览器或 Electron。 */
const env = await localEnvironment();
await build({
  root: projectRoot,
  configFile: false,
  plugins: [react()],
  logLevel: 'warn',
  build: {
    ssr: 'src/App.jsx',
    outDir: '.tmp/ui-test',
    emptyOutDir: true,
    minify: false,
    rolldownOptions: {
      external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
      output: { entryFileNames: 'App.mjs' },
    },
  },
});
const files = (await fs.readdir(path.join(projectRoot, 'tests')))
  .filter((name) => name.endsWith('.test.mjs'))
  .map((name) => path.join(projectRoot, 'tests', name));
const child = spawn(process.execPath, ['--test', ...files], {
  cwd: projectRoot,
  env,
  stdio: 'inherit',
  windowsHide: true,
});
child.once('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once('close', (code) => {
  process.exitCode = code || 0;
});
