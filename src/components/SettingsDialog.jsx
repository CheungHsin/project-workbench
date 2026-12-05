import { useState } from 'react';
import {
  Download,
  Upload,
  RefreshCw,
  CheckCircle2,
  CircleMinus,
  Loader2,
  HardDrive,
  ShieldCheck,
  TerminalSquare,
} from 'lucide-react';
import Dialog from './Dialog.jsx';

/** 设置页集中展示数据备份和本机运行环境，不安装或更新任何工具。 */
export default function SettingsDialog({ api, library, onClose, notify }) {
  const [environment, setEnvironment] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  async function perform(kind, task) {
    setBusy(kind);
    setError('');
    try {
      await task();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy('');
    }
  }
  return (
    <Dialog
      title="设置与数据"
      subtitle="你的项目库，保存在自己的电脑上。"
      onClose={onClose}
      busy={Boolean(busy)}
      className="settings-dialog"
    >
      <div className="settings-section">
        <div className="section-heading">
          <HardDrive size={20} />
          <div>
            <h3>本地项目库</h3>
            <p>备份名称、目录、分类和启动命令，不包含项目源码。</p>
          </div>
        </div>
        <div className="data-location">
          <span>配置文件位置</span>
          <code>{library.dataFile || '浏览器预览 · 使用桌面版保存配置'}</code>
        </div>
        <div className="backup-actions">
          <button
            className="button secondary"
            disabled={Boolean(busy)}
            onClick={() =>
              perform('export', async () => {
                const file = await api.exportLibrary();
                if (file) notify('项目配置已导出', 'success');
              })
            }
          >
            {busy === 'export' ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
            导出配置
          </button>
          <button
            className="button secondary"
            disabled={Boolean(busy)}
            onClick={() =>
              perform('import', async () => {
                const result = await api.importLibrary();
                if (result)
                  notify(
                    `已导入 ${result.added} 个项目，跳过 ${result.skipped} 个重复项目`,
                    'success',
                  );
              })
            }
          >
            {busy === 'import' ? <Loader2 size={16} className="spin" /> : <Upload size={16} />}
            导入配置
          </button>
        </div>
        <div className="inline-note">
          <ShieldCheck size={15} />
          <span>导入采用合并方式，不会自动执行配置中的命令。</span>
        </div>
      </div>
      <div className="settings-section">
        <div className="section-heading">
          <TerminalSquare size={20} />
          <div>
            <h3>运行环境</h3>
            <p>项目使用本机工具及项目自身的依赖。</p>
          </div>
          <button
            className="button secondary small"
            disabled={Boolean(busy)}
            onClick={() =>
              perform('environment', async () => setEnvironment(await api.getEnvironment()))
            }
          >
            <RefreshCw size={15} className={busy === 'environment' ? 'spin' : ''} />
            {environment ? '重新检测' : '检测环境'}
          </button>
        </div>
        {environment ? (
          <div className="environment-list">
            {environment.map((tool) => (
              <div className="environment-item" key={tool.executable}>
                {tool.available ? (
                  <CheckCircle2 size={17} className="text-green" />
                ) : (
                  <CircleMinus size={17} className="muted" />
                )}
                <strong>{tool.name}</strong>
                <span title={tool.version} className={tool.available ? '' : 'muted'}>
                  {tool.version}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="environment-empty">
            点击“检测环境”查看 Node.js、Python、Java 等工具的可用情况。
          </div>
        )}
      </div>
      {error && (
        <div role="alert" className="notice red">
          {error}
        </div>
      )}
      <div className="settings-about">
        <span className="mini-brand">
          D<span>›</span>
        </span>
        <div>
          <strong>项目坞 DevDock</strong>
          <p>版本 {library.appVersion || '1.4.0'} · React + Electron</p>
        </div>
        <span className="chip">本地桌面应用</span>
      </div>
    </Dialog>
  );
}
