import { useState, type FormEvent, type ReactNode } from 'react';
import { label } from '../lib/format';

const TONE: Record<string, string> = {
  BOOKED: 'neutral',
  CHECKED_IN: 'info',
  IN_CONSULTATION: 'live',
  COMPLETED: 'good',
  SKIPPED: 'warn',
  CANCELLED: 'muted',
  NO_SHOW: 'muted',
  NEEDS_RESCHEDULE: 'bad',
  ORDERED: 'neutral',
  SAMPLE_COLLECTED: 'info',
  IN_PROCESSING: 'info',
  AWAITING_REVIEW: 'warn',
  RELEASED: 'good',
  SUBMITTED: 'warn',
  RETURNED: 'bad',
  SUPERSEDED: 'muted',
  SCHEDULED: 'info',
  CLOSED: 'muted',
};

export const Badge = ({ value }: { value: string }) => (
  <span className={`badge ${TONE[value] ?? 'neutral'}`}>{label(value)}</span>
);

export const Card = ({
  title,
  actions,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) => (
  <section className="card">
    {(title || actions) && (
      <header className="card-head">
        <h2>{title}</h2>
        <div className="row">{actions}</div>
      </header>
    )}
    {children}
  </section>
);

export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;

export const ErrorNote = ({ error }: { error: unknown }) =>
  error ? (
    <p className="error" role="alert">
      {(error as Error).message}
    </p>
  ) : null;

/** Loading and failure states for a query, so no screen is ever silently blank. */
export function Loaded<T>({
  query,
  children,
}: {
  query: { data?: T; error: unknown; refetch: () => unknown };
  children: (data: T) => ReactNode;
}) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.error)
    return (
      <div>
        <ErrorNote error={query.error} />
        <button className="ghost" onClick={() => query.refetch()}>
          Try again
        </button>
      </div>
    );
  return <p className="empty">Loading…</p>;
}

type Action = { mutate: (v: any, o?: { onSuccess?: () => void }) => void; isPending: boolean };

/** A button that asks for a short reason before doing something consequential. */
export function ReasonButton({
  children,
  action,
  vars,
  prompt = 'Reason',
  className = 'ghost',
}: {
  children: ReactNode;
  action: Action;
  vars: (reason: string) => unknown;
  prompt?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  if (!open)
    return (
      <button className={className} onClick={() => setOpen(true)}>
        {children}
      </button>
    );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    action.mutate(vars(reason), {
      onSuccess: () => {
        setOpen(false);
        setReason('');
      },
    });
  };
  return (
    <form className="row" onSubmit={submit}>
      <input
        autoFocus
        required
        minLength={3}
        placeholder={prompt}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <button disabled={action.isPending}>Confirm</button>
      <button type="button" className="ghost" onClick={() => setOpen(false)}>
        Back
      </button>
    </form>
  );
}
