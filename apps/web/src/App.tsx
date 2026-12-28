import { useQueryClient } from '@tanstack/react-query';
import { Navigate, NavLink, Route, Routes } from 'react-router';
import { ErrorNote } from './components/ui';
import { api, ApiError } from './lib/api';
import { label } from './lib/format';
import { useGet, useLiveUpdates, type Me } from './lib/hooks';
import { Audit, Dashboard } from './pages/admin';
import { Billing } from './pages/billing';
import { Lab } from './pages/lab';
import { Login } from './pages/Login';
import { Book, MyReports, MyVisits } from './pages/patient';
import { Patients } from './pages/patients';
import { QueueBoard } from './pages/queue';

/** What each role can reach. The server enforces the same rules independently. */
function pagesFor(me: Me): [path: string, title: string, element: React.ReactNode][] {
  const queue = <QueueBoard me={me} />;
  const patients = <Patients me={me} />;
  const lab = <Lab me={me} />;
  const billing = <Billing me={me} />;
  switch (me.role) {
    case 'PATIENT':
      return [
        ['/', 'My visits', <MyVisits />],
        ['/book', 'Book', <Book />],
        ['/reports', 'Reports', <MyReports />],
        ['/bills', 'Bills', billing],
      ];
    case 'RECEPTIONIST':
      return [
        ['/', 'Queue', queue],
        ['/patients', 'Patients', patients],
        ['/billing', 'Billing', billing],
        ['/lab', 'Lab status', lab],
      ];
    case 'DOCTOR':
      return [
        ['/', 'My queue', queue],
        ['/patients', 'Patients', patients],
      ];
    case 'LAB_TECH':
    case 'PATHOLOGIST':
      return [['/', 'Laboratory', lab]];
    case 'ADMIN':
      return [
        ['/', 'Dashboard', <Dashboard />],
        ['/queue', 'Queue', queue],
        ['/patients', 'Patients', patients],
        ['/billing', 'Billing', billing],
        ['/lab', 'Lab', lab],
        ['/audit', 'Audit', <Audit />],
      ];
  }
}

export function App() {
  const me = useGet<Me>('/auth/me');
  // A 401 on refetch means the session ended, even though older data is still cached.
  if (me.error instanceof ApiError && me.error.status === 401) return <Login />;
  if (me.data) return <Shell key={me.data.id} me={me.data} />;
  if (me.error)
    return (
      <main className="login">
        <ErrorNote error={me.error} />
        <button onClick={() => me.refetch()}>Try again</button>
      </main>
    );
  return <p className="empty">Loading…</p>;
}

function Shell({ me }: { me: Me }) {
  const online = useLiveUpdates();
  const client = useQueryClient();
  const pages = pagesFor(me);
  const signOut = async () => {
    await api('/auth/logout', {}).catch(() => {});
    client.clear(); // no patient data left behind for the next person at this screen
    location.assign('/');
  };
  return (
    <>
      <header className="top">
        <span className="brand">CareQueue</span>
        <nav>
          {pages.map(([path, title]) => (
            <NavLink key={path} to={path} end={path === '/'}>
              {title}
            </NavLink>
          ))}
        </nav>
        <div className="row">
          <span
            className={online ? 'live-dot' : 'live-dot off'}
            title={online ? 'Live updates on' : 'Reconnecting…'}
          />
          <span className="small">
            {me.name} · {label(me.role)}
          </span>
          <button className="ghost" onClick={signOut}>
            Sign out
          </button>
        </div>
      </header>
      {!online && <p className="offline">Connection lost. What you see may be out of date; reconnecting…</p>}
      <main className="page">
        <Routes>
          {pages.map(([path, , element]) => (
            <Route key={path} path={path} element={element} />
          ))}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </>
  );
}
