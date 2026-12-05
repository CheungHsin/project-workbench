import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  FileText,
  FolderOpen,
  Loader2,
  Pencil,
  Play,
  RefreshCw,
  Square,
  TerminalSquare,
} from 'lucide-react';
import Dialog from './Dialog.jsx';
import ProjectConfigPanel from './ProjectConfigPanel.jsx';
import { projectControls, projectServiceList, runtimeStatus, STATUS } from '../api.js';

/** 按需读取项目说明与脚本，文档作为文本展示，配置由用户明确保存。 */
export default function ProjectDetailsDialog({
  project,
  runtime,
  pending,
  api,
  onClose,
  onEdit,
  onLogs,
  onOperate,
  notify,
}) {
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('overview');
  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const leaveGuard = useRef(null);
  const registerLeaveGuard = useCallback((guard) => {
    leaveGuard.current = guard;
  }, []);
  function withLeave(action) {
    if (saving || configSaving) return;
    if (leaveGuard.current) leaveGuard.current(action);
    else action();
  }
  const mounted = useRef(false);
  const prefix = useId();
  useEffect(() => {
    let cancelled = false;
    mounted.current = true;
    setLoading(true);
    setError('');
    api
      .getProjectInfo(project.id)
      .then((result) => {
        if (!cancelled) setInfo(result);
      })
      .catch((failure) => {
        if (!cancelled) setError(failure.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, [api, project.id, refresh]);
  const controls = projectControls(runtime, pending, project);
  const status = runtimeStatus(runtime);
  const services = projectServiceList(project);
  const tabs = [
    { id: 'overview', label: '项目概览' },
    { id: 'readme', label: 'README' },
    { id: 'commands', label: '常用命令' },
    { id: 'config', label: '环境与配置' },
  ];
  async function adoptDescription() {
    if (!info?.description || saving) return;
    setSaving(true);
    setError('');
    try {
      await api.saveProject({ ...project, description: info.description });
      if (mounted.current) notify('项目介绍已更新', 'success');
    } catch (failure) {
      if (mounted.current) setError(failure.message);
    } finally {
      if (mounted.current) setSaving(false);
    }
  }
  function changeTab(event, index) {
    const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!offset && !['Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (index + offset + tabs.length) % tabs.length;
    const buttons = event.currentTarget.parentElement.querySelectorAll('button');
    withLeave(() => {
      setTab(tabs[next].id);
      buttons[next].focus();
    });
  }
  return (
    <Dialog
      title={project.name}
      subtitle="项目详情"
      className="project-details-dialog"
      onClose={() => withLeave(onClose)}
      busy={saving || configSaving}
      footer={
        <>
          <button
            className="button secondary"
            onClick={() => withLeave(() => onEdit(project))}
            disabled={controls.active || saving || configSaving}
            title={controls.active ? '先停止项目再编辑配置' : '编辑项目配置'}
          >
            <Pencil size={15} />
            编辑项目
          </button>
          <button
            className="button secondary"
            onClick={() => withLeave(onLogs)}
            disabled={saving || configSaving}
          >
            <TerminalSquare size={15} />
            查看日志
          </button>
          <button
            className={`button ${controls.active ? 'secondary' : 'primary'}`}
            onClick={() =>
              withLeave(() => onOperate(controls.active ? 'stopProject' : 'startProject'))
            }
            disabled={controls.disabled || saving || configSaving}
          >
            {controls.stopping ? (
              <Loader2 size={15} className="spin" />
            ) : controls.active ? (
              <Square size={13} />
            ) : (
              <Play size={14} />
            )}
            {controls.label}
          </button>
        </>
      }
    >
      <div className="project-details-tabs">
        <div className="project-details-tablist" role="tablist" aria-label="项目详情内容">
          {tabs.map((item, index) => (
            <button
              key={item.id}
              id={`${prefix}-${item.id}-tab`}
              role="tab"
              aria-controls={`${prefix}-panel`}
              aria-selected={tab === item.id}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => withLeave(() => setTab(item.id))}
              disabled={saving || configSaving}
              onKeyDown={(event) => changeTab(event, index)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <button
          className="icon-button"
          aria-label="刷新项目资料"
          title="重新读取本地项目资料"
          onClick={() => setRefresh((value) => value + 1)}
          disabled={loading || saving || configSaving}
        >
          <RefreshCw size={16} className={loading ? 'spin' : ''} />
        </button>
      </div>
      {error && tab !== 'config' && (
        <div className="notice red details-error" role="alert">
          <AlertCircle size={17} />
          <span>{error}</span>
        </div>
      )}
      <div
        id={`${prefix}-panel`}
        role="tabpanel"
        aria-labelledby={`${prefix}-${tab}-tab`}
        tabIndex={0}
        className="project-details-panel"
      >
        {loading && tab !== 'config' && (
          <div className="details-loading" role="status">
            <Loader2 size={20} className="spin" />
            正在读取项目资料…
          </div>
        )}
        {tab === 'overview' && (
          <>
            <div className="details-heading">
              <FileText size={19} />
              <h3>这个项目做什么</h3>
              <span className={`status ${status.tone}`}>
                <i />
                {status.text}
              </span>
            </div>
            {info?.title && info.title !== project.name && (
              <p className="details-document-title">{info.title}</p>
            )}
            <p className="details-description">
              {project.description ||
                '还没有用途说明，可以采用下方识别到的介绍，或编辑项目自行填写。'}
            </p>
            {info?.description && info.description !== project.description && (
              <div className="details-suggestion">
                <span>来自 {info.descriptionSource || '项目文件'} 的介绍</span>
                <p>{info.description}</p>
                <button
                  className="button secondary small"
                  onClick={adoptDescription}
                  disabled={controls.active || saving}
                  title={controls.active ? '先停止项目再修改介绍' : '保存此介绍到项目卡片'}
                >
                  {saving && <Loader2 size={14} className="spin" />}采用项目介绍
                </button>
                {project.description && <small>采用后会替换当前用途说明。</small>}
              </div>
            )}
            <dl className="details-facts">
              <div>
                <dt>运行目录</dt>
                <dd>
                  <code>{project.path}</code>
                  <button
                    className="icon-button"
                    aria-label="打开项目目录"
                    title="打开项目目录"
                    onClick={() =>
                      api
                        .openFolder(project.id)
                        .catch((failure) => notify(failure.message, 'error'))
                    }
                  >
                    <FolderOpen size={16} />
                  </button>
                </dd>
              </div>
              <div>
                <dt>技术栈</dt>
                <dd>
                  {info?.technology || project.technology || '自定义'}
                  {info?.version && <span className="chip">v{info.version}</span>}
                </dd>
              </div>
              <div>
                <dt>包管理器</dt>
                <dd>{info?.packageManager || project.packageManager || '未识别'}</dd>
              </div>
              <div>
                <dt>启动命令</dt>
                <dd>
                  <code>{project.command || '尚未配置'}</code>
                </dd>
              </div>
              <div>
                <dt>服务端口</dt>
                <dd>{project.port || '自动识别'}</dd>
              </div>
            </dl>
            {services.length > 1 && (
              <section className="details-services" aria-label="一并启动的服务">
                <h3>一并启动的服务</h3>
                {services.map((service) => {
                  const state = runtime.services?.find((item) => item.id === service.id);
                  const stateLabel = STATUS[state?.status] || STATUS.stopped;
                  return (
                    <div key={service.id}>
                      <h4>
                        {service.name}{' '}
                        <span className={`status ${stateLabel.tone}`}>
                          <i />
                          {stateLabel.text}
                        </span>
                      </h4>
                      <dl className="details-facts">
                        <div>
                          <dt>运行目录</dt>
                          <dd>
                            <code>{service.path || '尚未配置'}</code>
                          </dd>
                        </div>
                        <div>
                          <dt>启动命令</dt>
                          <dd>
                            <code>{service.command || '尚未配置'}</code>
                          </dd>
                        </div>
                        <div>
                          <dt>服务端口</dt>
                          <dd>{service.port || '自动识别'}</dd>
                        </div>
                      </dl>
                    </div>
                  );
                })}
              </section>
            )}
            {controls.active && (
              <p className="details-hint">先停止项目，再编辑配置或更换启动命令。</p>
            )}
            {!!info?.warnings?.length && (
              <div className="notice amber">
                <AlertCircle size={17} />
                <div>
                  {info.warnings.map((warning) => (
                    <p key={warning}>{warning}</p>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
        {!loading && !info && error && !['overview', 'config'].includes(tab) && (
          <div className="details-empty">
            <AlertCircle size={30} />
            <p>项目资料读取失败，请点击刷新后重试。</p>
          </div>
        )}
        {tab === 'readme' &&
          !loading &&
          info &&
          (info?.readme ? (
            <>
              <div className="readme-heading">
                <FileText size={17} />
                <strong>{info.readme.name}</strong>
                <span>原文</span>
              </div>
              {info.readme.truncated && (
                <div className="notice amber">文件较大，仅显示前 256 KB 内容。</div>
              )}
              <pre className="project-readme">{info.readme.content}</pre>
            </>
          ) : (
            <div className="details-empty">
              <FileText size={30} />
              <p>项目根目录中没有可读取的 README。</p>
              <small>仍可通过“编辑项目”填写用途说明。</small>
            </div>
          ))}
        {tab === 'commands' && !loading && info && (
          <>
            <p className="details-hint">
              选择命令后会进入配置表单，保存后再启动。命令来自项目配置文件。
            </p>
            {info?.commands?.length ? (
              <div className="details-command-list">
                {info.commands.map((item) => (
                  <article className="details-command" key={`${item.label}:${item.command}`}>
                    <div>
                      <strong>{item.label}</strong>
                      {item.command === project.command && (
                        <span className="chip">当前启动命令</span>
                      )}
                    </div>
                    <code>{item.command}</code>
                    <button
                      className="button secondary small"
                      disabled={controls.active || saving || item.command === project.command}
                      onClick={() => withLeave(() => onEdit({ ...project, command: item.command }))}
                      title={
                        controls.active ? '先停止项目再修改启动命令' : '在编辑表单中确认并保存'
                      }
                    >
                      设为启动命令
                    </button>
                  </article>
                ))}
              </div>
            ) : (
              <div className="details-empty">
                <TerminalSquare size={30} />
                <p>没有识别到可用脚本，可编辑项目填写启动命令。</p>
              </div>
            )}
            {info?.dependencyCommand && (
              <div className="details-install">
                <strong>依赖安装参考</strong>
                <code>{info.dependencyCommand}</code>
              </div>
            )}
          </>
        )}
        <ProjectConfigPanel
          projectId={project.id}
          api={api}
          active={tab === 'config'}
          readOnly={controls.active}
          registerLeaveGuard={registerLeaveGuard}
          onBusyChange={setConfigSaving}
          notify={notify}
        />
      </div>
    </Dialog>
  );
}
