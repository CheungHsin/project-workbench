import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Eye,
  EyeOff,
  FileText,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from 'lucide-react';
import Dialog from './Dialog.jsx';
import { parseEnvFile, serializeEnvFile } from '../utils/env-file.js';

const ENV_TABLE_LIMIT = 500;

/** 文本框会规范化换行，写回前恢复原文件主换行样式与 BOM。 */
function preserveTextStyle(value, original) {
  const crlf = (original.match(/\r\n/g) || []).length;
  const lf = (original.match(/(?<!\r)\n/g) || []).length;
  let result = crlf > lf ? value.replace(/\r?\n/g, '\r\n') : value;
  if (original.startsWith('\uFEFF') && !result.startsWith('\uFEFF')) result = '\uFEFF' + result;
  return result;
}

/** 配置只在选中文件后读取，草稿只存于当前组件，不写入日志或浏览器存储。 */
export default function ProjectConfigPanel({
  projectId,
  api,
  active,
  readOnly,
  registerLeaveGuard,
  onBusyChange,
  notify,
}) {
  const [files, setFiles] = useState([]);
  const [listed, setListed] = useState(false);
  const [listing, setListing] = useState(false);
  const [selected, setSelected] = useState(null);
  const [loadingName, setLoadingName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState([]);
  const [conflict, setConflict] = useState(false);
  const [newName, setNewName] = useState('.env.local');
  const [model, setModel] = useState(null);
  const [entries, setEntries] = useState([]);
  const [raw, setRaw] = useState('');
  const [mode, setMode] = useState('raw');
  const [revealed, setRevealed] = useState(false);
  const [showValues, setShowValues] = useState(false);
  const [leaving, setLeaving] = useState(null);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const savingRef = useRef(false);
  const loadingRef = useRef(false);
  const leaveRef = useRef(null);
  const rowCounter = useRef(0);
  let content = raw;
  let validation = '';
  if (selected?.kind === 'env' && mode === 'table') {
    try {
      content = serializeEnvFile(model, entries);
    } catch (failure) {
      validation = failure.message;
    }
  }
  const dirty = Boolean(
    selected &&
    (validation
      ? JSON.stringify(entries) !== JSON.stringify(model?.entries || [])
      : content !== selected.content),
  );
  const editable = Boolean(selected?.editable) && !readOnly;

  /** 恢复文件快照，保留未修改的注释、空行和引号；复杂 env 交给原文编辑。 */
  function resetEditor(file) {
    const parsed = file.kind === 'env' ? parseEnvFile(file.content) : null;
    setModel(parsed);
    setEntries(parsed?.entries || []);
    setRaw(file.content);
    setMode(
      parsed && !parsed.rawOnly && parsed.entries.length <= ENV_TABLE_LIMIT ? 'table' : 'raw',
    );
    setRevealed(false);
    setShowValues(false);
    setConflict(false);
  }
  leaveRef.current = (action) => {
    if (savingRef.current) return;
    if (dirty) setLeaving({ action });
    else action();
  };
  /** 列表只包含文件元信息，进入页签时不会读取配置正文。 */
  const loadList = useCallback(async () => {
    setListing(true);
    setError('');
    try {
      const result = await api.listProjectConfigs(projectId);
      if (mounted.current) {
        setFiles(result.files);
        setWarnings([
          ...(result.warnings || []),
          ...(result.truncated ? ['配置文件较多，仅显示部分结果。'] : []),
        ]);
        setListed(true);
      }
    } catch (failure) {
      if (mounted.current) {
        setError(failure.message);
        setListed(true);
      }
    } finally {
      if (mounted.current) setListing(false);
    }
  }, [api, projectId]);
  useEffect(() => {
    mounted.current = true;
    registerLeaveGuard((action) => leaveRef.current(action));
    return () => {
      mounted.current = false;
      sequence.current++;
      registerLeaveGuard(null);
      onBusyChange(false);
    };
  }, [registerLeaveGuard, onBusyChange]);
  useEffect(() => {
    if (!dirty && !saving) return;
    const beforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = '请先保存或放弃修改再关闭应用';
      setError(
        savingRef.current
          ? '配置正在保存，请等待保存完成后再关闭应用。'
          : '配置尚未保存，请先保存或点击“放弃修改”再关闭应用。',
      );
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty, saving]);
  useEffect(() => {
    if (active && !listed && !listing) loadList();
  }, [active, listed, listing, loadList]);

  /** 请求序号和卸载标记避免较旧读取覆盖当前文件草稿。 */
  async function readFile(name) {
    if (savingRef.current || loadingRef.current) return;
    loadingRef.current = true;
    const request = ++sequence.current;
    setLoadingName(name);
    setError('');
    try {
      const result = await api.readProjectConfig(projectId, name);
      if (mounted.current && request === sequence.current) {
        setSelected(result);
        resetEditor(result);
      }
    } catch (failure) {
      if (mounted.current && request === sequence.current) setError(failure.message);
    } finally {
      if (mounted.current && request === sequence.current) {
        loadingRef.current = false;
        setLoadingName('');
      }
    }
  }
  function chooseFile(name) {
    leaveRef.current(() => readFile(name));
  }
  function createFile() {
    const name = newName.trim();
    if (!name || /^[\\/]|[:\0]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(name)) {
      setError('请填写项目内的合法配置文件名，例如 .env.local 或 config/app.json');
      return;
    }
    chooseFile(name);
  }
  function updateRow(id, field, value) {
    setEntries((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, [field]: value } : entry)),
    );
  }
  /** 模式切换保留可安全序列化的草稿；不安全变更需明确放弃再查看原文。 */
  function switchMode() {
    if (mode === 'table') {
      if (validation) {
        setError(validation);
        leaveRef.current(() => {
          setRaw(selected.content);
          setMode('raw');
          setRevealed(false);
          setError('');
        });
        return;
      }
      setRaw(content);
      setMode('raw');
      setRevealed(false);
    } else {
      const parsed = parseEnvFile(raw);
      if (parsed.entries.length > ENV_TABLE_LIMIT) {
        setError('变量超过 500 项，请继续使用原文模式，避免大量输入框影响界面响应。');
        return;
      }
      if (parsed.rawOnly) {
        setError('当前内容包含复杂语法，请继续使用原文模式。');
        return;
      }
      setModel(parsed);
      setEntries(parsed.entries);
      setMode('table');
      setShowValues(false);
    }
  }
  /** 携带读取版本保存，冲突时保留草稿；提交期间禁止重复保存和离开。 */
  async function saveFile() {
    if (!selected || !editable || !dirty || savingRef.current || validation) return;
    savingRef.current = true;
    setSaving(true);
    onBusyChange(true);
    setError('');
    try {
      const result = await api.saveProjectConfig(projectId, {
        name: selected.name,
        content,
        revision: selected.revision,
      });
      if (!mounted.current) return;
      setSelected(result);
      resetEditor(result);
      setWarnings(result.warnings || []);
      setFiles((current) => {
        const file = {
          name: result.name,
          kind: result.kind,
          size: result.size,
          editable: result.editable,
        };
        return [...current.filter((item) => item.name !== result.name), file].sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      });
      notify('配置文件已保存，下次启动时由项目读取', 'success');
    } catch (failure) {
      if (mounted.current) {
        setError(failure.message);
        setConflict(
          failure.code === 'CONFIG_CONFLICT' || /已.*修改|冲突|重新读取/.test(failure.message),
        );
      }
    } finally {
      savingRef.current = false;
      if (mounted.current) {
        setSaving(false);
        onBusyChange(false);
      }
    }
  }
  return (
    <div className="project-config-panel" hidden={!active}>
      <p className="details-hint">
        配置保存在当前项目文件中，由项目自己的 dotenv、Vite
        等读取。保存不会自动启动或重启项目，也不会修改系统环境变量。
      </p>
      {readOnly && (
        <div className="notice amber">
          <AlertCircle size={17} />
          <span>项目正在运行，只能查看配置；先停止项目再保存修改。</span>
        </div>
      )}
      <div className="config-file-toolbar">
        <strong>项目配置文件</strong>
        <button
          className="button secondary small"
          onClick={loadList}
          disabled={listing || saving || Boolean(loadingName)}
        >
          <RefreshCw size={14} className={listing ? 'spin' : ''} />
          刷新列表
        </button>
      </div>
      {error && (
        <div className="notice red config-error" role="alert">
          <AlertCircle size={17} />
          <div>
            <p>{error}</p>
            {conflict && <p>未保存的草稿仍然保留。重新读取会先让你确认丢弃修改。</p>}
          </div>
        </div>
      )}
      {!!warnings.length && (
        <div className="notice amber" role="status">
          <AlertCircle size={17} />
          <div>
            {warnings.map((warning) => (
              <p key={warning}>{warning}</p>
            ))}
          </div>
        </div>
      )}
      {listing && !listed && (
        <div className="details-loading" role="status">
          <Loader2 size={18} className="spin" />
          正在查找配置文件…
        </div>
      )}
      <div className="config-file-list" aria-label="项目配置文件">
        {files.map((file) => (
          <button
            key={file.name}
            className={selected?.name === file.name ? 'selected' : ''}
            onClick={() => chooseFile(file.name)}
            disabled={saving || Boolean(loadingName)}
            title={file.reason || file.name}
          >
            <FileText size={15} />
            <span>{file.name}</span>
            {!file.editable && <small>只读</small>}
          </button>
        ))}
        {listed && !files.length && (
          <p className="details-hint">
            没有发现配置文件，可以新建 .env.local 或其他受支持的项目配置。
          </p>
        )}
      </div>
      <div className="config-create">
        <input
          aria-label="新建配置文件名"
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          disabled={saving || Boolean(loadingName) || readOnly}
          placeholder=".env.local / config/app.json"
          autoComplete="off"
          spellCheck={false}
        />
        <button
          className="button secondary small"
          onClick={createFile}
          disabled={saving || Boolean(loadingName) || readOnly || !newName.trim()}
        >
          <Plus size={14} />
          打开或新建
        </button>
      </div>
      {loadingName && (
        <div className="details-loading" role="status">
          <Loader2 size={18} className="spin" />
          正在读取 {loadingName}…
        </div>
      )}
      {selected && (
        <div className="config-editor">
          <div className="config-editor-heading">
            <strong>{selected.name}</strong>
            <span className="chip">
              {selected.exists ? (dirty ? '未保存修改' : '已载入') : '新文件，尚未保存'}
            </span>
            <button
              className="button secondary small"
              onClick={() => chooseFile(selected.name)}
              disabled={saving || Boolean(loadingName)}
            >
              <RefreshCw size={14} />
              重新读取
            </button>
          </div>
          {!selected.editable && <p className="details-hint">此文件仅供查看，不能在这里修改。</p>}
          {selected.kind === 'env' && (
            <div className="config-mode-toolbar">
              <span>{mode === 'table' ? '变量表格' : '原文模式'}</span>
              <button
                className="text-button"
                onClick={switchMode}
                disabled={
                  saving ||
                  Boolean(loadingName) ||
                  (mode === 'raw' && (model?.entries.length || 0) > ENV_TABLE_LIMIT)
                }
              >
                {mode === 'table' ? '切换原文模式' : '切换变量表格'}
              </button>
            </div>
          )}
          {selected.kind === 'env' && mode === 'table' ? (
            <>
              <div className="config-values-toolbar">
                <span>变量值默认隐藏</span>
                <button
                  className="button secondary small"
                  onClick={() => setShowValues((current) => !current)}
                  disabled={saving}
                >
                  {showValues ? <EyeOff size={14} /> : <Eye size={14} />}
                  {showValues ? '隐藏变量值' : '显示变量值'}
                </button>
              </div>
              <div className="env-table">
                <div className="env-table-heading">
                  <span>变量名</span>
                  <span>变量值</span>
                  <span />
                </div>
                {entries.map((entry, index) => (
                  <div className="env-row" key={entry.id}>
                    <input
                      aria-label={`变量名 ${index + 1}`}
                      value={entry.key}
                      onChange={(event) => updateRow(entry.id, 'key', event.target.value)}
                      disabled={!editable || saving || Boolean(loadingName)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <input
                      aria-label={`变量值 ${index + 1}`}
                      type={showValues ? 'text' : 'password'}
                      value={entry.value}
                      onChange={(event) => updateRow(entry.id, 'value', event.target.value)}
                      disabled={!editable || saving || Boolean(loadingName)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button
                      className="icon-button danger"
                      aria-label={`删除变量 ${index + 1}`}
                      onClick={() =>
                        setEntries((current) => current.filter((item) => item.id !== entry.id))
                      }
                      disabled={!editable || saving || Boolean(loadingName)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
              </div>
              <button
                className="button secondary small"
                onClick={() =>
                  setEntries((current) => [
                    ...current,
                    { id: `new-${++rowCounter.current}`, key: '', value: '' },
                  ])
                }
                disabled={!editable || saving || Boolean(loadingName)}
              >
                <Plus size={14} />
                新增变量
              </button>
              {validation && (
                <div className="notice red" role="alert">
                  {validation}
                </div>
              )}
            </>
          ) : (
            <>
              {model && model.entries.length > ENV_TABLE_LIMIT && (
                <div className="notice amber">
                  <AlertCircle size={17} />
                  <span>变量超过 500 项，使用原文模式以保持界面流畅。</span>
                </div>
              )}
              {model?.rawOnly && (
                <div className="notice amber">
                  <AlertCircle size={17} />
                  <span>
                    此 env 文件含多行或复杂语法，请使用原文模式保留内容。{model.issues?.[0]}
                  </span>
                </div>
              )}
              <div className="config-hidden-content">
                <span>文件内容可能包含密钥，默认隐藏。</span>
                <button
                  className="button secondary small"
                  onClick={() => setRevealed((current) => !current)}
                  disabled={saving}
                >
                  {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                  {revealed ? '隐藏文件内容' : '显示文件内容'}
                </button>
              </div>
              {revealed && (
                <textarea
                  className="config-raw-editor"
                  aria-label="配置文件内容"
                  value={raw}
                  onChange={(event) =>
                    setRaw(preserveTextStyle(event.target.value, selected.content))
                  }
                  disabled={!editable || saving || Boolean(loadingName)}
                  autoComplete="off"
                  spellCheck={false}
                  rows={14}
                />
              )}
            </>
          )}
          <div className="config-save-toolbar">
            <span>{dirty ? '修改尚未保存到项目文件' : '未修改项目文件'}</span>
            <button
              className="button secondary"
              onClick={() => leaveRef.current(() => setError(''))}
              disabled={!dirty || saving || Boolean(loadingName)}
            >
              放弃修改
            </button>
            <button
              className="button primary"
              onClick={saveFile}
              disabled={
                !editable || !dirty || Boolean(validation) || saving || Boolean(loadingName)
              }
            >
              {saving ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
              {saving ? '保存中…' : '保存配置'}
            </button>
          </div>
        </div>
      )}
      {!selected && !loadingName && (
        <p className="details-hint">点击文件名后读取内容；列表不会自动加载配置正文。</p>
      )}
      {leaving && (
        <Dialog
          title="放弃未保存的配置修改？"
          className="config-discard-dialog"
          onClose={() => setLeaving(null)}
          footer={
            <>
              <button className="button secondary" onClick={() => setLeaving(null)}>
                继续编辑
              </button>
              <button
                className="button danger-solid"
                onClick={() => {
                  const action = leaving.action;
                  setLeaving(null);
                  resetEditor(selected);
                  action();
                }}
              >
                丢弃修改并继续
              </button>
            </>
          }
        >
          <p>还有未保存的配置修改。继续操作会丢弃当前草稿，项目文件不会被修改。</p>
        </Dialog>
      )}
    </div>
  );
}
