import fs from 'node:fs/promises';
import path from 'node:path';
import { readProjectReadme } from './project-info.js';

const IGNORED = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  'venv',
  'coverage',
  'release',
]);
const PRIORITY = ['dev', 'start', 'serve', 'develop', 'watch'];

/** 有界读取配置文件，避免意外解析过大的文件。 */
async function readSmall(file) {
  const root = await fs.realpath(path.dirname(file));
  const actual = await fs.realpath(file);
  const relative = path.relative(root, actual);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('配置文件超出项目目录');
  const info = await fs.stat(actual);
  if (info.size > 1024 * 1024) throw new Error('配置文件超过 1 MB');
  return fs.readFile(actual, 'utf8');
}

function nodeTechnology(dependencies) {
  if (dependencies.electron) return 'Electron';
  if (dependencies.next) return 'Next.js';
  if (dependencies.nuxt) return 'Nuxt';
  if (dependencies['@nestjs/core']) return 'NestJS';
  if (dependencies.react) return 'React';
  if (dependencies.vue) return 'Vue';
  if (dependencies.svelte) return 'Svelte';
  if (dependencies.astro) return 'Astro';
  if (dependencies['@angular/core']) return 'Angular';
  if (dependencies.express) return 'Express';
  return 'Node.js';
}

/** 根据项目自身的清单和锁文件建议命令，不安装依赖或执行脚本。 */
export async function inspectProjectDirectory(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.includes('\0'))
    throw new Error('请选择完整的项目目录');
  const directory = await fs.realpath(input);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = new Set(entries.map((entry) => entry.name));
  const result = {
    path: directory,
    name: path.basename(directory),
    title: '',
    description: '',
    descriptionSource: '',
    readme: null,
    version: '',
    technology: '自定义',
    packageManager: '',
    commands: [],
    defaultCommand: '',
    tags: [],
    warnings: [],
    recognized: false,
    dependencyCommand: '',
    hasDependencies: true,
  };
  const add = (label, command) => result.commands.push({ label, command });
  if (files.has('package.json')) {
    result.recognized = true;
    result.technology = 'Node.js';
    try {
      const manifest = JSON.parse(await readSmall(path.join(directory, 'package.json')));
      const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
      result.description = typeof manifest.description === 'string' ? manifest.description : '';
      result.version = typeof manifest.version === 'string' ? manifest.version.slice(0, 120) : '';
      const declared =
        typeof manifest.packageManager === 'string' ? manifest.packageManager.split('@')[0] : '';
      const manager = ['npm', 'pnpm', 'yarn', 'bun'].includes(declared)
        ? declared
        : files.has('pnpm-lock.yaml')
          ? 'pnpm'
          : files.has('yarn.lock')
            ? 'yarn'
            : files.has('bun.lockb') || files.has('bun.lock')
              ? 'bun'
              : 'npm';
      result.packageManager = manager;
      result.technology = nodeTechnology(dependencies);
      result.name =
        typeof manifest.name === 'string' && manifest.name ? manifest.name : result.name;
      result.tags = [
        manager,
        ...(dependencies.vite ? ['Vite'] : []),
        ...(dependencies.typescript ? ['TypeScript'] : ['JavaScript']),
      ];
      result.dependencyCommand = `${manager} install`;
      result.hasDependencies = files.has('node_modules');
      if (!result.hasDependencies)
        result.warnings.push(`尚未发现 node_modules，请先在项目目录执行 ${manager} install。`);
      const scripts =
        manifest.scripts && typeof manifest.scripts === 'object'
          ? Object.keys(manifest.scripts).filter((key) => /^[\w:./-]+$/.test(key))
          : [];
      scripts.sort((a, b) => {
        const rank = (key) => (PRIORITY.includes(key) ? PRIORITY.indexOf(key) : 99);
        return rank(a) - rank(b) || a.localeCompare(b);
      });
      scripts.forEach((script) => add(script, `${manager} run ${script}`));
      result.defaultCommand =
        result.commands.find((item) => PRIORITY.includes(item.label))?.command || '';
      if (!result.defaultCommand)
        result.warnings.push('没有找到 dev、start 等常见启动脚本，请选择脚本或填写自定义命令。');
    } catch (error) {
      result.warnings.push(`package.json 无法解析：${error.message}，请填写自定义命令。`);
    }
  } else if (files.has('pom.xml') || files.has('build.gradle') || files.has('build.gradle.kts')) {
    result.recognized = true;
    result.technology = 'Java';
    const maven = files.has('pom.xml');
    result.packageManager = maven ? 'Maven' : 'Gradle';
    result.tags = ['Java', result.packageManager];
    const config = await readSmall(
      path.join(
        directory,
        maven ? 'pom.xml' : files.has('build.gradle') ? 'build.gradle' : 'build.gradle.kts',
      ),
    );
    if (/spring-boot|org\.springframework\.boot/.test(config)) {
      result.technology = 'Spring Boot';
      add(
        '开发服务',
        maven
          ? `${files.has('mvnw.cmd') ? '.\\mvnw.cmd' : 'mvn'} spring-boot:run`
          : `${files.has('gradlew.bat') ? '.\\gradlew.bat' : 'gradle'} bootRun`,
      );
    } else result.warnings.push('已识别 Java 项目，请根据主类或插件填写启动命令。');
  } else if (
    files.has('pyproject.toml') ||
    files.has('requirements.txt') ||
    files.has('manage.py') ||
    files.has('main.py') ||
    files.has('app.py')
  ) {
    result.recognized = true;
    result.technology = 'Python';
    result.packageManager = files.has('uv.lock')
      ? 'uv'
      : files.has('poetry.lock')
        ? 'poetry'
        : 'pip';
    result.tags = ['Python', result.packageManager];
    let python = 'python';
    const virtualPython = path.join(
      directory,
      '.venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
    );
    try {
      await fs.access(virtualPython);
      python = `"${virtualPython}"`;
    } catch {
      /* 未使用项目虚拟环境时使用 PATH 中的解释器。 */
    }
    if (result.packageManager === 'uv') python = 'uv run python';
    if (result.packageManager === 'poetry') python = 'poetry run python';
    if (files.has('manage.py')) {
      result.technology = 'Django';
      add('开发服务', `${python} manage.py runserver`);
    } else {
      const entry = files.has('main.py') ? 'main' : files.has('app.py') ? 'app' : '';
      if (entry) {
        const content = await readSmall(path.join(directory, `${entry}.py`));
        if (/\bapp\s*=\s*FastAPI\s*\(/.test(content)) {
          result.technology = 'FastAPI';
          add('开发服务', `${python} -m uvicorn ${entry}:app --reload`);
        } else if (/\bapp\s*=\s*Flask\s*\(/.test(content)) {
          result.technology = 'Flask';
          add('开发服务', `${python} -m flask --app ${entry} run --debug`);
        } else add('运行程序', `${python} ${entry}.py`);
      } else result.warnings.push('没有找到 main.py、app.py 或 manage.py，请填写启动命令。');
    }
  } else if (files.has('go.mod')) {
    result.recognized = true;
    result.technology = 'Go';
    result.tags = ['Go'];
    if (files.has('main.go')) add('运行程序', 'go run .');
    else result.warnings.push('请根据 main 包所在目录填写 go run 命令。');
  } else if (files.has('Cargo.toml')) {
    result.recognized = true;
    result.technology = 'Rust';
    result.tags = ['Rust', 'Cargo'];
    add('运行程序', 'cargo run');
  } else if (entries.some((entry) => entry.name.endsWith('.csproj'))) {
    result.recognized = true;
    result.technology = '.NET';
    result.tags = ['C#', '.NET'];
    entries
      .filter((entry) => entry.name.endsWith('.csproj') && !entry.name.includes('"'))
      .forEach((entry) => add(entry.name, `dotnet run --project "${entry.name}"`));
  } else if (files.has('artisan') || files.has('composer.json')) {
    result.recognized = true;
    result.technology = files.has('artisan') ? 'Laravel' : 'PHP';
    result.tags = ['PHP', 'Composer'];
    if (files.has('artisan')) add('开发服务', 'php artisan serve');
    else result.warnings.push('请根据项目入口填写 PHP 启动命令。');
  }
  if (!files.has('package.json')) result.defaultCommand = result.commands[0]?.command || '';
  const readmeInfo = await readProjectReadme(directory, entries, result.description);
  result.warnings.push(...readmeInfo.warnings);
  const { warnings, ...documentation } = readmeInfo;
  Object.assign(result, documentation);
  result.title ||= result.name;
  return { ...result, entries };
}

/** 识别所选文件夹，并浅层发现前后端或 monorepo 子项目。 */
export async function detectProject(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.includes('\0'))
    throw new Error('请选择完整的项目目录');
  const directory = await fs.realpath(input);
  if (!(await fs.stat(directory)).isDirectory()) throw new Error('请选择文件夹');
  const { entries, ...result } = await inspectProjectDirectory(directory);
  const candidates = entries
    .filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED.has(entry.name),
    )
    .slice(0, 40);
  const results = await Promise.allSettled(
    candidates.map(async (entry) => {
      const { entries: ignored, ...child } = await inspectProjectDirectory(
        path.join(directory, entry.name),
      );
      return child.recognized ? child : null;
    }),
  );
  result.subprojects = results.flatMap((item) =>
    item.status === 'fulfilled' && item.value ? [item.value] : [],
  );
  if (!result.recognized && !result.subprojects.length)
    result.warnings.push('没有发现受支持的项目清单，可以直接使用自定义启动命令。');
  if (!result.recognized && result.subprojects.length)
    result.warnings.push('当前目录下发现了子项目，可选择其中一个作为运行目录。');
  return result;
}
