import { useState, type FormEvent } from 'react';
import { SessionPicker } from '../components/SessionPicker';
import { Badge, Card, Empty, ErrorNote, Loaded, ReasonButton } from '../components/ui';
import { api } from '../lib/api';
import { dateTime, day, taka } from '../lib/format';
import { useAction, useGet, type Me } from '../lib/hooks';
import { Results } from './patient';

export function Patients({ me }: { me: Me }) {
  const [term, setTerm] = useState('');
  const [selected, setSelected] = useState<string>();
  const [registering, setRegistering] = useState(false);
  const found = useGet<any[]>(`/patients?q=${encodeURIComponent(term.trim())}`, term.trim().length >= 3);
  const canRegister = me.role === 'RECEPTIONIST' || me.role === 'ADMIN';
  return (
    <div className="grid side">
      <div>
        <Card
          title="Find a patient"
          actions={
            canRegister && (
              <button className="ghost" onClick={() => setRegistering(!registering)}>
                New patient
              </button>
            )
          }
        >
          <input
            aria-label="Search patients"
            placeholder="Phone, MRN or name (3+ characters)"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
          />
          <ErrorNote error={found.error} />
          {found.data && (
            <ul className="list">
              {found.data.map((p) => (
                <li key={p.id} className={selected === p.id ? 'selected' : ''}>
                  <button className="row-button" onClick={() => setSelected(p.id)}>
                    <strong>{p.fullName}</strong>
                    <span className="muted">
                      {p.mrn} · {p.phone}
                    </span>
                  </button>
                </li>
              ))}
              {!found.data.length && <Empty>No match. Check the number before registering.</Empty>}
            </ul>
          )}
        </Card>
        {registering && (
          <Register
            onDone={(id) => {
              setSelected(id);
              setRegistering(false);
            }}
          />
        )}
      </div>
      {selected ? (
        <Profile key={selected} id={selected} me={me} />
      ) : (
        <Card>
          <Empty>Search to open a record shared by all branches.</Empty>
        </Card>
      )}
    </div>
  );
}

function Register({ onDone }: { onDone: (id: string) => void }) {
  const [f, setF] = useState({ fullName: '', phone: '', dob: '', gender: 'F' });
  const save = useAction(async () => onDone((await api('/patients', f)).id));
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  return (
    <Card title="Register patient">
      <form
        className="stack"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <input required minLength={2} placeholder="Full name" value={f.fullName} onChange={set('fullName')} />
        <input
          required
          pattern="01\d{9}"
          title="11 digits starting with 01"
          placeholder="Mobile (01XXXXXXXXX)"
          value={f.phone}
          onChange={set('phone')}
        />
        <label>
          Date of birth
          <input required type="date" value={f.dob} onChange={set('dob')} />
        </label>
        <select aria-label="Gender" value={f.gender} onChange={set('gender')}>
          <option value="F">Female</option>
          <option value="M">Male</option>
          <option value="OTHER">Other</option>
        </select>
        <ErrorNote error={save.error} />
        <button disabled={save.isPending}>Register</button>
      </form>
    </Card>
  );
}

function Profile({ id, me }: { id: string; me: Me }) {
  const profile = useGet<any>(`/patients/${id}`);
  const tests = useGet<any[]>('/tests');
  const branches = useGet<any[]>('/branches');
  const [booking, setBooking] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [branchId, setBranchId] = useState('');
  const desk = me.role === 'RECEPTIONIST' || me.role === 'ADMIN';
  const book = useAction(async (sessionId: string, key) => {
    await api('/appointments', { sessionId, patientId: id }, key);
    setBooking(false);
  });
  const code = useAction(() => api(`/patients/${id}/activation-code`, {}));
  const order = useAction(async (_: void, key) => {
    await api(
      '/test-orders',
      { patientId: id, testIds: chosen, ...(branchId && { branchId: Number(branchId) }) },
      key,
    );
    setChosen([]);
  });
  const cancel = useAction((v: { id: string; reason: string }) =>
    api(`/appointments/${v.id}/cancel`, { reason: v.reason }),
  );
  return (
    <Loaded query={profile}>
      {(p) => (
        <div>
          <Card
            title={p.fullName}
            actions={
              <>
                {desk && !p.hasAccount && (
                  <button className="ghost" onClick={() => code.mutate()}>
                    Activation code
                  </button>
                )}
                {desk && <button onClick={() => setBooking(!booking)}>Book appointment</button>}
              </>
            }
          >
            <p className="muted">
              {p.mrn} · {p.phone} · born {p.dob} ·{' '}
              {p.hasAccount ? 'has online access' : 'no online access yet'}
            </p>
            {code.data && (
              <p className="now">
                One-time code: <strong className="code">{code.data.code}</strong> (valid 24 hours)
              </p>
            )}
            <ErrorNote error={book.error ?? code.error ?? cancel.error} />
            {booking && (
              <SessionPicker branchId={me.branchId} busy={book.isPending} onPick={(s) => book.mutate(s)} />
            )}
            <h3>Appointments</h3>
            {p.appointments.length ? (
              <ul className="list">
                {p.appointments.map((a: any) => (
                  <li key={a.id}>
                    <div>
                      {a.doctor} · {a.branch}
                      <div className="muted small">
                        {dateTime(a.startsAt)} · serial {a.serialNo}
                      </div>
                    </div>
                    <div className="row">
                      <Badge value={a.status} />
                      {desk && ['BOOKED', 'CHECKED_IN', 'NEEDS_RESCHEDULE'].includes(a.status) && (
                        <ReasonButton action={cancel} vars={(reason) => ({ id: a.id, reason })}>
                          Cancel
                        </ReasonButton>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>None yet.</Empty>
            )}
            <h3>Tests</h3>
            {p.tests.length ? (
              <ul className="list">
                {p.tests.map((t: any) => (
                  <li key={t.id}>
                    <div>
                      {t.name}
                      <div className="muted small">
                        {t.branch} · {day(t.orderedAt)}
                      </div>
                      {t.results && <Results results={t.results} />}
                    </div>
                    <Badge value={t.status} />
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>None yet.</Empty>
            )}
          </Card>
          {me.role !== 'LAB_TECH' && (
            <Card title="Order tests">
              <div className="checks">
                {tests.data?.map((t) => (
                  <label key={t.id} className="row">
                    <input
                      type="checkbox"
                      checked={chosen.includes(t.id)}
                      onChange={(e) =>
                        setChosen(e.target.checked ? [...chosen, t.id] : chosen.filter((x) => x !== t.id))
                      }
                    />
                    {t.name} <span className="muted">{taka(t.price)}</span>
                  </label>
                ))}
              </div>
              {!me.branchId && (
                <select
                  aria-label="Collecting branch"
                  value={branchId}
                  onChange={(e) => setBranchId(e.target.value)}
                >
                  <option value="">Collecting branch…</option>
                  {branches.data?.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              )}
              <ErrorNote error={order.error} />
              {order.isSuccess && <p className="ok">Order placed and invoiced.</p>}
              <button
                disabled={!chosen.length || order.isPending || (!me.branchId && !branchId)}
                onClick={() => order.mutate()}
              >
                Place order
              </button>
            </Card>
          )}
        </div>
      )}
    </Loaded>
  );
}
