import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Network,
  Play,
  RefreshCw,
  Square,
  TerminalSquare,
} from 'lucide-react';
import Dialog from './Dialog.jsx';
import { projectServiceList, hasProjectCommand } from '../api.js';

/** 查询端口占用者；保留失败前的结果，结束操作由主进程复核并确认。 */
export default function PortDialog({
  project,
  initialServiceId,
  api,
  onClose,
  onStarted,
  notify,
  startWithPort,
  pending,
}) {
  const services = projectServiceList(project);
  const [serviceId, setServiceId] = useState(
    services.some((service) => service.id === initialServiceId) ? initialServiceId : 'main',
  );
  const selectedService = services.find((service) => service.id === serviceId) || services[0];
  const [port, setPort] = useState(selectedService.port || '');
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState('initial');
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const mounted = useRef(false);
  const busyRef = useRef('initial');
  useEffect(() => {
    let cancelled = false;
    mounted.current = true;
    busyRef.current = 'initial';
    setBusy('initial');
    setPort(selectedService.port || '');
    setInfo(null);
    setError('');
    setStale(false);
    api
      .getPortInfo(project.id, undefined, serviceId)
      .then((result) => {
        if (!cancelled) {
          setInfo(result);
          setPort(result.port || '');
        }
      })
      .catch((failure) => {
        if (!cancelled) setError(failure.message);
      })
      .finally(() => {
        if (!cancelled) {
          busyRef.current = '';
          setBusy('');
        }
      });
    return () => {
      cancelled = true;
      mounted.current = false;
    };
  }, [project.id, serviceId, api]);

  /** 关闭弹窗后忽略异步结果；启动仍由项目主界面管理和取消。 */
  async function run(action, task) {
    if (busyRef.current) return;
    busyRef.current = action;
    setBusy(action);
    setError('');
    try {
      await task();
    } catch (failure) {
      if (
        mounted.current &&
        failure.code !== 'ABORT_ERR' &&
        !/已取消启动操作/.test(failure.message)
      ) {
        setError(failure.message);
        setStale(true);
      }
    } finally {
      if (mounted.current) {
        busyRef.current = '';
        setBusy('');
      }
    }
  }
  function inspect() {
    const requestedPort = Number(port);
    return run('inspect', async () => {
      const result = await api.getPortInfo(project.id, requestedPort, serviceId);
      if (mounted.current) {
        setInfo(result);
        setStale(false);
      }
    });
  }
  function terminate(owner) {
    const requestedPort = info.port;
    return run(`terminate:${owner.pid}`, async () => {
      const result = await api.terminatePortOwner(project.id, {
        port: requestedPort,
        pid: owner.pid,
        createdAt: owner.createdAt,
        serviceId,
      });
      if (result.cancelled || !mounted.current) return;
      notify(
        result.alreadyExited ? '该进程已经退出' : `已结束占用进程 PID ${owner.pid}`,
        'success',
      );
      const updated = await api.getPortInfo(project.id, requestedPort, serviceId);
      if (mounted.current) {
        setInfo(updated);
        setStale(false);
      }
    });
  }
  function releaseAndStart() {
    const requestedPort = Number(port);
    return run('start', async () => {
      const result = await startWithPort(project.id, requestedPort, serviceId);
      if (!result || result.cancelled || !mounted.current) return;
      notify(`已处理端口 ${result.port} 的占用并执行启动命令`, 'success');
      onStarted(project.id);
    });
  }
  const validPort = Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535;
  const owners = info?.owners || [];
  return (
    <Dialog
      title="端口与进程"
      subtitle={project.name}
      onClose={onClose}
      busy={busy.startsWith('terminate:')}
      className="port-dialog"
      footer={
        <>
          <span className="footer-note">结束前会核实进程身份并让你确认</span>
          <button
            className="button secondary"
            onClick={busy === 'start' ? () => onStarted(project.id) : onClose}
            disabled={busy.startsWith('terminate:')}
          >
            {busy === 'start' && <TerminalSquare size={15} />}
            {busy === 'start' ? '查看日志' : '关闭'}
          </button>
          <button
            className="button primary"
            onClick={releaseAndStart}
            disabled={
              Boolean(busy) || Boolean(pending) || !validPort || !hasProjectCommand(project)
            }
          >
            {busy === 'start' ? <Loader2 size={15} className="spin" /> : <Play size={14} />}
            {busy === 'start' ? '正在处理…' : '释放端口并启动'}
          </button>
        </>
      }
    >
      <div className="port-explanation">
        <Network size={19} />
        <p>项目关闭后，子进程仍可能占用端口。检查下方的进程和启动命令，再结束占用者。</p>
      </div>
      {services.length > 1 && (
        <label className="field">
          <span>检查的服务</span>
          <select
            aria-label="检查的服务"
            value={serviceId}
            disabled={Boolean(busy)}
            onChange={(event) => setServiceId(event.target.value)}
          >
            {services.map((service) => (
              <option value={service.id} key={service.id}>
                {service.name}
              </option>
            ))}
          </select>
          <small>只处理所选服务端口，随后一并启动未运行的服务。</small>
        </label>
      )}
      <label className="field">
        <span>服务端口</span>
        <div className="input-action">
          <input
            type="number"
            min="1"
            max="65535"
            aria-label="服务端口"
            value={port}
            disabled={Boolean(busy)}
            onChange={(event) => {
              setPort(event.target.value);
              setInfo(null);
              setError('');
              setStale(false);
            }}
            placeholder="例如 3000、5173、8080"
          />
          <button onClick={inspect} disabled={Boolean(busy) || !validPort}>
            {busy === 'inspect' || busy === 'initial' ? (
              <Loader2 size={15} className="spin" />
            ) : (
              <RefreshCw size={15} />
            )}
            检查占用
          </button>
        </div>
        <small>{info?.source || '可以手动修改端口，结束进程不会修改项目的服务端口。'}</small>
      </label>
      {busy === 'initial' && (
        <div className="port-loading" role="status">
          <Loader2 size={22} className="spin" />
          <span>识别端口并查询占用进程…</span>
        </div>
      )}
      {busy === 'start' && (
        <div className="notice port-progress" role="status">
          <Loader2 size={17} className="spin" />
          <p>
            正在确认并处理端口占用，随后执行启动。可点击“查看日志”查看进度或取消启动；关闭此窗口不会停止项目。
          </p>
        </div>
      )}
      {error && (
        <div className="notice red port-action-error" role="alert">
          <AlertCircle size={18} />
          <div>
            <strong>操作未完成</strong>
            <pre>{error}</pre>
            <p>
              可以重新检查占用后重试。{info && '下方保留上次查询结果，实际状态以重新检查为准。'}
            </p>
          </div>
        </div>
      )}
      {info?.port && (
        <div className={`port-result-heading ${owners.length ? 'occupied' : 'free'}`}>
          {owners.length ? <AlertCircle size={17} /> : <CheckCircle2 size={17} />}
          <strong>
            {owners.length
              ? `端口 ${info.port} 被 ${owners.length} 个进程占用`
              : `端口 ${info.port} 未发现监听进程`}
            {stale && '（上次查询）'}
          </strong>
        </div>
      )}
      {info && !info.port && (
        <div className="notice amber">
          <AlertCircle size={17} />
          <p>
            无法自动识别这个项目的端口，请填写实际使用的端口后检查。也可以在“编辑项目”中保存服务端口。
          </p>
        </div>
      )}
      <div className="port-owner-list">
        {owners.map((owner) => (
          <article className="port-owner" key={owner.pid}>
            <div className="port-owner-top">
              <span className="port-owner-icon">
                <Activity size={18} />
              </span>
              <div>
                <strong>{owner.name || '未知进程'}</strong>
                <span className="mono">PID {owner.pid}</span>
              </div>
              <span className="chip">
                {owner.managedProjectName ? `项目坞：${owner.managedProjectName}` : '本机占用进程'}
              </span>
            </div>
            {owner.executablePath && (
              <div className="port-detail">
                <span>程序路径</span>
                <code>{owner.executablePath}</code>
              </div>
            )}
            <div className="port-detail">
              <span>启动命令</span>
              <code>{owner.commandLine || '系统未提供命令信息'}</code>
            </div>
            <div className="port-detail">
              <span>监听地址</span>
              <code>{owner.addresses?.join('、') || '系统未提供地址信息'}</code>
            </div>
            <div className="port-owner-bottom">
              <span>
                {owner.protected
                  ? '系统或项目坞自身进程，不能在这里结束'
                  : !owner.createdAt
                    ? '无法验证创建时间，不能结束'
                    : '只结束这个 PID 及它的子进程'}
              </span>
              <button
                className="button secondary danger small"
                disabled={Boolean(busy) || !owner.canTerminate}
                onClick={() => terminate(owner)}
              >
                {busy === `terminate:${owner.pid}` ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Square size={12} />
                )}
                结束占用进程
              </button>
            </div>
          </article>
        ))}
      </div>
    </Dialog>
  );
}
