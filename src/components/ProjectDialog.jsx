import { useState } from 'react';
import {
  FolderOpen,
  ScanLine,
  Loader2,
  Sparkles,
  TerminalSquare,
  Info,
  ChevronDown,
  Layers,
} from 'lucide-react';
import Dialog from './Dialog.jsx';

/** 编辑项目配置；目录识别只填充建议，由用户保存后才纳入项目库。 */
export default function ProjectDialog({
  project,
  categories,
  categoryId = '',
  api,
  onClose,
  onSaved,
  notify,
}) {
  const [form, setForm] = useState(() => ({
    name: '',
    path: '',
    command: '',
    description: '',
    categoryId,
    technology: '自定义',
    packageManager: '',
    tags: [],
    autoOpen: false,
    ...project,
    launchMode: project?.launchMode || (project?.services?.length ? 'fullstack' : 'single'),
    serviceName: project?.serviceName || '主服务',
    services: project?.services || [],
  }));
  const [source, setSource] = useState(null);
  const [detected, setDetected] = useState(null);
  const [tagText, setTagText] = useState(project?.tags?.join('，') || '');
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState('');
  const [frontScanning, setFrontScanning] = useState(false);
  const [frontDetected, setFrontDetected] = useState(null);
  const fullstack = form.launchMode === 'fullstack';
  const frontend = form.services[0];
  const locked = busy || scanning || frontScanning;
  const update = (key, value) => setForm((current) => ({ ...current, [key]: value }));

  /** 切换启动方式只更新编辑草稿，隐藏的前端配置会保留。 */
  function changeMode(mode) {
    setError('');
    setForm((current) => ({
      ...current,
      launchMode: mode,
      serviceName: mode === 'fullstack' ? '后端' : current.serviceName,
      services:
        mode === 'fullstack' && !current.services.length
          ? [
              {
                id: crypto.randomUUID(),
                name: '前端',
                path: '',
                command: '',
                port: null,
                technology: '自定义',
              },
            ]
          : current.services,
    }));
  }

  /** 更新前端入口，其他服务的已保存配置保持原样。 */
  function updateFrontend(key, value) {
    setForm((current) => ({
      ...current,
      services: current.services.map((service, index) =>
        index === 0 ? { ...service, [key]: value } : service,
      ),
    }));
  }

  /** 为前端单独选择或识别目录，避免覆盖后端命令和项目信息。 */
  async function scanFrontend(picker) {
    setError('');
    setFrontScanning(true);
    try {
      const result = picker
        ? await api.chooseFolder()
        : await api.detectProject(frontend.path.trim());
      if (!result) return;
      setFrontDetected(result);
      setForm((current) => ({
        ...current,
        services: current.services.map((service, index) =>
          index === 0
            ? {
                ...service,
                name: '前端',
                path: result.path,
                command: service.command?.trim() || result.defaultCommand,
                technology: result.technology,
              }
            : service,
        ),
      }));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setFrontScanning(false);
    }
  }

  function applyDetection(result, preserve = false) {
    setDetected(result);
    setForm((current) => ({
      ...current,
      path: result.path,
      description: current.description?.trim() ? current.description : result.description || '',
      name: preserve ? current.name : result.name,
      command: preserve && current.command ? current.command : result.defaultCommand,
      technology: result.technology,
      packageManager: result.packageManager,
      tags: result.tags,
    }));
    setTagText(result.tags.join('，'));
  }
  async function scan(picker) {
    setError('');
    setScanning(true);
    try {
      const result = picker ? await api.chooseFolder() : await api.detectProject(form.path.trim());
      if (!result) return;
      setSource(result);
      applyDetection(result, Boolean(project));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setScanning(false);
    }
  }
  async function save(event) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const saved = await api.saveProject({
        ...form,
        tags: tagText
          .split(/[,，]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
      });
      onSaved(saved);
      notify(project ? '项目配置已更新' : '项目已加入项目库', 'success');
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }
  const choices = source ? [source, ...(source.subprojects || [])] : [];
  return (
    <Dialog
      title={project ? '编辑项目' : '导入一个新项目'}
      subtitle="选择本地文件夹，配置一次，以后一键启动。"
      onClose={onClose}
      busy={locked}
      className="project-dialog"
      footer={
        <>
          <span className="footer-note">
            <Info size={14} /> 保存配置不会启动项目
          </span>
          <button className="button secondary" onClick={onClose} disabled={locked}>
            取消
          </button>
          <button
            className="button primary"
            type="submit"
            form="project-form"
            disabled={locked || !form.path.trim() || !form.name.trim()}
          >
            {busy && <Loader2 size={16} className="spin" />}
            {project ? '保存修改' : '加入项目库'}
          </button>
        </>
      }
    >
      <form id="project-form" onSubmit={save}>
        <div className="launch-mode-selector" role="group" aria-label="项目启动方式">
          <button
            type="button"
            className={!fullstack ? 'selected' : ''}
            aria-pressed={!fullstack}
            onClick={() => changeMode('single')}
            disabled={locked}
          >
            <TerminalSquare size={16} /> 单项目
          </button>
          <button
            type="button"
            className={fullstack ? 'selected' : ''}
            aria-pressed={fullstack}
            onClick={() => changeMode('fullstack')}
            disabled={locked}
          >
            <Layers size={16} /> 前后端项目
          </button>
        </div>
        <p className="launch-mode-hint">
          {fullstack
            ? '分别配置前后端，保存后在项目卡片中一键启动、停止。'
            : '一个运行目录、一条启动命令。'}
        </p>
        <div className="folder-picker">
          <div className="folder-illustration">
            <FolderOpen size={29} />
          </div>
          <div>
            <strong>从项目文件夹开始</strong>
            <p>自动识别技术栈、包管理器和启动脚本</p>
          </div>
          <button
            className="button secondary"
            type="button"
            onClick={() => scan(true)}
            disabled={scanning}
          >
            {scanning ? <Loader2 size={16} className="spin" /> : <FolderOpen size={16} />}选择文件夹
          </button>
        </div>
        <label className="field">
          <span>
            {fullstack ? '后端运行目录' : '运行目录'} <b>*</b>
          </span>
          <div className="input-action">
            <input
              value={form.path}
              onChange={(event) => {
                update('path', event.target.value);
                setDetected(null);
                setSource(null);
              }}
              placeholder="例如 D:\Projects\my-app"
              required
              maxLength={2048}
            />
            <button
              type="button"
              onClick={() => scan(false)}
              disabled={scanning || !form.path.trim()}
              title="重新识别目录"
            >
              {scanning ? <Loader2 size={16} className="spin" /> : <ScanLine size={16} />}识别
            </button>
          </div>
        </label>
        {choices.length > 1 && (
          <label className="field">
            <span>发现了 {choices.length - 1} 个子项目</span>
            <select
              value={form.path}
              onChange={(event) =>
                applyDetection(choices.find((item) => item.path === event.target.value))
              }
            >
              {choices.map((choice, index) => (
                <option key={choice.path} value={choice.path}>
                  {index === 0 ? '当前根目录' : choice.name} · {choice.technology}
                </option>
              ))}
            </select>
          </label>
        )}
        {detected && (
          <div className="detection-bar">
            <Sparkles size={16} />
            <span>
              已识别 <strong>{detected.technology}</strong>
            </span>
            {detected.packageManager && <span className="chip">{detected.packageManager}</span>}
            <span className="muted">{detected.commands.length} 个可用脚本</span>
          </div>
        )}
        <div className="form-grid">
          <label className="field">
            <span>
              项目名称 <b>*</b>
            </span>
            <input
              value={form.name}
              onChange={(event) => update('name', event.target.value)}
              placeholder="给项目起一个容易找到的名字"
              required
              maxLength={80}
            />
          </label>
          <label className="field">
            <span>所属分类</span>
            <select
              value={form.categoryId}
              onChange={(event) => update('categoryId', event.target.value)}
            >
              <option value="">未分类</option>
              {categories.map((category) => (
                <option value={category.id} key={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="field">
          <span>项目描述</span>
          <input
            value={form.description}
            onChange={(event) => update('description', event.target.value)}
            placeholder="这个项目用来做什么？（选填）"
            maxLength={400}
          />
          <small>
            {detected?.description && form.description === detected.description
              ? `介绍来自 ${detected.descriptionSource || '项目文件'}，可修改后保存。`
              : '用途说明会显示在项目卡片中，便于区分不同项目。'}
          </small>
        </label>
        <div className="form-section-title">
          <TerminalSquare size={17} />
          {fullstack ? '后端启动配置' : '启动配置'}
        </div>
        {!!detected?.commands.length && (
          <label className="field">
            <span>选择项目脚本</span>
            <select
              value={
                detected.commands.some((item) => item.command === form.command) ? form.command : ''
              }
              onChange={(event) => update('command', event.target.value)}
            >
              <option value="">自定义启动命令</option>
              {detected.commands.map((item) => (
                <option value={item.command} key={item.command}>
                  {item.label} — {item.command}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>
            {fullstack ? '后端启动命令' : '启动命令'}
            {fullstack && <b> *</b>}
          </span>
          <textarea
            className="command-input"
            required={fullstack}
            value={form.command}
            onChange={(event) => update('command', event.target.value)}
            placeholder="npm run dev / python main.py / 自定义命令"
            rows={2}
            maxLength={4000}
          />
          <small>在运行目录中执行。可以使用 && 组合命令；留空后可稍后配置。</small>
        </label>
        <label className="field">
          <span>{fullstack ? '后端服务端口（选填）' : '服务端口（选填）'}</span>
          <input
            type="number"
            min="1"
            max="65535"
            value={form.port || ''}
            onChange={(event) => update('port', event.target.value)}
            placeholder="留空自动识别，例如 3000、5173、8080"
          />
          <small>用于检查和释放占用端口；不确定可以留空。</small>
        </label>
        {fullstack && frontend && (
          <section className="frontend-service-config" aria-label="前端启动配置">
            <div className="form-section-title">
              <TerminalSquare size={17} />
              前端启动配置
            </div>
            <label className="field">
              <span>
                前端运行目录 <b>*</b>
              </span>
              <div className="input-action">
                <input
                  value={frontend.path}
                  onChange={(event) => {
                    updateFrontend('path', event.target.value);
                    setFrontDetected(null);
                  }}
                  placeholder="选择包含前端 package.json 的文件夹"
                  required
                  maxLength={2048}
                />
                <button
                  type="button"
                  onClick={() => scanFrontend(true)}
                  disabled={locked}
                  title="选择前端文件夹"
                >
                  <FolderOpen size={16} />
                  选择文件夹
                </button>
                <button
                  type="button"
                  onClick={() => scanFrontend(false)}
                  disabled={locked || !frontend.path.trim()}
                  title="识别前端目录"
                >
                  {frontScanning ? <Loader2 size={16} className="spin" /> : <ScanLine size={16} />}
                  识别
                </button>
              </div>
            </label>
            {!!frontDetected?.commands.length && (
              <label className="field">
                <span>选择前端脚本</span>
                <select
                  value={
                    frontDetected.commands.some((item) => item.command === frontend.command)
                      ? frontend.command
                      : ''
                  }
                  onChange={(event) => updateFrontend('command', event.target.value)}
                >
                  <option value="">自定义启动命令</option>
                  {frontDetected.commands.map((item) => (
                    <option value={item.command} key={item.command}>
                      {item.label} — {item.command}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              <span>
                前端启动命令 <b>*</b>
              </span>
              <textarea
                className="command-input"
                value={frontend.command}
                onChange={(event) => updateFrontend('command', event.target.value)}
                placeholder="例如 npm run dev -- --port 5175 --strictPort"
                rows={2}
                maxLength={4000}
                required
              />
              <small>在前端运行目录中执行，与后端独立运行。</small>
            </label>
            <label className="field">
              <span>前端服务端口（选填）</span>
              <input
                type="number"
                min="1"
                max="65535"
                value={frontend.port || ''}
                onChange={(event) => updateFrontend('port', event.target.value)}
                placeholder="例如 5175"
              />
              <small>分别检查前后端的端口，避免占用冲突。</small>
            </label>
          </section>
        )}
        <details className="advanced">
          <summary>
            更多设置 <ChevronDown size={15} />
          </summary>
          <label className="field">
            <span>技术栈名称</span>
            <input
              value={form.technology}
              onChange={(event) => update('technology', event.target.value)}
              placeholder="例如 React、Python、自定义"
              maxLength={40}
            />
          </label>
          <label className="field">
            <span>标签</span>
            <input
              value={tagText}
              onChange={(event) => setTagText(event.target.value)}
              placeholder="用逗号分隔，例如 个人项目，实验"
            />
            <small>最多 8 个标签，每个标签最多 24 个字符</small>
          </label>
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={form.autoOpen}
              onChange={(event) => update('autoOpen', event.target.checked)}
            />
            <span>检测到本地访问地址后，自动打开网页</span>
          </label>
        </details>
        {!!detected?.warnings.length && (
          <div className="notice amber">
            <Info size={16} />
            <div>
              {detected.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
          </div>
        )}
        {error && (
          <div role="alert" className="notice red">
            {error}
          </div>
        )}
      </form>
    </Dialog>
  );
}
