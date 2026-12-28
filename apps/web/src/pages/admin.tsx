import { useState } from 'react';
import { Card, Empty, Loaded } from '../components/ui';
import { dateTime, taka } from '../lib/format';
import { useGet } from '../lib/hooks';

export function Dashboard() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const query = new URLSearchParams({ ...(from && { from }), ...(to && { to }) }).toString();
  const data = useGet<any[]>(`/dashboard${query && `?${query}`}`);
  return (
    <>
      <div className="row filters">
        <label className="row">
          From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="row">
          To <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <span className="muted">Blank means today. Updates live.</span>
      </div>
      <Loaded query={data}>
        {(branches) => (
          <div className="grid two">
            {branches.map((b) => (
              <Card key={b.branchId} title={b.branchName}>
                <div className="stats">
                  <Stat label="Appointments" value={b.appointments} />
                  <Stat label="Seen" value={b.completed} />
                  <Stat label="Waiting now" value={b.waiting} />
                  <Stat label="Avg wait" value={b.avgWaitMinutes == null ? '–' : `${b.avgWaitMinutes}m`} />
                  <Stat label="No-shows" value={b.noShows} />
                  <Stat label="To rebook" value={b.toRebook} alert={b.toRebook > 0} />
                  <Stat label="Tests pending" value={b.testsPending} />
                  <Stat label="Overdue" value={b.testsOverdue} alert={b.testsOverdue > 0} />
                  <Stat label="Released" value={b.testsReleased} />
                  <Stat label="Collected" value={taka(b.collected)} />
                  <Stat label="Refunded" value={taka(b.refunded)} />
                  <Stat label="Outstanding" value={taka(b.outstanding)} />
                </div>
              </Card>
            ))}
          </div>
        )}
      </Loaded>
    </>
  );
}

const Stat = ({ label, value, alert }: { label: string; value: string | number; alert?: boolean }) => (
  <div className={alert ? 'alert' : ''}>
    <span>{label}</span>
    <b>{value}</b>
  </div>
);

export function Audit() {
  const [action, setAction] = useState('');
  const log = useGet<any[]>(`/audit${action && `?action=${action}`}`);
  return (
    <Card
      title="Audit trail"
      actions={
        <select aria-label="Filter" value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="">Everything</option>
          {['patient', 'appointment', 'session', 'test', 'report', 'invoice'].map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
      }
    >
      <Loaded query={log}>
        {(rows) =>
          rows.length ? (
            <table className="audit-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>Action</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>{dateTime(r.at)}</td>
                    <td>
                      {r.by ?? 'System'}
                      <div className="muted small">{r.branch}</div>
                    </td>
                    <td>{r.action}</td>
                    <td className="muted small wrap">
                      {Object.keys(r.details).length ? JSON.stringify(r.details) : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty>Nothing recorded.</Empty>
          )
        }
      </Loaded>
    </Card>
  );
}
