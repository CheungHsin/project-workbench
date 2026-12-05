import { useEffect, useRef, useId } from 'react';
import { X } from 'lucide-react';

const focusSelectors =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]';

/** 排除隐藏页签、禁用层和折叠详情内的控件，使键盘只停留在可见内容。 */
function focusableElements(container) {
  return [...container.querySelectorAll(focusSelectors)]
    .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    .filter((item) => {
      if (item.closest('[hidden], [inert]')) return false;
      for (
        let parent = item.parentElement;
        parent && container.contains(parent);
        parent = parent.parentElement
      ) {
        if (parent.tagName === 'DETAILS' && !parent.open) {
          const summary = [...parent.children].find((child) => child.tagName === 'SUMMARY');
          if (!summary?.contains(item)) return false;
        }
      }
      return true;
    });
}

/** 叠加弹窗只向辅助技术和键盘暴露最上层内容。 */
function syncDialogLayers(excluded) {
  const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(
    (item) => item !== excluded,
  );
  dialogs.forEach((item, index) => {
    const topmost = index === dialogs.length - 1;
    item.inert = !topmost;
    item.setAttribute('aria-modal', String(topmost));
    if (topmost) item.removeAttribute('aria-hidden');
    else item.setAttribute('aria-hidden', 'true');
    item.parentElement.style.zIndex = String(50 + index);
  });
  return dialogs.at(-1);
}

/** 统一弹窗的焦点限制、Escape 关闭和返回焦点行为。 */
export default function Dialog({
  title,
  subtitle,
  children,
  footer,
  onClose,
  busy = false,
  variant = '',
  className = '',
}) {
  const reference = useRef(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  const busyRef = useRef(busy);
  closeRef.current = onClose;
  busyRef.current = busy;
  useEffect(() => {
    const previous = document.activeElement;
    const container = reference.current;
    syncDialogLayers();
    (focusableElements(container)[0] || container).focus();
    const handleKey = (event) => {
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== container) return;
      if (event.key === 'Escape' && !busyRef.current) {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
      if (event.key !== 'Tab') return;
      const elements = focusableElements(container);
      if (!elements.length) {
        event.preventDefault();
        container.focus();
        return;
      }
      const first = elements[0];
      const last = elements.at(-1);
      if (
        event.shiftKey &&
        (document.activeElement === first || !container.contains(document.activeElement))
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === last || !container.contains(document.activeElement))
      ) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      const topmost = syncDialogLayers(container);
      if (
        previous?.isConnected &&
        !previous.closest?.('[hidden], [inert]') &&
        (!topmost || focusableElements(topmost).includes(previous))
      )
        previous.focus?.();
      else (topmost && (focusableElements(topmost)[0] || topmost))?.focus();
    };
  }, []);
  return (
    <div
      className={`dialog-backdrop ${variant}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className={`dialog ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={reference}
        tabIndex={-1}
      >
        <header className="dialog-header">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button className="icon-button" aria-label="关闭弹窗" onClick={onClose} disabled={busy}>
            <X size={20} />
          </button>
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-footer">{footer}</footer>}
      </section>
    </div>
  );
}
