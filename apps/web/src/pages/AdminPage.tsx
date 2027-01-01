import { useState } from 'react';
import { api, useApi, useTitle } from '../api.ts';
import { dateTime, taka, usd, words } from '../format.ts';
import { Loading, Stale } from '../parts/Status.tsx';

interface Overview {
  banks: { bank: string; name: string; status: string; officers: number; cases: number; activeFreezes: number }[];
  signUps: { userId: string; name: string; email: string; bankName: string; createdAt: string }[];
  cost: { total: number; calls: number; failed: number };
  purposes: { purpose: string; model: string; calls: number; cost: number; averageMs: number }[];
  failures: { run: string | null; at: string; what: string; why: string | null }[];
  runs: { run: string; status: string; at: string; messages: number; cases: number; closed: number; frozen: number; cost: number }[];
  documentsLoaded: number;
}
const STATUS: Record<string, string> = { NOT_JOINED: 'Not signed up', PENDING: 'Waiting for approval', APPROVED: 'Approved', SUSPENDED: 'Suspended' };
const RUN_STATUS: Record<string, string> = { JOINING: 'Connecting', RUNNING: 'Running', ENDED: 'Finished', GONE: 'Server replaced' };

/** The newest run in one sentence, because that is what an administrator checks first. */
function headline({ runs, failures }: Overview) {
  const latest = runs[0];
  if (!latest) return <>Ready. Waiting for the first run</>;
  const isDone = latest.cases > 0 && latest.closed === latest.cases;
  return <>{latest.run}: {latest.closed} of {latest.cases} cases closed{latest.frozen > 0 && <>, <em className="ice">{taka(latest.frozen)}</em> frozen</>}{!isDone && latest.status === 'RUNNING' && failures.length === 0 ? '. All well' : ''}</>;
}

export function AdminPage() {
  const { data, error, reload } = useApi<Overview>('/admin/overview', 4_000);
  useTitle('Banks and activity');
  const [problem, setProblem] = useState('');
  const [busyPath, setBusyPath] = useState<string | null>(null);
  if (!data) return <Loading error={error} />;
  const change = (path: string, question?: string) => {
    if (question && !window.confirm(question)) return;
    setBusyPath(path);
    void api(`/admin/${path}`, 'POST')
      .then(() => { setProblem(''); return reload(); }, (failure: Error) => setProblem(failure.message))
      .finally(() => setBusyPath(null));
  };
  return (
    <>
      <header className="page-head">
        <h1>{headline(data)}</h1>
        <p>Suspending a bank closes its portal only. Its cases go on. Bank library: <b>{data.documentsLoaded}</b> documents loaded.</p>
      </header>
      <Stale error={error} />{problem && <p className="problem" role="alert">{problem}</p>}
      {data.signUps.length > 0 && <section className="part attention"><h2>People waiting for approval</h2>
        <ul className="plain">{data.signUps.map((person) => <li key={person.userId} className="split"><span><b>{person.name}</b> for {person.bankName}<br /><small>{person.email}, {dateTime(person.createdAt)}</small></span>
          <span className="row"><button disabled={busyPath !== null} onClick={() => change(`signups/${person.userId}/approve`)}>Approve {person.name}</button><button className="quiet" disabled={busyPath !== null} onClick={() => change(`signups/${person.userId}/reject`, `Reject ${person.name}? Their sign-up is deleted.`)}>Reject</button></span></li>)}</ul></section>}
      <div className="columns admin">
        <div>
          <section className="part"><h2>Banks</h2><div className="table-wrap"><table className="stack banks">
            <thead><tr><th>Bank</th><th>Portal</th><th className="num">Officers</th><th className="num">Customer cases</th><th className="num">Freezes</th><th><span className="sr">Change</span></th></tr></thead>
            <tbody>{data.banks.map((bank) => <tr key={bank.bank}><td>{bank.name} <small>{bank.bank}</small></td><td data-label="Portal"><span className={`tag ${bank.status === 'APPROVED' ? 'honest' : bank.status === 'SUSPENDED' ? 'moving' : ''}`}>{STATUS[bank.status]}</span></td><td className="num" data-label="Officers">{bank.officers}</td><td className="num" data-label="Cases">{bank.cases}</td><td className="num" data-label="Freezes">{bank.activeFreezes}</td>
              <td>{bank.status === 'APPROVED' ? <button className="quiet" disabled={busyPath !== null} onClick={() => change(`banks/${bank.bank}/suspend`, `Suspend ${bank.name}? Its officers lose access at once.`)}>Suspend</button> : bank.status !== 'NOT_JOINED' && <button className="quiet" disabled={busyPath !== null} onClick={() => change(`banks/${bank.bank}/approve`)}>{bank.status === 'SUSPENDED' ? 'Open again' : 'Approve'}</button>}</td></tr>)}</tbody></table></div></section>
          <section className="part"><h2>Runs</h2>{!data.runs.length ? <p className="empty">No run has reached this service yet.</p> : <div className="table-wrap"><table>
            <thead><tr><th>Run</th><th>Status</th><th className="num">Messages</th><th className="num">Cases closed</th><th className="num">Frozen</th><th className="num">AI cost</th></tr></thead>
            <tbody>{data.runs.map((run) => <tr key={run.run + run.at}><td>{run.run} <small>{dateTime(run.at)}</small></td><td>{RUN_STATUS[run.status]}</td><td className="num">{run.messages}</td><td className="num">{run.closed} of {run.cases}</td><td className="num">{run.frozen ? <b className="ice">{taka(run.frozen)}</b> : '–'}</td><td className="num">{usd(run.cost)}</td></tr>)}</tbody></table></div>}</section>
        </div>
        <div>
          <section className="part"><h2>AI cost</h2><p><b className="big">{usd(data.cost.total)}</b> for {data.cost.calls.toLocaleString('en-IN')} requests{data.cost.failed > 0 && `, of which ${data.cost.failed} failed`}. The cost of each case is on the Cases page.</p>
            <ul className="plain">{data.purposes.map((row) => <li key={row.purpose + row.model} className="split"><span>{row.purpose}<br /><small>{row.model}, {(row.averageMs / 1000).toFixed(1)} s on average</small></span><span className="num">{usd(row.cost)}<br /><small>{row.calls} times</small></span></li>)}</ul></section>
          <section className="part"><h2>What failed</h2><p className="hint">The service retries or works around these by itself.</p>{!data.failures.length ? <p className="empty">Nothing has failed.</p> : <ul className="plain failures">{data.failures.map((failure, index) => <li key={index}><b>{failure.what}</b><br /><small>{failure.run ?? 'Outside a run'}, {dateTime(failure.at)}</small><br />{failure.why && words(failure.why)}</li>)}</ul>}</section>
        </div>
      </div>
    </>
  );
}
