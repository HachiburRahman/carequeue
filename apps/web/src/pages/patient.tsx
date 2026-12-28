import { useState } from 'react';
import { useNavigate } from 'react-router';
import { SessionPicker } from '../components/SessionPicker';
import { Badge, Card, Empty, ErrorNote, Loaded, ReasonButton } from '../components/ui';
import { api } from '../lib/api';
import { dateTime, day, time } from '../lib/format';
import { useAction, useGet } from '../lib/hooks';

export function MyVisits() {
  const appointments = useGet<any[]>('/appointments/mine');
  const notes = useGet<any[]>('/notifications');
  const [moving, setMoving] = useState<string>();
  const cancel = useAction((v: { id: string; reason: string }) =>
    api(`/appointments/${v.id}/cancel`, { reason: v.reason }),
  );
  const reschedule = useAction((sessionId: string, key) =>
    api(`/appointments/${moving}/reschedule`, { sessionId }, key).then(() => setMoving(undefined)),
  );
  const markRead = useAction(() => api('/notifications/read', {}));
  const unread = notes.data?.filter((n) => !n.readAt).length ?? 0;
  return (
    <div className="grid two">
      <div>
        <ErrorNote error={cancel.error ?? reschedule.error} />
        <Loaded query={appointments}>
          {(rows) => {
            const current = rows.filter((a) =>
              ['BOOKED', 'CHECKED_IN', 'IN_CONSULTATION', 'SKIPPED', 'NEEDS_RESCHEDULE'].includes(a.status),
            );
            if (!current.length)
              return (
                <Card title="Your visits">
                  <Empty>No upcoming appointments. Book one from the “Book” tab.</Empty>
                </Card>
              );
            return current.map((a) => (
              <Card key={a.id} title={a.doctorName} actions={<Badge value={a.status} />}>
                <p className="muted">
                  {a.branchName} · {day(a.startsAt)}, from {time(a.startsAt)}
                </p>
                <div className="stats">
                  <div>
                    <span>Your serial</span>
                    <b>{a.serialNo}</b>
                  </div>
                  <div>
                    <span>Now seeing</span>
                    <b>{a.nowServing ?? '–'}</b>
                  </div>
                  <div>
                    <span>Ahead of you</span>
                    <b>{a.peopleAhead ?? '–'}</b>
                  </div>
                  <div>
                    <span>Expected</span>
                    <b>{a.expectedAt ? time(a.expectedAt) : '–'}</b>
                  </div>
                </div>
                {a.delayMinutes > 0 && (
                  <p className="warn-text">
                    Running {a.delayMinutes} minutes late: {a.note}
                  </p>
                )}
                {a.status === 'NEEDS_RESCHEDULE' && <p className="warn-text">Please choose another time.</p>}
                {a.status === 'SKIPPED' && (
                  <p className="warn-text">You were called but not found. Tell reception you are back.</p>
                )}
                <div className="row">
                  {['BOOKED', 'NEEDS_RESCHEDULE'].includes(a.status) && (
                    <>
                      <button className="ghost" onClick={() => setMoving(moving === a.id ? undefined : a.id)}>
                        Change time
                      </button>
                      <ReasonButton action={cancel} vars={(reason) => ({ id: a.id, reason })}>
                        Cancel
                      </ReasonButton>
                    </>
                  )}
                </div>
                {moving === a.id && (
                  <SessionPicker
                    verb="Move here"
                    busy={reschedule.isPending}
                    onPick={(id) => reschedule.mutate(id)}
                  />
                )}
              </Card>
            ));
          }}
        </Loaded>
      </div>
      <Card
        title={`Updates${unread ? ` (${unread} new)` : ''}`}
        actions={
          unread ? (
            <button className="ghost" onClick={() => markRead.mutate()}>
              Mark read
            </button>
          ) : null
        }
      >
        <Loaded query={notes}>
          {(rows) =>
            rows.length ? (
              <ul className="list">
                {rows.map((n) => (
                  <li key={n.id} className={n.readAt ? '' : 'unread'}>
                    <div>
                      {n.message}
                      <div className="muted small">{dateTime(n.createdAt)}</div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>Nothing yet.</Empty>
            )
          }
        </Loaded>
      </Card>
    </div>
  );
}

export function Book() {
  const navigate = useNavigate();
  const book = useAction(async (sessionId: string, key) => {
    await api('/appointments', { sessionId }, key);
    navigate('/');
  });
  return (
    <Card title="Book an appointment">
      <ErrorNote error={book.error} />
      <SessionPicker busy={book.isPending} onPick={(id) => book.mutate(id)} />
    </Card>
  );
}

export const Results = ({ results }: { results: any[] }) => (
  <table>
    <thead>
      <tr>
        <th>Parameter</th>
        <th>Result</th>
        <th>Reference</th>
        <th>Flag</th>
      </tr>
    </thead>
    <tbody>
      {results.map((r) => (
        <tr key={r.name} className={r.flag === 'NORMAL' ? '' : 'flagged'}>
          <td>{r.name}</td>
          <td>
            {r.value} {r.unit}
          </td>
          <td className="muted">
            {r.low}–{r.high}
          </td>
          <td>{r.flag === 'NORMAL' ? '' : r.flag}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

export function MyReports() {
  const reports = useGet<any[]>('/my/reports');
  return (
    <Loaded query={reports}>
      {(rows) =>
        rows.length ? (
          <>
            {rows.map((r) => (
              <Card
                key={r.id}
                title={r.testName}
                actions={<Badge value={r.results ? 'RELEASED' : r.status} />}
              >
                <p className="muted">
                  {r.branchName} · ordered {day(r.orderedAt)}
                </p>
                {r.results ? (
                  <>
                    <Results results={r.results} />
                    {r.comments && <p>{r.comments}</p>}
                    <p className="muted small">
                      Approved by {r.approvedBy} on {dateTime(r.releasedAt)}
                      {r.versionNo > 1 && ` · amended (version ${r.versionNo})`}
                    </p>
                    <button className="ghost no-print" onClick={() => window.print()}>
                      Print
                    </button>
                  </>
                ) : (
                  <p>We will notify you as soon as this report is approved.</p>
                )}
              </Card>
            ))}
          </>
        ) : (
          <Card title="Your reports">
            <Empty>No tests yet.</Empty>
          </Card>
        )
      }
    </Loaded>
  );
}
