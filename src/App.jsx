import { useCallback, useDeferredValue, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Box,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Command,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  FileText,
  Grid2X2,
  HardDrive,
  LayoutGrid,
  List,
  Loader2,
  MoreHorizontal,
  Network,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Settings2,
  Square,
  Star,
  Tags,
  TerminalSquare,
  Trash2,
  X,
  Check,
  AlertCircle,
  Clock3,
  Layers3,
  Activity,
} from 'lucide-react';
import {
  api,
  runtimeActive,
  runtimeStatus,
  hasProjectCommand,
  DEFAULT_CATEGORIES,
  projectControls,
  projectServiceList,
  relativeTime,
  stackStyle,
} from './api.js';
import Dialog from './components/Dialog.jsx';
import ProjectDialog from './components/ProjectDialog.jsx';
import CategoryDialog from './components/CategoryDialog.jsx';
import SettingsDialog from './components/SettingsDialog.jsx';
import LogsDrawer from './components/LogsDrawer.jsx';
import PortDialog from './components/PortDialog.jsx';
import ProjectDetailsDialog from './components/ProjectDetailsDialog.jsx';

function StackBadge({ technology, small = false }) {
  const [label, tone] = stackStyle(technology);
  return (
    <span className={`stack-icon ${tone} ${small ? 'small-stack' : ''}`} aria-hidden="true">
      {label}
    </span>
  );
}
function StatusBadge({ runtime, project }) {
  const status =
    !hasProjectCommand(project) && !runtimeActive(runtime)
      ? { text: '待配置', tone: 'amber' }
      : runtimeStatus(runtime);
  return (
    <span className={`status ${status.tone}`} title={runtime.error || status.text}>
      <i />
      {status.text}
    </span>
  );
}
/** 用服务名称概括组合启动，避免把某个前端或后端命令误当成全部配置。 */
function projectCommandSummary(project) {
  const services = projectServiceList(project);
  if (services.length > 1)
    return (
      services
        .filter((service) => service.command?.trim())
        .map((service) => service.name)
        .join(' + ') || '点击编辑，设置启动命令'
    );
  return project.command || '点击编辑，设置启动命令';
}
const idle = { status: 'stopped', url: '', pid: null };

/** 项目库使用主进程数据，运行状态通过事件更新，筛选和视图在界面层完成。 */
export default function App({ bridge = api }) {
  const [library, setLibrary] = useState({
    projects: [],
    categories: DEFAULT_CATEGORIES,
    settings: { view: 'grid', sort: 'updated' },
    desktop: null,
  });
  const [runtimes, setRuntimes] = useState({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [navigation, setNavigation] = useState('all');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [techFilter, setTechFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [modal, setModal] = useState(null);
  const [logId, setLogId] = useState(null);
  const [menuId, setMenuId] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [pending, setPending] = useState({});
  const [toasts, setToasts] = useState([]);
  const pendingRef = useRef(new Map());
  const toastCounter = useRef(0);
  const timers = useRef(new Set());
  const searchInput = useRef(null);
  const [, tick] = useState(0);
  const notify = useCallback((message, tone = 'info') => {
    const id = ++toastCounter.current;
    setToasts((current) => [...current, { id, message, tone }].slice(-3));
    const timer = setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
      timers.current.delete(timer);
    }, 5000);
    timers.current.add(timer);
  }, []);
  const reload = useCallback(async () => {
    try {
      const state = await bridge.getState();
      setLibrary(state);
      setRuntimes(state.runtimes || {});
      setLoadError('');
    } catch (error) {
      setLoadError(error.message);
    } finally {
      setLoading(false);
    }
  }, [bridge]);
  useEffect(() => {
    let disposed = false;
    bridge
      .getState()
      .then((state) => {
        if (!disposed) {
          setLibrary(state);
          setRuntimes(state.runtimes || {});
        }
      })
      .catch((error) => {
        if (!disposed) setLoadError(error.message);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    const unsubscribe = bridge.onEvent((event) => {
      if (event.type === 'library') setLibrary((current) => ({ ...current, ...event.state }));
      if (event.type === 'runtime')
        setRuntimes((current) => ({ ...current, [event.projectId]: event.runtime }));
      if (event.type === 'notice') notify(event.message, 'error');
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [bridge, notify]);
  useEffect(() => {
    const interval = setInterval(() => tick((value) => value + 1), 60000);
    const keyHandler = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInput.current?.focus();
      }
    };
    const clickHandler = (event) => {
      if (!event.target.closest('[data-menu]')) setMenuId(null);
    };
    document.addEventListener('keydown', keyHandler);
    document.addEventListener('click', clickHandler);
    return () => {
      clearInterval(interval);
      document.removeEventListener('keydown', keyHandler);
      document.removeEventListener('click', clickHandler);
      for (const timer of timers.current) clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    if (
      navigation.startsWith('category:') &&
      !library.categories.some((item) => `category:${item.id}` === navigation)
    )
      setNavigation('all');
    if (logId && !library.projects.some((item) => item.id === logId)) setLogId(null);
  }, [library, navigation, logId]);

  /** 用请求身份保护状态，后发的停止或重启不会被旧启动请求清理。 */
  async function perform(key, task, success, options = {}) {
    if (pendingRef.current.has(key) && !options.replace) return;
    const request = { action: options.action || true };
    pendingRef.current.set(key, request);
    setPending((current) => ({ ...current, [key]: request.action }));
    try {
      const result = await task();
      if (success && pendingRef.current.get(key) === request) notify(success, 'success');
      return result;
    } catch (error) {
      const cancelled = error.code === 'ABORT_ERR' || /已取消启动操作/.test(error.message);
      if (pendingRef.current.get(key) === request && !cancelled && !options.rethrow)
        notify(error.message, 'error');
      if (options.rethrow) throw error;
      return undefined;
    } finally {
      if (pendingRef.current.get(key) === request) {
        pendingRef.current.delete(key);
        setPending((current) => {
          const copy = { ...current };
          delete copy[key];
          return copy;
        });
      }
    }
  }
  function operate(id, method) {
    setMenuId(null);
    if (method === 'startProject' || method === 'restartProject') setLogId(id);
    if (!['startProject', 'stopProject', 'restartProject'].includes(method))
      return perform(`${method}:${id}`, () => bridge[method](id));
    const previous = pendingRef.current.get(id)?.action;
    const replace =
      (method === 'stopProject' && ['startProject', 'restartProject'].includes(previous)) ||
      (method === 'restartProject' && previous === 'startProject');
    return perform(id, () => bridge[method](id), '', { action: method, replace });
  }
  function startWithPort(id, port, serviceId) {
    return perform(id, () => bridge.releasePortAndStart(id, port, serviceId), '', {
      action: 'startProject',
      rethrow: true,
    });
  }
  function favorite(project) {
    perform(`favorite:${project.id}`, () => bridge.setFavorite(project.id, !project.favorite));
  }
  function setSetting(key, value) {
    const previous = library.settings[key];
    setLibrary((current) => ({ ...current, settings: { ...current.settings, [key]: value } }));
    bridge.saveSettings({ [key]: value }).catch((error) => {
      setLibrary((current) => ({ ...current, settings: { ...current.settings, [key]: previous } }));
      notify(error.message, 'error');
    });
  }
  function remove(project) {
    setMenuId(null);
    setConfirmation({
      title: `移除「${project.name}」？`,
      message: '只会从项目库移除这条记录，电脑上的项目文件不会被删除。',
      button: '移除项目',
      action: () => bridge.removeProject(project.id),
    });
  }
  async function confirmAction() {
    await perform('confirm', async () => {
      await confirmation.action();
      setConfirmation(null);
    });
  }
  const projects = library.projects;
  const runningCount = projects.filter((project) => runtimeActive(runtimes[project.id])).length;
  const favoriteCount = projects.filter((project) => project.favorite).length;
  const recentCount = projects.filter((project) => project.lastStartedAt).length;
  const technologies = [...new Set(projects.map((project) => project.technology))].sort();
  const selectedCategory = library.categories.find(
    (category) => `category:${category.id}` === navigation,
  );
  const pageTitle =
    selectedCategory?.name ||
    {
      all: '全部项目',
      running: '正在运行',
      favorite: '我的收藏',
      recent: '最近启动',
      uncategorized: '未分类',
    }[navigation] ||
    '全部项目';
  const query = deferredSearch.trim().toLowerCase();
  const filtered = projects
    .filter((project) => {
      const runtime = runtimes[project.id] || idle;
      const status = runtime.status;
      if (navigation === 'running' && !runtimeActive(runtime)) return false;
      if (navigation === 'favorite' && !project.favorite) return false;
      if (navigation === 'recent' && !project.lastStartedAt) return false;
      if (navigation === 'uncategorized' && project.categoryId) return false;
      if (selectedCategory && project.categoryId !== selectedCategory.id) return false;
      if (techFilter !== 'all' && project.technology !== techFilter) return false;
      if (statusFilter === 'running' && !runtimeActive(runtime)) return false;
      if (statusFilter === 'stopped' && status !== 'stopped') return false;
      if (statusFilter === 'error' && status !== 'error') return false;
      return (
        !query ||
        [
          project.name,
          project.path,
          project.description,
          project.technology,
          ...(project.tags || []),
        ]
          .join(' ')
          .toLowerCase()
          .includes(query)
      );
    })
    .sort((a, b) => {
      if (library.settings.sort === 'name') return a.name.localeCompare(b.name, 'zh-CN');
      const field =
        navigation === 'recent' || library.settings.sort === 'started'
          ? 'lastStartedAt'
          : 'updatedAt';
      return (new Date(b[field] || 0).getTime() || 0) - (new Date(a[field] || 0).getTime() || 0);
    });
  const selectedLogProject = projects.find((project) => project.id === logId);
  const hasFilters = Boolean(
    search || techFilter !== 'all' || statusFilter !== 'all' || navigation !== 'all',
  );
  const navItems = [
    { id: 'all', label: '全部项目', icon: LayoutGrid, count: projects.length },
    { id: 'running', label: '正在运行', icon: Activity, count: runningCount },
    { id: 'favorite', label: '我的收藏', icon: Star, count: favoriteCount },
    { id: 'recent', label: '最近启动', icon: Clock3, count: recentCount },
  ];
  const clearFilters = () => {
    setSearch('');
    setTechFilter('all');
    setStatusFilter('all');
    setNavigation('all');
  };

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            D<span>›</span>
          </div>
          <div>
            <strong>项目坞</strong>
            <small>DevDock</small>
          </div>
          <span className="brand-version">{library.appVersion || '1.1'}</span>
        </div>
        <div className="workspace-tag">
          <span className="workspace-avatar">
            <HardDrive size={16} />
          </span>
          <div>
            <strong>我的工作空间</strong>
            <span>本地项目管理</span>
          </div>
          <ChevronDown size={14} />
        </div>
        <div className="nav-heading">工作台</div>
        <nav aria-label="项目视图">
          {navItems.map(({ id, label, icon: Icon, count }) => (
            <button
              key={id}
              className={`nav-item ${navigation === id ? 'active' : ''}`}
              onClick={() => setNavigation(id)}
              aria-current={navigation === id ? 'page' : undefined}
            >
              <Icon size={18} />
              <span>{label}</span>
              <b>{count}</b>
            </button>
          ))}
        </nav>
        <div className="nav-heading category-heading">
          <span>项目分类</span>
          <button
            className="icon-button"
            title="管理分类"
            aria-label="管理分类"
            onClick={() => setModal({ type: 'categories' })}
          >
            <Plus size={16} />
          </button>
        </div>
        <nav aria-label="项目分类">
          {library.categories.map((category) => (
            <button
              key={category.id}
              className={`nav-item category-nav ${navigation === `category:${category.id}` ? 'active' : ''}`}
              onClick={() => setNavigation(`category:${category.id}`)}
            >
              <span className="category-dot" style={{ background: category.color }} />
              <span>{category.name}</span>
              <b>{projects.filter((project) => project.categoryId === category.id).length}</b>
            </button>
          ))}
          <button
            className={`nav-item category-nav ${navigation === 'uncategorized' ? 'active' : ''}`}
            onClick={() => setNavigation('uncategorized')}
          >
            <span className="category-dot uncategorized" />
            <span>未分类</span>
            <b>{projects.filter((project) => !project.categoryId).length}</b>
          </button>
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-tip">
            <Rocket size={22} />
            <strong>让灵感，随时起航</strong>
            <p>不用再翻文件夹，也不用记住每一条启动命令。</p>
            <button onClick={() => setModal({ type: 'project' })}>
              导入你的项目 <ArrowUpRight size={14} />
            </button>
          </div>
          <button className="nav-item settings-nav" onClick={() => setModal({ type: 'settings' })}>
            <Settings2 size={18} />
            <span>设置与数据</span>
          </button>
          <div className="local-status">
            <span className="online-dot" />
            <span>{library.desktop === false ? '浏览器预览模式' : '本地存储 · 数据属于你'}</span>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <span>工作空间</span>
            <ChevronRight size={14} />
            <strong>{pageTitle}</strong>
          </div>
          <div className="topbar-right">
            <span className="topbar-running">
              <span className={`online-dot ${runningCount ? '' : 'gray'}`} />
              {runningCount ? `${runningCount} 个项目正在运行` : '准备好开始工作了'}{' '}
            </span>
            <button
              className="icon-button"
              title="刷新项目库"
              aria-label="刷新项目库"
              onClick={reload}
            >
              <RefreshCw size={17} />
            </button>
            <button
              className="icon-button"
              title="使用帮助"
              aria-label="使用帮助"
              onClick={() => setModal({ type: 'help' })}
            >
              <CircleHelp size={18} />
            </button>
            <div className="user-avatar">ME</div>
          </div>
        </header>
        <main className="main-content">
          {library.desktop === false && (
            <div className="notice preview-notice">
              <InfoIcon />
              <span>当前是浏览器预览。选择本地目录和启动项目，请使用 Electron 桌面版。</span>
            </div>
          )}
          {loadError && (
            <div className="notice red" role="alert">
              <AlertCircle size={17} />
              <span>{loadError}</span>
              <button className="text-button" onClick={reload}>
                重新加载
              </button>
            </div>
          )}
          <section className="hero">
            <div>
              <span className="eyebrow">
                <span className="tiny-square" /> YOUR LOCAL WORKSPACE
              </span>
              <h1>
                每个项目，都有自己的位置<span>。</span>
              </h1>
              <p>整理你的开发项目，从想法到运行，只需轻轻一点。</p>
            </div>
            <button
              className="button primary import-button"
              onClick={() => setModal({ type: 'project' })}
            >
              <Plus size={18} />
              导入项目
            </button>
          </section>
          <section className="metrics" aria-label="项目统计">
            <Metric
              icon={Layers3}
              label="项目总数"
              value={projects.length}
              detail="所有本地项目"
              tone="orange"
            />
            <Metric
              icon={Activity}
              label="正在运行"
              value={runningCount}
              detail="随时查看运行日志"
              tone="green"
            />
            <Metric
              icon={Star}
              label="我的收藏"
              value={favoriteCount}
              detail="常用项目，一触即达"
              tone="yellow"
            />
            <Metric
              icon={Folder}
              label="项目分类"
              value={library.categories.length}
              detail="让工作更有条理"
              tone="purple"
            />
          </section>
          <section className="project-section">
            <div className="section-top">
              <div className="section-title">
                <h2>{pageTitle}</h2>
                <span className="count-badge">{filtered.length}</span>
              </div>
              <div className="section-tools">
                {runningCount > 0 && (
                  <button
                    className="text-button danger"
                    disabled={pending['stop-all']}
                    onClick={() =>
                      setConfirmation({
                        title: '停止所有运行中的项目？',
                        message: `将停止由项目坞启动的 ${runningCount} 个项目及其子进程。`,
                        button: '全部停止',
                        action: () => bridge.stopAll(),
                      })
                    }
                  >
                    <Square size={13} />
                    全部停止
                  </button>
                )}
                <select
                  aria-label="项目排序"
                  className="sort-select"
                  value={library.settings.sort}
                  onChange={(event) => setSetting('sort', event.target.value)}
                >
                  <option value="updated">最近更新</option>
                  <option value="started">最近启动</option>
                  <option value="name">名称排序</option>
                </select>
              </div>
            </div>
            <div className="toolbar">
              <div className="search-box">
                <Search size={18} />
                <input
                  aria-label="搜索项目"
                  ref={searchInput}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索项目名称、技术栈或路径…"
                />
                {search ? (
                  <button
                    className="icon-button"
                    title="清空搜索"
                    aria-label="清空搜索"
                    onClick={() => setSearch('')}
                  >
                    <X size={15} />
                  </button>
                ) : (
                  <kbd>Ctrl K</kbd>
                )}
              </div>
              <select
                aria-label="技术栈筛选"
                value={techFilter}
                onChange={(event) => setTechFilter(event.target.value)}
              >
                <option value="all">全部技术栈</option>
                {technologies.map((technology) => (
                  <option key={technology} value={technology}>
                    {technology}
                  </option>
                ))}
              </select>
              <select
                aria-label="运行状态筛选"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value)}
              >
                <option value="all">全部状态</option>
                <option value="running">运行中</option>
                <option value="stopped">未运行</option>
                <option value="error">启动异常</option>
              </select>
              <div className="view-switch" role="group" aria-label="项目显示方式">
                <button
                  className={library.settings.view === 'grid' ? 'selected' : ''}
                  title="卡片视图"
                  aria-label="卡片视图"
                  aria-pressed={library.settings.view === 'grid'}
                  onClick={() => setSetting('view', 'grid')}
                >
                  <Grid2X2 size={18} />
                </button>
                <button
                  className={library.settings.view === 'list' ? 'selected' : ''}
                  title="列表视图"
                  aria-label="列表视图"
                  aria-pressed={library.settings.view === 'list'}
                  onClick={() => setSetting('view', 'list')}
                >
                  <List size={20} />
                </button>
              </div>
            </div>
            {loading ? (
              <div className="project-grid">
                {[0, 1, 2].map((item) => (
                  <div className="skeleton-card" key={item} />
                ))}
              </div>
            ) : filtered.length ? (
              library.settings.view === 'list' ? (
                <div className="project-list">
                  <div className="list-heading">
                    <span>项目</span>
                    <span>分类</span>
                    <span>状态</span>
                    <span>最近启动</span>
                    <span>操作</span>
                  </div>
                  {filtered.map((project) => {
                    const runtime = runtimes[project.id] || idle;
                    const category = library.categories.find(
                      (item) => item.id === project.categoryId,
                    );
                    const controls = projectControls(runtime, pending[project.id], project);
                    const active = controls.active;
                    return (
                      <article className="project-row" key={project.id}>
                        <div className="row-project">
                          <StackBadge technology={project.technology} small />
                          <div>
                            <div className="row-title">
                              <strong title={project.name}>
                                <button
                                  className="project-title-link"
                                  aria-label={`查看${project.name}详情`}
                                  onClick={() => setModal({ type: 'details', project })}
                                >
                                  {project.name}
                                </button>
                              </strong>
                              {project.favorite && <Star size={12} className="star-filled" />}
                            </div>
                            <span title={project.path}>{project.path}</span>
                          </div>
                        </div>
                        <div className="row-category">
                          <span
                            className="category-dot"
                            style={{ background: category?.color || '#a5acb8' }}
                          />
                          {category?.name || '未分类'}
                        </div>
                        <StatusBadge runtime={runtime} project={project} />
                        <span className="row-time">{relativeTime(project.lastStartedAt)}</span>
                        <div className="row-actions">
                          <button
                            className={`button small ${active ? 'secondary stop' : 'start-button'}`}
                            aria-label={`${controls.starting && !controls.stopping ? '取消启动' : active ? '停止' : '启动'}${project.name}`}
                            disabled={controls.disabled}
                            onClick={() =>
                              operate(project.id, active ? 'stopProject' : 'startProject')
                            }
                          >
                            {controls.stopping ? (
                              <Loader2 size={14} className="spin" />
                            ) : active ? (
                              <Square size={12} />
                            ) : (
                              <Play size={12} />
                            )}
                            {controls.label}
                          </button>
                          <button
                            className="icon-button"
                            aria-label={`查看${project.name}日志`}
                            title="查看日志"
                            onClick={() => setLogId(project.id)}
                          >
                            <TerminalSquare size={17} />
                          </button>
                          {renderMenu(project, runtime)}
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="project-grid">
                  {filtered.map((project) => {
                    const runtime = runtimes[project.id] || idle;
                    const controls = projectControls(runtime, pending[project.id], project);
                    const active = controls.active;
                    const category = library.categories.find(
                      (item) => item.id === project.categoryId,
                    );
                    return (
                      <article
                        className={`project-card ${runtimeActive(runtime) ? 'is-running' : ''}`}
                        key={project.id}
                      >
                        <div className="card-top">
                          <StackBadge technology={project.technology} />
                          <StatusBadge runtime={runtime} project={project} />
                          <button
                            className={`icon-button favorite-button ${project.favorite ? 'favorited' : ''}`}
                            aria-label={`${project.favorite ? '取消收藏' : '收藏'}${project.name}`}
                            title={project.favorite ? '取消收藏' : '收藏项目'}
                            disabled={pending[`favorite:${project.id}`]}
                            onClick={() => favorite(project)}
                          >
                            <Star size={18} />
                          </button>
                        </div>
                        <h3 title={project.name}>
                          <button
                            className="project-title-link"
                            aria-label={`查看${project.name}详情`}
                            onClick={() => setModal({ type: 'details', project })}
                          >
                            {project.name}
                          </button>
                        </h3>
                        <p className="card-description" title={project.description}>
                          {project.description || '暂无用途说明，点击标题查看 README'}
                        </p>
                        <div className="card-tags">
                          <span
                            className="project-category"
                            style={{
                              color: category?.color || '#798494',
                              background: `${category?.color || '#798494'}13`,
                            }}
                          >
                            <span
                              className="category-dot"
                              style={{ background: category?.color || '#798494' }}
                            />
                            {category?.name || '未分类'}
                          </span>
                          {projectServiceList(project).length > 1 && (
                            <span className="chip">
                              前后端 · {projectServiceList(project).length} 个服务
                            </span>
                          )}
                          {(project.tags || []).slice(0, 2).map((tag) => (
                            <span className="chip" key={tag}>
                              {tag}
                            </span>
                          ))}
                        </div>
                        <div className="card-path" title={project.path}>
                          <Folder size={14} />
                          <span>{project.path}</span>
                        </div>
                        <div className="card-command" title={projectCommandSummary(project)}>
                          <ChevronRight size={15} />
                          <code>{projectCommandSummary(project)}</code>
                        </div>
                        <div className="card-actions">
                          <button
                            className={`button ${active ? 'secondary stop' : 'start-button'}`}
                            disabled={controls.disabled}
                            aria-label={`${controls.starting && !controls.stopping ? '取消启动' : active ? '停止' : '启动'}${project.name}`}
                            onClick={() =>
                              operate(project.id, active ? 'stopProject' : 'startProject')
                            }
                          >
                            {controls.stopping ? (
                              <Loader2 size={15} className="spin" />
                            ) : active ? (
                              <Square size={13} />
                            ) : (
                              <Play size={13} fill="currentColor" />
                            )}
                            {controls.label}
                          </button>
                          <button
                            className="button secondary log-button"
                            title="查看日志"
                            aria-label={`查看${project.name}日志`}
                            onClick={() => setLogId(project.id)}
                          >
                            <TerminalSquare size={16} />
                            日志
                          </button>
                          {renderMenu(project, runtime)}
                        </div>
                        <div className="card-footer">
                          <Clock3 size={12} />
                          <span>{relativeTime(project.lastStartedAt)}</span>
                          {runtimeActive(runtime) && runtime.url && (
                            <button
                              onClick={() => operate(project.id, 'openUrl')}
                              title={runtime.url}
                            >
                              打开网页 <ArrowUpRight size={13} />
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                  <button
                    className="add-project-card"
                    onClick={() => setModal({ type: 'project' })}
                  >
                    <span>
                      <Plus size={25} />
                    </span>
                    <strong>下一个项目，在这里</strong>
                    <small>导入文件夹，准备好随时启动</small>
                  </button>
                </div>
              )
            ) : (
              <div className="empty-state">
                <div className="empty-art">
                  <span className="empty-orbit one" />
                  <span className="empty-orbit two" />
                  <div>
                    <FolderPlus size={40} strokeWidth={1.5} />
                  </div>
                  <span className="empty-spark">
                    <Plus size={14} />
                  </span>
                </div>
                <h3>{hasFilters ? '没有找到符合条件的项目' : '给你的项目，一个新家'}</h3>
                <p>
                  {hasFilters
                    ? '试试其他关键词，或清除筛选查看全部项目。'
                    : '选择一个本地文件夹，自动识别启动方式。\n以后打开项目，就不用再找文件夹和敲命令了。'}
                </p>
                <button
                  className={`button ${hasFilters ? 'secondary' : 'primary'}`}
                  onClick={hasFilters ? clearFilters : () => setModal({ type: 'project' })}
                >
                  {hasFilters ? <RefreshCw size={16} /> : <Plus size={17} />}
                  {hasFilters ? '清除筛选' : '导入第一个项目'}
                </button>
                {!hasFilters && (
                  <span className="empty-support">
                    支持 Node.js · Python · Java · Go · Rust · 自定义命令
                  </span>
                )}
              </div>
            )}
          </section>
          <footer className="page-footer">
            <span>
              <TerminalSquare size={14} />
              配置一次，下次一键启动
            </span>
            <span>
              在自己的电脑上，掌控每一个项目 <span className="footer-brand">DevDock</span>
            </span>
          </footer>
        </main>
      </div>
      {modal?.type === 'details' && (
        <ProjectDetailsDialog
          project={projects.find((item) => item.id === modal.project.id) || modal.project}
          runtime={runtimes[modal.project.id] || idle}
          pending={pending[modal.project.id]}
          api={bridge}
          notify={notify}
          onClose={() => setModal(null)}
          onEdit={(project) => setModal({ type: 'project', project })}
          onLogs={() => {
            setLogId(modal.project.id);
            setModal(null);
          }}
          onOperate={(method) => {
            operate(modal.project.id, method);
            setModal(null);
          }}
        />
      )}
      {modal?.type === 'project' && (
        <ProjectDialog
          project={modal.project}
          categoryId={selectedCategory?.id || ''}
          categories={library.categories}
          api={bridge}
          onClose={() => setModal(null)}
          onSaved={() => setModal(null)}
          notify={notify}
        />
      )}
      {modal?.type === 'categories' && (
        <CategoryDialog
          categories={library.categories}
          projects={projects}
          api={bridge}
          onClose={() => setModal(null)}
          notify={notify}
          confirm={setConfirmation}
        />
      )}
      {modal?.type === 'settings' && (
        <SettingsDialog
          api={bridge}
          library={library}
          onClose={() => setModal(null)}
          notify={notify}
        />
      )}
      {modal?.type === 'help' && (
        <Dialog
          title="从文件夹，到一键启动"
          subtitle="三个步骤，把常用项目放到手边。"
          onClose={() => setModal(null)}
          className="help-dialog"
        >
          <div className="help-step">
            <span>1</span>
            <div>
              <h3>选择项目文件夹</h3>
              <p>
                点击“导入项目”，选择含 package.json、pom.xml 等配置的目录。前后端项目可以分别导入。
              </p>
            </div>
          </div>
          <div className="help-step">
            <span>2</span>
            <div>
              <h3>确认启动命令与分类</h3>
              <p>使用识别到的脚本，或填写自定义命令。如果还没有安装依赖，请先在项目中完成安装。</p>
            </div>
          </div>
          <div className="help-step">
            <span>3</span>
            <div>
              <h3>点击启动，开始工作</h3>
              <p>
                启动、停止、重启和查看日志，都可以在项目卡片完成。检测到本地网址后，还能直接打开网页。
              </p>
            </div>
          </div>
          <div className="notice">
            <HardDrive size={17} />
            <p>
              移除项目和删除分类只修改项目库，不会删除磁盘上的源码。退出应用时会提示停止仍在运行的项目。
            </p>
          </div>
          <div className="help-shortcut">
            <Command size={16} />
            <span>快速搜索</span>
            <kbd>Ctrl / ⌘ + K</kbd>
          </div>
        </Dialog>
      )}
      {selectedLogProject && (
        <LogsDrawer
          project={selectedLogProject}
          runtime={runtimes[logId] || idle}
          api={bridge}
          onClose={() => setLogId(null)}
          operate={operate}
          onPorts={(serviceId) =>
            setModal({ type: 'ports', project: selectedLogProject, serviceId })
          }
          pending={pending[logId]}
          notify={notify}
        />
      )}
      {modal?.type === 'ports' && (
        <PortDialog
          project={modal.project}
          initialServiceId={modal.serviceId}
          api={bridge}
          onClose={() => setModal(null)}
          notify={notify}
          startWithPort={startWithPort}
          pending={pending[modal.project.id]}
          onStarted={(id) => {
            setModal(null);
            setLogId(id);
          }}
        />
      )}
      {confirmation && (
        <Dialog
          title={confirmation.title}
          onClose={() => setConfirmation(null)}
          busy={Boolean(pending.confirm)}
          className="confirm-dialog"
          footer={
            <>
              <button
                className="button secondary"
                onClick={() => setConfirmation(null)}
                disabled={pending.confirm}
              >
                取消
              </button>
              <button
                className="button danger-solid"
                disabled={pending.confirm}
                onClick={confirmAction}
              >
                {pending.confirm && <Loader2 size={16} className="spin" />}
                {confirmation.button}
              </button>
            </>
          }
        >
          <p className="confirm-message">{confirmation.message}</p>
        </Dialog>
      )}
      <div className="toast-stack" aria-live="polite">
        {toasts.map((toast) => (
          <div className={`toast ${toast.tone}`} key={toast.id}>
            {toast.tone === 'success' ? <Check size={18} /> : <AlertCircle size={18} />}
            <span>{toast.message}</span>
            <button
              className="icon-button"
              aria-label="关闭通知"
              onClick={() => setToasts((current) => current.filter((item) => item.id !== toast.id))}
            >
              <X size={15} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );

  function renderMenu(project, runtime) {
    const controls = projectControls(runtime, pending[project.id], project);
    const active = controls.active;
    return (
      <div className="project-menu" data-menu="true">
        <button
          className="icon-button more-button"
          title="更多操作"
          aria-label={`${project.name}更多操作`}
          aria-expanded={menuId === project.id}
          onClick={() => setMenuId((current) => (current === project.id ? null : project.id))}
        >
          <MoreHorizontal size={19} />
        </button>
        {menuId === project.id && (
          <div className="dropdown-menu">
            <button
              onClick={() => {
                setMenuId(null);
                setModal({ type: 'details', project });
              }}
            >
              <FileText size={15} />
              项目详情
            </button>
            <button
              disabled={active}
              onClick={() => {
                setMenuId(null);
                setModal({ type: 'project', project });
              }}
            >
              <Pencil size={15} />
              编辑项目{active && <small>先停止</small>}
            </button>
            <button
              disabled={pending[`favorite:${project.id}`]}
              onClick={() => {
                setMenuId(null);
                favorite(project);
              }}
            >
              <Star size={15} />
              {project.favorite ? '取消收藏' : '收藏项目'}
            </button>
            <button
              onClick={() => {
                setMenuId(null);
                setModal({ type: 'ports', project });
              }}
            >
              <Network size={15} />
              端口与进程
            </button>
            <button onClick={() => operate(project.id, 'openFolder')}>
              <FolderOpen size={15} />
              打开文件夹
            </button>
            <button
              disabled={controls.restartDisabled}
              onClick={() => operate(project.id, 'restartProject')}
            >
              <RefreshCw size={15} />
              重新启动
            </button>
            {runtime.url && runtimeActive(runtime) && (
              <button onClick={() => operate(project.id, 'openUrl')}>
                <ExternalLink size={15} />
                打开网页
              </button>
            )}
            <div className="menu-divider" />
            <button className="danger" disabled={active} onClick={() => remove(project)}>
              <Trash2 size={15} />
              移除项目{active && <small>先停止</small>}
            </button>
          </div>
        )}
      </div>
    );
  }
}
function InfoIcon() {
  return <AlertCircle size={17} />;
}
function Metric({ icon: Icon, label, value, detail, tone }) {
  return (
    <article className="metric">
      <div className={`metric-icon ${tone}`}>
        <Icon size={21} />
      </div>
      <div>
        <span className="metric-label">{label}</span>
        <strong className="metric-value">
          {value}
          <small>个</small>
        </strong>
        <span className="metric-detail">{detail}</span>
      </div>
    </article>
  );
}
