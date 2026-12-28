import { useState, type FormEvent } from 'react';
import { Card, Empty, ErrorNote, Loaded } from '../components/ui';
import { api } from '../lib/api';
import { dateTime, taka } from '../lib/format';
import { useAction, useGet, type Me } from '../lib/hooks';

export function Billing({ me }: { me: Me }) {
  const [unpaid, setUnpaid] = useState(me.role !== 'PATIENT');
  const [selected, setSelected] = useState<string>();
  const list = useGet<any[]>(`/invoices${unpaid ? '?unpaid=true' : ''}`);
  return (
    <div className="grid side">
      <Card
        title="Invoices"
        actions={
          <label className="row">
            <input type="checkbox" checked={unpaid} onChange={(e) => setUnpaid(e.target.checked)} /> Unsettled
            only
          </label>
        }
      >
        <Loaded query={list}>
          {(rows) =>
            rows.length ? (
              <ul className="list">
                {rows.map((i) => (
                  <li key={i.id} className={selected === i.id ? 'selected' : ''}>
                    <button className="row-button" onClick={() => setSelected(i.id)}>
                      <strong>
                        {i.number} · {i.patientName}
                      </strong>
                      <span className="muted">
                        {taka(i.gross - i.discount)} ·{' '}
                        {i.due > 0 ? `due ${taka(i.due)}` : i.due < 0 ? `credit ${taka(-i.due)}` : 'settled'}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No invoices.</Empty>
            )
          }
        </Loaded>
      </Card>
      {selected ? (
        <Invoice key={selected} id={selected} me={me} />
      ) : (
        <Card>
          <Empty>Choose an invoice.</Empty>
        </Card>
      )}
    </div>
  );
}

function Invoice({ id, me }: { id: string; me: Me }) {
  const invoice = useGet<any>(`/invoices/${id}`);
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('CASH');
  const [reason, setReason] = useState('');
  const money = useAction(async (kind: 'payments' | 'refunds' | 'discount', key) => {
    const paisa = Math.round(Number(amount) * 100);
    await api(
      `/invoices/${id}/${kind}`,
      kind === 'discount'
        ? { amount: paisa, reason }
        : { amount: paisa, method, reason: reason || undefined },
      key,
    );
    setAmount('');
    setReason('');
  });
  return (
    <Loaded query={invoice}>
      {(i) => (
        <Card title={`${i.number} · ${i.patientName}`}>
          <table>
            <tbody>
              {i.lines.map((l: any, n: number) => (
                <tr key={n} className={l.voided ? 'voided' : ''}>
                  <td>{l.description}</td>
                  <td className="num">{taka(l.amount)}</td>
                </tr>
              ))}
              {i.discount > 0 && (
                <tr>
                  <td>Discount</td>
                  <td className="num">−{taka(i.discount)}</td>
                </tr>
              )}
              <tr>
                <td>Paid</td>
                <td className="num">{taka(i.paid)}</td>
              </tr>
              <tr>
                <th>{i.due < 0 ? 'Credit to return' : 'Due'}</th>
                <th className="num">{taka(Math.abs(i.due))}</th>
              </tr>
            </tbody>
          </table>
          {i.payments.length > 0 && (
            <>
              <h3>Ledger</h3>
              <ul className="list">
                {i.payments.map((p: any, n: number) => (
                  <li key={n}>
                    <div>
                      {p.kind === 'REFUND' ? 'Refund' : 'Payment'} · {p.method}
                      <div className="muted small">
                        {dateTime(p.createdAt)} {p.reason}
                      </div>
                    </div>
                    <span>
                      {p.kind === 'REFUND' ? '−' : ''}
                      {taka(p.amount)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {me.role !== 'PATIENT' && (
            <form
              className="stack"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                money.mutate('payments');
              }}
            >
              <h3>Record money</h3>
              <div className="row">
                <input
                  required
                  type="number"
                  min="0"
                  step="0.01"
                  placeholder="Amount (৳)"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
                <select aria-label="Method" value={method} onChange={(e) => setMethod(e.target.value)}>
                  <option value="CASH">Cash</option>
                  <option value="CARD">Card</option>
                  <option value="MOBILE">Mobile banking</option>
                </select>
              </div>
              <input
                placeholder="Reason (required for refunds and discounts)"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <ErrorNote error={money.error} />
              <div className="row">
                <button disabled={money.isPending || !amount}>Take payment</button>
                <button
                  type="button"
                  className="ghost"
                  disabled={money.isPending || !amount || reason.length < 3}
                  onClick={() => money.mutate('refunds')}
                >
                  Refund
                </button>
                <button
                  type="button"
                  className="ghost"
                  disabled={money.isPending || !amount || reason.length < 3}
                  onClick={() => money.mutate('discount')}
                >
                  Set discount
                </button>
              </div>
            </form>
          )}
        </Card>
      )}
    </Loaded>
  );
}
