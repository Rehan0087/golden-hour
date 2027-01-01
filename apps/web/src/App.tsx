import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, Redirect, Route, Switch, useLocation } from 'wouter';
import { api, ApiError, type User } from './api.ts';
import { AdminPage } from './pages/AdminPage.tsx';
import { CasePage } from './pages/CasePage.tsx';
import { CasesPage } from './pages/CasesPage.tsx';
import { DocumentsPage } from './pages/DocumentsPage.tsx';
import { FreezesPage } from './pages/FreezesPage.tsx';
import { NoticesPage } from './pages/NoticesPage.tsx';
import { SignInPage } from './pages/SignInPage.tsx';
import { ErrorBoundary } from './parts/ErrorBoundary.tsx';

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [problem, setProblem] = useState('');
  const [location] = useLocation();
  // Only a 401 means "signed out". After a short outage, such as a restart, the session still works.
  const refresh = useCallback(() => api<User>('/me').then((found) => { setUser(found); setProblem(''); }, (error: Error) => {
    if (error instanceof ApiError && error.status === 401) setUser(null);
    else setProblem(error.message);
  }), []);
  useEffect(() => {
    void refresh();
    window.addEventListener('access-changed', refresh);
    return () => window.removeEventListener('access-changed', refresh);
  }, [refresh]);

  useEffect(() => {
    if (!problem) return;
    const timer = setInterval(() => void refresh(), 5_000);
    return () => clearInterval(timer);
  }, [problem, refresh]);

  if (user === undefined) return problem
    ? <div className="gate"><section className="gate-card"><h1>Golden Hour can't be reached</h1><p role="alert">{problem} We try again every few seconds.</p><button onClick={() => void refresh()}>Try now</button></section></div>
    : <p className="loading">Opening…</p>;
  if (user === null) return <SignInPage onSignedIn={setUser} />;
  const signOut = () => api('/logout', 'POST').finally(() => setUser(null));
  if (user.access !== 'OPEN') return <ClosedPortal user={user} onCheck={refresh} onSignOut={signOut} />;

  return (
    <div className="shell">
      <Sidebar user={user} onSignOut={signOut} />
      <main>
        <ErrorBoundary resetKey={location}><Switch>
          {user.role === 'ADMIN' && <Route path="/"><AdminPage /></Route>}
          <Route path="/cases"><CasesPage user={user} /></Route>
          <Route path="/cases/:id">{({ id }) => <CasePage id={id} user={user} />}</Route>
          <Route path="/freezes"><FreezesPage /></Route>
          <Route path="/documents/:id?">{({ id }) => <DocumentsPage id={id} user={user} />}</Route>
          {user.role === 'OFFICER' && <Route path="/notices"><NoticesPage /></Route>}
          <Route><Redirect to={user.role === 'ADMIN' ? '/' : '/cases'} /></Route>
        </Switch></ErrorBoundary>
      </main>
    </div>
  );
}

function Sidebar({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  return (
    <nav className="sidebar" aria-label="Main">
      <p className="brand"><span className="brand-mark" aria-hidden="true" />Golden Hour</p>
      <div className="nav-links">
        {user.role === 'ADMIN' && <NavLink to="/">Banks and activity</NavLink>}
        <NavLink to="/cases">Cases</NavLink>
        <NavLink to="/freezes">Freezes</NavLink>
        <NavLink to="/documents">Bank documents</NavLink>
        {user.role === 'OFFICER' && <NavLink to="/notices">Our notices</NavLink>}
      </div>
      <div className="who">
        <strong>{user.bankName ?? 'Golden Hour admin'}</strong>
        <span>{user.email}</span>
        <button className="quiet" onClick={onSignOut}>Sign out</button>
      </div>
    </nav>
  );
}

function NavLink({ to, children }: { to: string; children: ReactNode }) {
  const [location] = useLocation();
  const isHere = to === '/' ? location === '/' : location.startsWith(to);
  return <Link href={to} aria-current={isHere ? 'page' : undefined}>{children}</Link>;
}

function ClosedPortal({ user, onCheck, onSignOut }: { user: User; onCheck: () => void; onSignOut: () => void }) {
  const isSuspended = user.access === 'SUSPENDED';
  return (
    <div className="gate">
      <section className="gate-card">
        <h1>{isSuspended ? `${user.bankName}'s portal is suspended` : 'Waiting for approval'}</h1>
        <p>{isSuspended
          ? 'You can\'t see cases, documents or notices until Golden Hour opens the portal again. Cases about your bank go on being handled.'
          : `Golden Hour still has to approve your account for ${user.bankName}. Until then, no cases are shown.`}</p>
        <div className="row"><button onClick={onCheck}>Check again</button><button className="quiet" onClick={onSignOut}>Sign out</button></div>
      </section>
    </div>
  );
}
