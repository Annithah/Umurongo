// Small shared UI pieces: dialog, toasts, live indicator, loading / empty / error states.
import { cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, CheckCircle2, Info, Loader2, X } from 'lucide-react';
import { useLiveState } from '../lib/socket';

// ─── Dialog (instead of browser alert/confirm) ──────────────────────────────

export function Dialog({
  open,
  onClose,
  title,
  children,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // Focus moves into the dialog, Tab stays inside it, and focus returns to the opener on close.
    const opener = document.activeElement as HTMLElement | null;
    const focusables = () =>
      [...(ref.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [])];
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return onClose();
      if (e.key !== 'Tab') return;
      const list = focusables();
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    // The first field, or else the first button that is not the close button.
    (ref.current?.querySelector<HTMLElement>('input, select, textarea') ?? focusables().find((el) => el.getAttribute('aria-label') !== 'Close') ?? focusables()[0])?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-ink/40 p-4 sm:items-center" onClick={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`card max-h-[90vh] w-full overflow-y-auto p-5 ${wide ? 'max-w-2xl' : 'max-w-md'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <h2 className="text-xl font-black text-navy">{title}</h2>
          <button className="-m-2 inline-flex h-touch w-touch shrink-0 items-center justify-center rounded-lg text-muted hover:bg-sky" onClick={onClose} aria-label="Close">
            <X size={20} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Yes/no confirmation in an in-app dialog. */
export function ConfirmDialog({
  open,
  title,
  text,
  confirmLabel,
  cancelLabel,
  danger,
  busy,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  text?: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      {text && <p className="text-muted">{text}</p>}
      <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <button className="btn-secondary" onClick={onClose}>
          {cancelLabel}
        </button>
        <button className={danger ? 'btn bg-red text-white hover:brightness-95' : 'btn-primary'} onClick={onConfirm} disabled={busy}>
          {busy && <Loader2 size={18} className="animate-spin" />}
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

// ─── Toasts ─────────────────────────────────────────────────────────────────

type ToastKind = 'success' | 'error' | 'info';
interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}
const ToastContext = createContext<(text: string, kind?: ToastKind) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const show = useCallback((text: string, kind: ToastKind = 'success') => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list.slice(-2), { id, kind, text }]);
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 4500);
  }, []);
  const icons = { success: CheckCircle2, error: AlertTriangle, info: Info };
  const styles = { success: 'border-green bg-mint text-green-ink', error: 'border-red bg-red-bg text-red-ink', info: 'border-navy/30 bg-sky text-navy' };
  return (
    <ToastContext.Provider value={show}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 top-3 z-[60] flex flex-col items-center gap-2 px-4 no-print" aria-live="polite">
        {toasts.map((t) => {
          const Icon = icons[t.kind];
          return (
            <div key={t.id} className={`pointer-events-auto flex w-full max-w-md items-start gap-2 rounded-xl border px-4 py-3 font-semibold shadow-sm ${styles[t.kind]}`}>
              <Icon size={20} className="mt-0.5 shrink-0" />
              <span>{t.text}</span>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

// ─── Live indicator ─────────────────────────────────────────────────────────

export function LiveBadge({ liveLabel = 'Live', offLabel = 'Reconnecting...', dark = false }: { liveLabel?: string; offLabel?: string; dark?: boolean }) {
  const live = useLiveState() === 'live';
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold ${
        live ? (dark ? 'bg-white/15 text-white' : 'bg-mint text-green-ink') : 'bg-amber-bg text-amber-ink'
      }`}
      role="status"
    >
      <span className={`h-2 w-2 rounded-full ${live ? 'animate-pulse bg-green' : 'bg-amber'}`} aria-hidden />
      {live ? liveLabel : offLabel}
    </span>
  );
}

// ─── States ─────────────────────────────────────────────────────────────────

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-muted" role="status">
      <Loader2 className="animate-spin" size={22} />
      {label && <span>{label}</span>}
    </div>
  );
}

export function ErrorState({ text, onRetry, retryLabel = 'Try again' }: { text: string; onRetry?: () => void; retryLabel?: string }) {
  return (
    <div className="card flex flex-col items-center gap-3 p-6 text-center">
      <AlertTriangle className="text-red-ink" size={28} />
      <p className="text-muted">{text}</p>
      {onRetry && (
        <button className="btn-secondary" onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </div>
  );
}

export function EmptyState({ icon, text, children }: { icon?: ReactNode; text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-card border border-dashed border-line px-6 py-10 text-center text-muted">
      {icon}
      <p>{text}</p>
      {children}
    </div>
  );
}

// ─── Form fields ────────────────────────────────────────────────────────────

/** Label + control + help or error text, wired for screen readers. */
export function Field({ label, id, error, help, children }: { label: string; id: string; error?: string | null; help?: ReactNode; children: ReactNode }) {
  // The control is described by its error or help text and marked invalid on error, unless it says otherwise.
  const describedBy = error ? `${id}-error` : help ? `${id}-help` : undefined;
  const control =
    isValidElement(children) && describedBy
      ? cloneElement(children as ReactElement<Record<string, unknown>>, {
          'aria-describedby': (children.props as Record<string, unknown>)['aria-describedby'] ?? describedBy,
          'aria-invalid': (children.props as Record<string, unknown>)['aria-invalid'] ?? (error ? true : undefined),
        })
      : children;
  return (
    <div>
      <label htmlFor={id} className="label">
        {label}
      </label>
      {control}
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-sm font-semibold text-red-ink" role="alert">
          {error}
        </p>
      ) : help ? (
        <p id={`${id}-help`} className="mt-1 text-sm text-muted">
          {help}
        </p>
      ) : null}
    </div>
  );
}

/** A row of large choice buttons (a radio group). */
export function Choices<T extends string>({
  label,
  value,
  options,
  onChange,
  columns = 3,
}: {
  label: string;
  value: T;
  options: { value: T; label: ReactNode }[];
  onChange: (v: T) => void;
  columns?: 2 | 3 | 4 | 5;
}) {
  const cols = { 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-2 sm:grid-cols-4', 5: 'grid-cols-2 sm:grid-cols-5' }[columns];
  return (
    <fieldset>
      <legend className="label">{label}</legend>
      <div className={`grid gap-2 ${cols}`} role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button key={o.value} type="button" role="radio" aria-checked={value === o.value} className={`choice ${value === o.value ? 'choice-on' : ''}`} onClick={() => onChange(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

// ─── Printing ───────────────────────────────────────────────────────────────

/** A copy of `children` placed directly under <body>: hidden on screen, the only thing printed by window.print(). */
export function Printable({ children, a4 = false }: { children: ReactNode; a4?: boolean }) {
  return createPortal(
    <div className={`printable print-only ${a4 ? 'printable-a4' : ''}`}>
      {/* After index.css in the page, so it wins over the A6 ticket size while this is shown. */}
      {a4 && <style>{'@media print { @page { size: A4; margin: 12mm; } }'}</style>}
      {children}
    </div>,
    document.body,
  );
}
