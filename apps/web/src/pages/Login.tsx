import { useState, type FormEvent } from 'react';
import { ErrorNote } from '../components/ui';
import { api } from '../lib/api';
import { useAction } from '../lib/hooks';

const DEMO = [
  ['Patient', '01700000001'],
  ['Reception', 'reception.dhanmondi@carequeue.test'],
  ['Doctor', 'dr.rahman@carequeue.test'],
  ['Lab', 'lab.dhanmondi@carequeue.test'],
  ['Pathologist', 'pathologist@carequeue.test'],
  ['Manager', 'admin@carequeue.test'],
];

export function Login() {
  const [activating, setActivating] = useState(false);
  const [form, setForm] = useState({ login: '', password: '', code: '' });
  const submit = useAction(async () => {
    if (activating)
      await api('/auth/activate', { phone: form.login, code: form.code, password: form.password });
    else await api('/auth/login', { login: form.login, password: form.password });
  });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm({ ...form, [key]: e.target.value });
  return (
    <main className="login">
      <div>
        <p className="brand">CareQueue</p>
        <h1>Know your turn before you travel.</h1>
        <p className="muted">Appointments, live queues and lab reports across every branch.</p>
      </div>
      <form
        className="card stack"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          submit.mutate();
        }}
      >
        <h2>{activating ? 'Activate your patient account' : 'Sign in'}</h2>
        <label>
          {activating ? 'Mobile number' : 'Email or mobile number'}
          <input required value={form.login} onChange={set('login')} autoComplete="username" />
        </label>
        {activating && (
          <label>
            Code from the front desk
            <input required minLength={8} maxLength={8} value={form.code} onChange={set('code')} />
          </label>
        )}
        <label>
          {activating ? 'Choose a password' : 'Password'}
          <input
            required
            type="password"
            minLength={8}
            value={form.password}
            onChange={set('password')}
            autoComplete={activating ? 'new-password' : 'current-password'}
          />
        </label>
        <ErrorNote error={submit.error} />
        <button disabled={submit.isPending}>{activating ? 'Activate' : 'Sign in'}</button>
        <button type="button" className="link" onClick={() => setActivating(!activating)}>
          {activating ? 'I already have an account' : 'First time? Use your activation code'}
        </button>
        {!activating && (
          <div className="demo">
            <span className="muted">Demo accounts (password Demo@12345):</span>
            <div className="row">
              {DEMO.map(([name, login]) => (
                <button key={name} type="button" className="chip" onClick={() => setForm({ ...form, login })}>
                  {name}
                </button>
              ))}
            </div>
          </div>
        )}
      </form>
    </main>
  );
}
