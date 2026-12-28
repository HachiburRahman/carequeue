import { useState } from 'react';
import { day, taka, time } from '../lib/format';
import { useGet } from '../lib/hooks';
import { Badge, Empty, Loaded } from './ui';

/** Browse upcoming sessions by doctor and branch, with live availability. */
export function SessionPicker({
  onPick,
  busy,
  branchId,
  verb = 'Book',
}: {
  onPick: (sessionId: string) => void;
  busy?: boolean;
  branchId?: number | null;
  verb?: string;
}) {
  const [branch, setBranch] = useState(branchId ? String(branchId) : '');
  const [doctor, setDoctor] = useState('');
  const branches = useGet<any[]>('/branches');
  const doctors = useGet<any[]>('/doctors');
  const query = new URLSearchParams({
    days: '7',
    ...(branch && { branchId: branch }),
    ...(doctor && { doctorId: doctor }),
  });
  const sessions = useGet<any[]>(`/sessions?${query}`);
  return (
    <div>
      <div className="row filters">
        {!branchId && (
          <select aria-label="Branch" value={branch} onChange={(e) => setBranch(e.target.value)}>
            <option value="">All branches</option>
            {branches.data?.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        )}
        <select aria-label="Doctor" value={doctor} onChange={(e) => setDoctor(e.target.value)}>
          <option value="">All doctors</option>
          {doctors.data?.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name} · {d.specialty}
            </option>
          ))}
        </select>
      </div>
      <Loaded query={sessions}>
        {(rows) => {
          const open = rows.filter(
            (s) =>
              s.status !== 'CLOSED' && new Date(s.endsAt).getTime() + s.delayMinutes * 60_000 > Date.now(),
          );
          if (!open.length) return <Empty>No upcoming sessions match.</Empty>;
          return (
            <ul className="list">
              {open.slice(0, 20).map((s) => (
                <li key={s.id}>
                  <div>
                    <strong>{s.doctorName}</strong> <span className="muted">{s.specialty}</span>
                    <div>
                      {day(s.startsAt)}, {time(s.startsAt)}–{time(s.endsAt)} · {s.branchName} · {taka(s.fee)}
                    </div>
                    {s.delayMinutes > 0 && (
                      <div className="warn-text">
                        Running {s.delayMinutes} min late: {s.note}
                      </div>
                    )}
                    {s.status === 'CANCELLED' && <div className="warn-text">{s.note}</div>}
                  </div>
                  <div className="row">
                    {s.status === 'CANCELLED' ? (
                      <Badge value="CANCELLED" />
                    ) : (
                      <>
                        <span className="muted">{s.available} left</span>
                        <button disabled={busy || s.available < 1} onClick={() => onPick(s.id)}>
                          {verb}
                        </button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          );
        }}
      </Loaded>
    </div>
  );
}
