import { useState } from 'react';
import { Plus, Pencil, Trash2, Check, X, Loader2, Tags } from 'lucide-react';
import Dialog from './Dialog.jsx';
const COLORS = ['#f47742', '#6b8cf7', '#a17be8', '#39a87d', '#e49835', '#dd718b'];

/** 分类独立于磁盘目录，删除分类只把项目移到未分类。 */
export default function CategoryDialog({ categories, projects, api, onClose, notify, confirm }) {
  const [draft, setDraft] = useState({ name: '', color: COLORS[0] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.saveCategory(draft);
      setDraft({ name: '', color: COLORS[0] });
      notify('分类已保存', 'success');
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="管理项目分类"
      subtitle="按用途整理项目，快速找到你需要的那个。"
      onClose={onClose}
      busy={busy}
      className="category-dialog"
    >
      <div className="category-items">
        {categories.map((category) => (
          <div className="category-item" key={category.id}>
            <span className="category-dot" style={{ background: category.color }} />
            <strong>{category.name}</strong>
            <span className="muted">
              {projects.filter((project) => project.categoryId === category.id).length} 个项目
            </span>
            <button
              className="icon-button"
              aria-label={`编辑${category.name}`}
              onClick={() => setDraft(category)}
              disabled={busy}
            >
              <Pencil size={16} />
            </button>
            <button
              className="icon-button danger"
              aria-label={`删除${category.name}`}
              disabled={busy}
              onClick={() =>
                confirm({
                  title: `删除「${category.name}」？`,
                  message: '这个分类中的项目会移到“未分类”，项目文件和配置都会保留。',
                  button: '删除分类',
                  action: async () => {
                    await api.removeCategory(category.id);
                    if (draft.id === category.id) setDraft({ name: '', color: COLORS[0] });
                    notify('分类已删除', 'success');
                  },
                })
              }
            >
              <Trash2 size={16} />
            </button>
          </div>
        ))}
      </div>
      {!categories.length && (
        <div className="small-empty">
          <Tags size={24} />
          <p>创建第一个分类，让项目更有条理。</p>
        </div>
      )}
      <form className="category-form" onSubmit={save}>
        <h3>{draft.id ? '编辑分类' : '新建分类'}</h3>
        <label className="field">
          <span>分类名称</span>
          <input
            value={draft.name}
            onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
            placeholder="例如 客户项目、个人工具"
            required
            maxLength={30}
          />
        </label>
        <div className="color-palette">
          <span>标记颜色</span>
          {COLORS.map((color) => (
            <button
              type="button"
              key={color}
              style={{ background: color }}
              className={`color-option ${draft.color === color ? 'selected' : ''}`}
              aria-label={`颜色 ${color}`}
              aria-pressed={draft.color === color}
              onClick={() => setDraft((current) => ({ ...current, color }))}
            >
              {draft.color === color && <Check size={16} />}
            </button>
          ))}
        </div>
        <div className="form-actions">
          {draft.id && (
            <button
              className="button secondary"
              type="button"
              onClick={() => setDraft({ name: '', color: COLORS[0] })}
            >
              <X size={15} />
              取消编辑
            </button>
          )}
          <button className="button primary" disabled={busy || !draft.name.trim()}>
            {busy ? (
              <Loader2 size={16} className="spin" />
            ) : draft.id ? (
              <Check size={16} />
            ) : (
              <Plus size={16} />
            )}
            {draft.id ? '保存分类' : '创建分类'}
          </button>
        </div>
      </form>
      {error && (
        <div role="alert" className="notice red">
          {error}
        </div>
      )}
    </Dialog>
  );
}
