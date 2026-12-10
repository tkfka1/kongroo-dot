import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';

const dateFormat = new Intl.DateTimeFormat('ko-KR', { month: 'short', day: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('ko-KR', { hour: 'numeric', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat('en-CA', { dateStyle: 'short' });

export function Timestamp({ value, href }: { value: string; href?: string }) {
  const date = new Date(value);
  const today = dayFormat.format(date) === dayFormat.format(new Date());
  const label = `${dateFormat.format(date)} ${timeFormat.format(date)}`;
  const time = <time dateTime={value} title={label}>
    {today ? timeFormat.format(date) : dateFormat.format(date)}
  </time>;
  return href ? <a className="dm-message-link" href={href} aria-label={`메시지 바로가기 · ${label}`}>{time}</a> : time;
}

export function Empty({ icon: Icon, title, description, action }: {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return <div className="hk-empty">
    <Icon className="hk-icon" aria-hidden="true" />
    <p className="hk-empty__title">{title}</p>
    <p className="hk-empty__desc">{description}</p>
    {action && <div className="hk-empty__actions">{action}</div>}
  </div>;
}

export function Dialog({ title, onClose, children, busy = false }: {
  title: string; onClose: () => void; children: ReactNode; busy?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, []);

  return <dialog className="hk-dialog" ref={dialog} onClose={onClose} aria-labelledby={heading}
    onCancel={(event) => { if (busy) event.preventDefault(); }}>
    <header className="hk-dialog__header">
      <h2 className="hk-dialog__title" id={heading}>{title}</h2>
      <button type="button" className="hk-btn hk-btn--icon" aria-label="닫기" disabled={busy} onClick={() => dialog.current?.close()}>
        <X className="hk-icon" aria-hidden="true" />
      </button>
    </header>
    {children}
  </dialog>;
}
