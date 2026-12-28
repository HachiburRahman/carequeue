import { useState, type FormEvent } from 'react';
import { Badge, Card, Empty, ErrorNote, Loaded, ReasonButton } from '../components/ui';
import { api } from '../lib/api';
import { dateTime, label } from '../lib/format';
import { useAction, useGet, type Me } from '../lib/hooks';
import { Results } from './patient';

const STAGES = ['', 'ORDERED', 'SAMPLE_COLLECTED', 'IN_PROCESSING', 'AWAITING_REVIEW', 'RELEASED'];

export function Lab({ me }: { me: Me }) {
  const [stage, setStage] = useState(me.role === 'PATHOLOGIST' ? 'AWAITING_REVIEW' : '');
  const [selected, setSelected] = useState<string>();
  const list = useGet<any[]>(`/lab/worklist${stage && `?status=${stage}`}`);
  const clinical = me.role !== 'RECEPTIONIST';
  return (
    <div className="grid side">
      <Card
        title="Worklist"
        actions={
          <select aria-label="Stage" value={stage} onChange={(e) => setStage(e.target.value)}>
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {s ? label(s) : 'All open'}
              </option>
            ))}
          </select>
        }
      >
        <Loaded query={list}>
          {(rows) =>
            rows.length ? (
              <ul className="list">
                {rows.map((i) => (
                  <li key={i.id} className={selected === i.id ? 'selected' : ''}>
                    <button className="row-button" onClick={() => clinical && setSelected(i.id)}>
                      <strong>{i.testName}</strong>
                      <span className="muted">
                        {i.patientName} · {i.mrn} · {i.barcode ?? 'no sample'}
                      </span>
                      <span className="row">
                        <Badge value={i.status} />
                        {i.overdue && <span className="badge bad">Overdue</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>Nothing at this stage.</Empty>
            )
          }
        </Loaded>
      </Card>
      {selected ? (
        <Item key={selected} id={selected} me={me} />
      ) : (
        <Card>
          <Empty>{clinical ? 'Choose a test.' : 'Sample progress for your branch.'}</Empty>
        </Card>
      )}
    </div>
  );
}

function Item({ id, me }: { id: string; me: Me }) {
  const item = useGet<any>(`/order-items/${id}`);
  const act = useAction((v: { step: string; body: object }) => api(`/order-items/${id}/${v.step}`, v.body));
  return (
    <Loaded query={item}>
      {(i) => {
        const tech = me.role === 'LAB_TECH';
        const reviewer = me.role === 'PATHOLOGIST';
        const step = (name: string, extra: object = {}) => ({
          step: name,
          body: { version: i.version, ...extra },
        });
        return (
          <Card title={`${i.testName} · ${i.patientName}`} actions={<Badge value={i.status} />}>
            <p className="muted">
              {i.mrn} · {i.barcode ?? 'sample not collected'}
            </p>
            <ErrorNote error={act.error} />
            <div className="row">
              {tech && i.status === 'ORDERED' && (
                <button onClick={() => act.mutate(step('collect'))}>Sample collected</button>
              )}
              {tech && i.status === 'SAMPLE_COLLECTED' && (
                <button onClick={() => act.mutate(step('process'))}>Start analysis</button>
              )}
              {(tech || reviewer) && ['SAMPLE_COLLECTED', 'IN_PROCESSING'].includes(i.status) && (
                <ReasonButton
                  action={act}
                  prompt="Why is it unusable?"
                  vars={(reason) => step('reject-sample', { reason })}
                >
                  Reject sample
                </ReasonButton>
              )}
              {reviewer && i.status === 'AWAITING_REVIEW' && (
                <>
                  <button onClick={() => act.mutate(step('approve'))}>Approve and release</button>
                  <ReasonButton
                    action={act}
                    prompt="What should be checked?"
                    vars={(note) => step('return', { note })}
                  >
                    Return to lab
                  </ReasonButton>
                </>
              )}
            </div>
            {(tech || reviewer) && ['IN_PROCESSING', 'RELEASED'].includes(i.status) && (
              <ResultForm key={i.version} item={i} action={act} />
            )}
            {i.reports.map((r: any) => (
              <div key={r.versionNo} className="report">
                <h3>
                  Version {r.versionNo} <Badge value={r.status} />
                </h3>
                <p className="muted small">
                  Entered by {r.enteredBy}
                  {r.approvedBy && ` · approved by ${r.approvedBy}`}
                  {r.amendReason && ` · amendment: ${r.amendReason}`}
                  {r.reviewNote && ` · returned: ${r.reviewNote}`}
                </p>
                <Results results={r.results} />
              </div>
            ))}
            <h3>History</h3>
            <ol className="timeline">
              {i.history.map((h: any, n: number) => (
                <li key={n}>
                  {label(h.action.replace('test.', '').toUpperCase())}{' '}
                  <span className="muted small">
                    {h.by} · {dateTime(h.at)}
                  </span>
                </li>
              ))}
            </ol>
          </Card>
        );
      }}
    </Loaded>
  );
}

function ResultForm({
  item,
  action,
}: {
  item: any;
  action: ReturnType<typeof useAction<{ step: string; body: object }>>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [comments, setComments] = useState('');
  const [reason, setReason] = useState('');
  const amending = item.status === 'RELEASED';
  const [open, setOpen] = useState(!amending);
  if (!open)
    return (
      <p>
        <button className="ghost" onClick={() => setOpen(true)}>
          Amend this report
        </button>
      </p>
    );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    action.mutate({
      step: 'results',
      body: {
        version: item.version,
        values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)])),
        comments: comments || undefined,
        amendReason: amending ? reason : undefined,
      },
    });
  };
  return (
    <form className="stack" onSubmit={submit}>
      <h3>{amending ? 'Amendment' : 'Enter results'}</h3>
      {item.parameters.map((p: any) => (
        <label key={p.name}>
          {p.name} ({p.unit}, {p.low}–{p.high})
          <input
            required
            type="number"
            step="any"
            value={values[p.name] ?? ''}
            onChange={(e) => setValues({ ...values, [p.name]: e.target.value })}
          />
        </label>
      ))}
      <textarea
        placeholder="Comments (optional)"
        value={comments}
        onChange={(e) => setComments(e.target.value)}
      />
      {amending && (
        <input
          required
          minLength={3}
          placeholder="Why is it being amended?"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      )}
      <button disabled={action.isPending}>Submit for review</button>
    </form>
  );
}
