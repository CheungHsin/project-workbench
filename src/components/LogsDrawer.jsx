import { useEffect, useRef, useState } from 'react';
import {
  TerminalSquare,
  Trash2,
  Download,
  Play,
  Square,
  RotateCw,
  ExternalLink,
  Loader2,
  Network,
  AlertCircle,
} from 'lucide-react';
import Dialog from './Dialog.jsx';
import {
  projectControls,
  projectServiceList,
  runtimeActive,
  runtimeStatus,
  STATUS,
} from '../api.js';
import { findPortConflict } from '../../electron/core/port-conflict.js';

/** 合并各服务日志，按稳定服务 ID 筛选；重试一个服务时保留其他服务的日志。 */
export default function LogsDrawer({
  project,
  runtime,
  api,
  onClose,
  operate,
  pending,
  notify,
  onPorts,
}) {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [follow, setFollow] = useState(true);
  const [selectedService, setSelectedService] = useState('all');
  const viewport = useRef(null);
  const services = projectServiceList(project);
  const multiple = services.length > 1;
  const serviceRows = services.map((service) => ({
    ...service,
    state:
      runtime.services?.find((item) => item.id === service.id) ||
      (service.id === 'main' && !runtime.services?.length ? runtime : { status: 'stopped' }),
  }));
  const visibleEntries =
    selectedService === 'all'
      ? entries
      : entries.filter((entry) => (entry.serviceId || 'main') === selectedService);
  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    let reset = false;
    const invalidatedServices = new Set();
    setEntries([]);
    setSelectedService('all');
    setLoading(true);
    const merge = (items) =>
      setEntries((current) =>
        [
          ...new Map(
            [...current, ...items].map((item) => [`${item.serviceId || 'main'}:${item.id}`, item]),
          ).values(),
        ]
          .sort(
            (left, right) =>
              left.id - right.id || Date.parse(left.timestamp) - Date.parse(right.timestamp),
          )
          .slice(-800),
      );
    const clear = (serviceId) => {
      if (serviceId) {
        invalidatedServices.add(serviceId);
        setEntries((current) =>
          current.filter((entry) => (entry.serviceId || 'main') !== serviceId),
        );
      } else {
        generation++;
        reset = true;
        setEntries([]);
      }
    };
    const unsubscribe = api.onEvent((event) => {
      if (event.projectId !== project.id) return;
      if (event.type === 'log') merge([event.entry]);
      if (event.type === 'logs-cleared') clear(event.serviceId);
      if (event.type === 'service-starting') clear(event.serviceId);
      if (
        event.type === 'runtime' &&
        event.runtime.status === 'starting' &&
        !event.runtime.services?.length
      )
        clear();
    });
    const initialGeneration = generation;
    api
      .getLogs(project.id)
      .then((logs) => {
        if (!cancelled && generation === initialGeneration && !reset)
          merge(logs.filter((entry) => !invalidatedServices.has(entry.serviceId || 'main')));
      })
      .catch((error) => {
        if (!cancelled) notify(error.message, 'error');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [project.id, api, notify]);
  useEffect(() => {
    if (follow && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [entries, selectedService, follow]);
  /** 导出当前筛选范围，保留服务名称以区分并行输出。 */
  function download() {
    const text = visibleEntries
      .map(
        (entry) =>
          `[${entry.timestamp}]${multiple ? ` [${entry.serviceName || services.find((service) => service.id === (entry.serviceId || 'main'))?.name || '主服务'}]` : ''} [${entry.stream}] ${entry.text}`,
      )
      .join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${project.name.replace(/[<>:"/\\|?*]/g, '_')}-logs.txt`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const status = runtimeStatus(runtime);
  const controls = projectControls(runtime, pending, project);
  const active = controls.active;
  const diagnostics = serviceRows.map((service) => {
    const conflict =
      service.state.status === 'error'
        ? findPortConflict(
            [
              ...entries
                .filter((entry) => (entry.serviceId || 'main') === service.id)
                .map((entry) => entry.text),
              service.state.error,
            ].join('\n'),
          )
        : null;
    const configured = Number(service.port);
    const port =
      conflict?.port ||
      (Number.isInteger(configured) && configured >= 1 && configured <= 65535 ? configured : null);
    const message = `端口${port ? ` ${port} ` : ''}已被占用，服务未能启动。`;
    return {
      ...service,
      conflict,
      conflictPort: port,
      errorMessage:
        conflict && !findPortConflict(service.state.error)
          ? message
          : service.state.error || (conflict ? message : ''),
    };
  });
  const relevant =
    selectedService === 'all'
      ? diagnostics
      : diagnostics.filter((service) => service.id === selectedService);
  const conflictService = relevant.find((service) => service.conflict);
  const selected =
    selectedService === 'all'
      ? null
      : serviceRows.find((service) => service.id === selectedService);
  const errors = relevant
    .filter((service) => service.errorMessage)
    .map((service) => `${multiple ? `${service.name}：` : ''}${service.errorMessage}`)
    .join('\n');
  const errorMessage = errors || (selectedService === 'all' ? runtime.error : '') || '';
  const partial =
    serviceRows.some((service) => service.state.status === 'error') && runtimeActive(runtime);
  const canRetry =
    multiple &&
    active &&
    serviceRows.some((service) => service.command?.trim() && !runtimeActive(service.state));
  return (
    <Dialog
      title={project.name}
      subtitle="运行日志"
      onClose={onClose}
      variant="drawer-backdrop"
      className="log-drawer"
    >
      <div className="log-summary">
        <span className={`status ${status.tone}`}>
          <i />
          {status.text}
        </span>
        {!multiple && runtime.pid && <span className="muted mono">PID {runtime.pid}</span>}
        <div className="log-controls">
          <button
            className="button secondary small"
            onClick={() => onPorts(selected?.id || conflictService?.id || 'main')}
          >
            <Network size={14} />
            端口与进程
          </button>
          {runtimeActive(runtime) && runtime.url && (
            <button
              className="icon-button"
              title="打开项目网页"
              aria-label="打开项目网页"
              onClick={() => operate(project.id, 'openUrl')}
            >
              <ExternalLink size={17} />
            </button>
          )}
          {canRetry && (
            <button
              className="button secondary small"
              disabled={Boolean(pending) || controls.starting || controls.stopping}
              onClick={() => operate(project.id, 'startProject')}
            >
              启动未运行服务
            </button>
          )}
          <button
            className="icon-button"
            title="重新启动"
            aria-label="重新启动"
            disabled={controls.restartDisabled}
            onClick={() => operate(project.id, 'restartProject')}
          >
            <RotateCw size={17} />
          </button>
          <button
            className={`button small ${active ? 'secondary' : 'primary'}`}
            disabled={controls.disabled}
            onClick={() => operate(project.id, active ? 'stopProject' : 'startProject')}
          >
            {controls.stopping ? (
              <Loader2 size={14} className="spin" />
            ) : active ? (
              <Square size={13} />
            ) : (
              <Play size={13} />
            )}
            {controls.starting || controls.stopping ? controls.label : active ? '停止' : '启动'}
          </button>
        </div>
      </div>
      {multiple && (
        <div className="log-services" aria-label="服务运行状态">
          {serviceRows.map((service) => {
            const serviceStatus = STATUS[service.state.status] || STATUS.stopped;
            return (
              <div className="log-service-status" key={service.id}>
                <strong>{service.name}</strong>
                <span className={`status ${serviceStatus.tone}`}>
                  <i />
                  {serviceStatus.text}
                </span>
                <small>
                  {service.port ? `端口 ${service.port}` : '端口自动识别'}
                  {service.state.pid ? ` · PID ${service.state.pid}` : ''}
                </small>
                <button className="button secondary small" onClick={() => onPorts(service.id)}>
                  查看端口
                </button>
              </div>
            );
          })}
        </div>
      )}
      {(controls.starting || controls.stopping || errorMessage) && (
        <div
          className={`log-runtime-notice ${errorMessage && !controls.starting && !controls.stopping ? 'error' : ''}`}
          role="status"
        >
          {controls.stopping
            ? '正在停止项目及其所有服务，请稍候。'
            : controls.starting
              ? '启动中，可随时取消启动或重新启动。关闭日志不会停止项目。'
              : `${partial ? '部分服务启动失败，仍在运行的服务会继续运行。\n' : ''}${errorMessage}`}
        </div>
      )}
      {(selected ? [selected] : multiple ? serviceRows : [serviceRows[0]]).map((service) => (
        <div className="log-command" key={service.id}>
          <TerminalSquare size={15} />
          <code>
            {multiple ? `${service.name}：` : ''}
            {service.command || '尚未配置启动命令'}
          </code>
        </div>
      ))}
      {conflictService && (
        <div className="port-error-notice" role="alert">
          <AlertCircle size={15} />
          <span>
            {multiple ? `${conflictService.name}：` : ''}
            {conflictService.conflictPort
              ? `端口 ${conflictService.conflictPort} 已被占用。`
              : '端口已被占用。'}
            请检查占用进程，或修改该服务实际使用的端口后重试。
          </span>
          <button onClick={() => onPorts(conflictService.id)}>查看占用进程</button>
        </div>
      )}
      <div className="log-toolbar">
        <label className="checkbox-field">
          <input
            type="checkbox"
            checked={follow}
            onChange={(event) => setFollow(event.target.checked)}
          />
          <span>跟随最新日志</span>
        </label>
        {multiple && (
          <label className="log-service-filter">
            <span>日志服务</span>
            <select
              aria-label="日志服务"
              value={selectedService}
              onChange={(event) => setSelectedService(event.target.value)}
            >
              <option value="all">全部服务</option>
              {services.map((service) => (
                <option value={service.id} key={service.id}>
                  {service.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <div>
          <button
            className="icon-button"
            aria-label="导出日志"
            title="导出当前服务日志"
            onClick={download}
            disabled={!visibleEntries.length}
          >
            <Download size={16} />
          </button>
          <button
            className="icon-button"
            aria-label="清空日志"
            title={multiple ? '清空全部服务日志' : '清空日志'}
            onClick={() =>
              api.clearLogs(project.id).catch((error) => notify(error.message, 'error'))
            }
            disabled={!entries.length}
          >
            <Trash2 size={16} />
          </button>
        </div>
      </div>
      <div
        className="log-viewport"
        ref={viewport}
        role="log"
        aria-label={`${project.name}运行日志`}
      >
        <div className="log-inner">
          {loading && (
            <div className="log-empty">
              <Loader2 size={24} className="spin" />
              <p>读取日志…</p>
            </div>
          )}
          {!loading && !visibleEntries.length && (
            <div className="log-empty">
              <TerminalSquare size={32} />
              <p>{entries.length ? '这个服务暂无日志' : '日志将在项目启动后显示'}</p>
              <small>标准输出和错误信息都会记录在这里</small>
            </div>
          )}
          {visibleEntries.map((entry) => (
            <div
              className={`log-line ${entry.stream}`}
              key={`${entry.serviceId || 'main'}:${entry.id}`}
            >
              <time>
                {new Date(entry.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}
              </time>
              <pre>
                {multiple && (
                  <span className="log-service-prefix">
                    [
                    {entry.serviceName ||
                      services.find((service) => service.id === (entry.serviceId || 'main'))
                        ?.name ||
                      '主服务'}
                    ]{' '}
                  </span>
                )}
                {entry.text}
              </pre>
            </div>
          ))}
        </div>
      </div>
      <div className="log-bottom">
        <span>保留最近 800 行 · 日志不写入磁盘</span>
        {(selected?.state.exitCode ?? (!multiple ? runtime.exitCode : null)) != null && (
          <span>退出码 {selected?.state.exitCode ?? runtime.exitCode}</span>
        )}
      </div>
    </Dialog>
  );
}
