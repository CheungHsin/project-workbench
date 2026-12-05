export const DEFAULT_CATEGORIES = [
  { id: 'web', name: '网页应用', color: '#f47742' },
  { id: 'service', name: '后端服务', color: '#6b8cf7' },
  { id: 'tool', name: '工具与实验', color: '#a17be8' },
];
const desktopOnly = async () => {
  throw new Error('请使用 Electron 桌面版进行此操作');
};

/** 浏览器只提供界面预览，真实目录和进程操作交由桌面主进程。 */
const preview = {
  async getState() {
    return {
      projects: [],
      categories: DEFAULT_CATEGORIES,
      settings: { view: 'grid', sort: 'updated' },
      runtimes: {},
      desktop: false,
      version: '1.4.0',
      appVersion: '1.4.0',
    };
  },
  onEvent: () => () => {},
  chooseFolder: desktopOnly,
  detectProject: desktopOnly,
  getProjectInfo: desktopOnly,
  listProjectConfigs: desktopOnly,
  readProjectConfig: desktopOnly,
  saveProjectConfig: desktopOnly,
  saveProject: desktopOnly,
  removeProject: desktopOnly,
  setFavorite: desktopOnly,
  startProject: desktopOnly,
  stopProject: desktopOnly,
  restartProject: desktopOnly,
  stopAll: desktopOnly,
  getLogs: async () => [],
  getPortInfo: desktopOnly,
  terminatePortOwner: desktopOnly,
  releasePortAndStart: desktopOnly,
  clearLogs: desktopOnly,
  openFolder: desktopOnly,
  openUrl: desktopOnly,
  saveCategory: desktopOnly,
  removeCategory: desktopOnly,
  saveSettings: async () => {},
  getEnvironment: desktopOnly,
  exportLibrary: desktopOnly,
  importLibrary: desktopOnly,
};
export const api = globalThis.window?.devdock || preview;
export const activeStatus = (status) =>
  ['starting', 'running', 'stopping', 'partial'].includes(status);
/** 主服务保持旧字段结构，附加服务使用保存时分配的稳定 ID。 */
export function projectServiceList(project) {
  return [
    { ...project, id: 'main', name: project.serviceName || '主服务' },
    ...(project.launchMode === 'single' ? [] : project.services || []),
  ];
}
/** 部分失败时仍需允许停止存活服务，并锁住运行中的配置。 */
export function runtimeActive(runtime = {}) {
  return (
    activeStatus(runtime.status) ||
    runtime.services?.some((service) => activeStatus(service.status)) ||
    false
  );
}
/** 单项目仅使用根命令，前后端模式允许主服务留空而启动已配置服务。 */
export function hasProjectCommand(projectOrCommand) {
  return typeof projectOrCommand === 'string'
    ? Boolean(projectOrCommand.trim())
    : Boolean(
        projectOrCommand &&
        projectServiceList(projectOrCommand).some((service) => service.command?.trim()),
      );
}
/** 将请求阶段也计入操作状态，启动请求未完成时仍允许取消或重新启动。 */
export function projectControls(runtime, operation, projectOrCommand) {
  const command = hasProjectCommand(projectOrCommand);
  const starting =
    runtime.status === 'starting' ||
    runtime.services?.some((service) => service.status === 'starting') ||
    ['startProject', 'restartProject'].includes(operation);
  const stopping =
    runtime.status === 'stopping' ||
    runtime.services?.some((service) => service.status === 'stopping') ||
    operation === 'stopProject';
  const active = runtimeActive(runtime) || starting || stopping;
  return {
    active,
    starting,
    stopping,
    disabled: stopping || (!active && (!command || Boolean(operation))),
    restartDisabled: stopping || operation === 'restartProject' || !command,
    label: stopping ? '停止中' : starting ? '取消启动' : active ? '停止项目' : '启动项目',
  };
}
export const STATUS = {
  stopped: { text: '未运行', tone: 'neutral' },
  starting: { text: '启动中', tone: 'amber' },
  running: { text: '运行中', tone: 'green' },
  stopping: { text: '停止中', tone: 'amber' },
  error: { text: '启动异常', tone: 'red' },
  partial: { text: '部分异常', tone: 'red' },
};
/** 聚合状态之外也检查子服务，兼容部分失败事件到达时的过渡快照。 */
export function runtimeStatus(runtime = {}) {
  if (runtime.services?.some((service) => service.status === 'error') && runtimeActive(runtime))
    return STATUS.partial;
  return STATUS[runtime.status] || STATUS.stopped;
}
export const relativeTime = (date) => {
  if (!date || !Number.isFinite(new Date(date).getTime())) return '还未启动';
  const diff = Math.max(0, Date.now() - new Date(date).getTime());
  if (diff < 60000) return '刚刚启动';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
};
export const stackStyle = (technology) => {
  const styles = {
    React: ['R', 'blue'],
    'Next.js': ['N', 'dark'],
    Vue: ['V', 'green'],
    Nuxt: ['N', 'green'],
    'Node.js': ['JS', 'green'],
    Express: ['Ex', 'dark'],
    NestJS: ['N', 'red'],
    Electron: ['E', 'blue'],
    Python: ['Py', 'yellow'],
    FastAPI: ['F', 'green'],
    Django: ['Dj', 'green'],
    Flask: ['Fl', 'dark'],
    Java: ['J', 'orange'],
    'Spring Boot': ['S', 'green'],
    Go: ['Go', 'blue'],
    Rust: ['Rs', 'orange'],
    '.NET': ['C#', 'purple'],
    PHP: ['PHP', 'purple'],
    Laravel: ['L', 'red'],
    Svelte: ['S', 'orange'],
    Astro: ['A', 'purple'],
    Angular: ['A', 'red'],
  };
  return styles[technology] || ['</>', 'gray'];
};
