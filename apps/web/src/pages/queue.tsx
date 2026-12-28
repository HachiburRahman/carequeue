import { useState, type FormEvent } from 'react';
import { Badge, Card, Empty, ErrorNote, Loaded, ReasonButton } from '../components/ui';
import { api } from '../lib/api';
import { time } from '../lib/format';
import { useAction, useGet, type Me } from '../lib/hooks';

export function QueueBoard({ me }: { me: Me }) {
  const sessions = useGet<any[]>(`/sessions?days=1${me.branchId ? `&branchId=${me.branchId}` : ''}`);
  const [selected, setSelected] = useState<string>();
  return (
    <div className="grid side">
      <div>
        <Card title="Today’s sessions">
          <Loaded query={sessions}>
            {(rows) =>
              rows.length ? (
                <ul className="list">
                  {rows.map((s) => (
                    <li key={s.id} className={selected === s.id ? 'selected' : ''}>
                      <button className="row-button" onClick={() => setSelected(s.id)}>
                        <strong>{s.doctorName}</strong>
                        <span className="muted">
                          {time(s.startsAt)}–{time(s.endsAt)} · {s.branchName} · {s.capacity - s.available}/
                          {s.capacity}
                        </span>
                        {s.status !== 'SCHEDULED' && <Badge value={s.status} />}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>No sessions today.</Empty>
              )
            }
          </Loaded>
        </Card>
        {(me.role === 'ADMIN' || me.role === 'RECEPTIONIST') && <NewSession me={me} />}
      </div>
      {selected ? (
        <Queue key={selected} id={selected} me={me} />
      ) : (
        <Card>
          <Empty>Choose a session to see its queue.</Empty>
        </Card>
      )}
    </div>
  );
}

function Queue({ id, me }: { id: string; me: Me }) {
  const queue = useGet<any>(`/sessions/${id}/queue`);
  const act = useAction((path: string) => api(path, {}));
  const change = useAction((v: { path: string; body: object }) => api(v.path, v.body));
  const [delay, setDelay] = useState(30);
  return (
    <Loaded query={queue}>
      {({ session, appointments }) => {
        const inRoom = appointments.find((a: any) => a.status === 'IN_CONSULTATION');
        const waiting = appointments.filter((a: any) => a.status === 'CHECKED_IN').length;
        const active = session.status === 'SCHEDULED';
        return (
          <Card
            title={`${session.doctorName} · ${waiting} waiting`}
            actions={
              active && (
                <button
                  disabled={act.isPending || !!inRoom || !waiting}
                  onClick={() => act.mutate(`/sessions/${id}/call-next`)}
                >
                  Call next
                </button>
              )
            }
          >
            <ErrorNote error={act.error ?? change.error} />
            {inRoom && (
              <p className="now">
                In consultation:{' '}
                <strong>
                  #{inRoom.serialNo} {inRoom.patientName}
                </strong>
              </p>
            )}
            {appointments.length ? (
              <table className="queue-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Patient</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {appointments.map((a: any) => (
                    <tr key={a.id}>
                      <td>{a.serialNo}</td>
                      <td>
                        {a.patientName} <span className="muted small">{a.mrn}</span>
                      </td>
                      <td>
                        <Badge value={a.status} />
                      </td>
                      <td>
                        <div className="row end">
                          {a.status === 'BOOKED' && me.role !== 'DOCTOR' && (
                            <button
                              className="ghost"
                              onClick={() => act.mutate(`/appointments/${a.id}/check-in`)}
                            >
                              Check in
                            </button>
                          )}
                          {a.status === 'IN_CONSULTATION' && (
                            <>
                              <button onClick={() => act.mutate(`/appointments/${a.id}/complete`)}>
                                Done
                              </button>
                              <button
                                className="ghost"
                                onClick={() => act.mutate(`/appointments/${a.id}/skip`)}
                              >
                                Not here
                              </button>
                            </>
                          )}
                          {a.status === 'SKIPPED' && (
                            <button
                              className="ghost"
                              onClick={() => act.mutate(`/appointments/${a.id}/requeue`)}
                            >
                              Returned
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <Empty>No bookings yet.</Empty>
            )}
            {active && (
              <div className="schedule-actions">
                <h3>Schedule change</h3>
                <p className="muted small">Every booked patient is notified automatically.</p>
                <div className="row">
                  <label className="row">
                    Delay (min)
                    <input
                      type="number"
                      min={0}
                      max={480}
                      value={delay}
                      onChange={(e) => setDelay(Number(e.target.value))}
                    />
                  </label>
                  <ReasonButton
                    action={change}
                    vars={(reason) => ({
                      path: `/sessions/${id}/delay`,
                      body: { delayMinutes: delay, reason, version: session.version },
                    })}
                  >
                    Announce delay
                  </ReasonButton>
                  <ReasonButton
                    className="danger"
                    action={change}
                    vars={(reason) => ({
                      path: `/sessions/${id}/cancel`,
                      body: { reason, version: session.version },
                    })}
                  >
                    Cancel session
                  </ReasonButton>
                </div>
              </div>
            )}
          </Card>
        );
      }}
    </Loaded>
  );
}

function NewSession({ me }: { me: Me }) {
  const doctors = useGet<any[]>('/doctors');
  const branches = useGet<any[]>('/branches');
  const [f, setF] = useState({
    doctorId: '',
    branchId: String(me.branchId ?? ''),
    date: '',
    start: '09:00',
    end: '12:00',
    slot: 15,
  });
  const create = useAction(() =>
    api('/sessions', {
      doctorId: f.doctorId,
      branchId: Number(f.branchId),
      // Clinic times are entered in Bangladesh time.
      startsAt: `${f.date}T${f.start}:00+06:00`,
      endsAt: `${f.date}T${f.end}:00+06:00`,
      slotMinutes: f.slot,
    }),
  );
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title="Open a session">
      <form
        className="stack"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <select required aria-label="Doctor" value={f.doctorId} onChange={set('doctorId')}>
          <option value="">Doctor…</option>
          {doctors.data?.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        {!me.branchId && (
          <select required aria-label="Branch" value={f.branchId} onChange={set('branchId')}>
            <option value="">Branch…</option>
            {branches.data?.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        )}
        <input required type="date" aria-label="Date" value={f.date} onChange={set('date')} />
        <div className="row">
          <input type="time" aria-label="Start" value={f.start} onChange={set('start')} />
          <input type="time" aria-label="End" value={f.end} onChange={set('end')} />
          <input
            type="number"
            aria-label="Minutes per patient"
            min={5}
            max={120}
            value={f.slot}
            onChange={(e) => setF({ ...f, slot: Number(e.target.value) })}
          />
        </div>
        <ErrorNote error={create.error} />
        {create.isSuccess && <p className="ok">Session opened.</p>}
        <button disabled={create.isPending}>Open session</button>
      </form>
    </Card>
  );
}
