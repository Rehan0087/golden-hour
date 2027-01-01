import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import { useApi, type CaseSummary, type User } from '../api.ts';
import { clock, taka, usd } from '../format.ts';
import { CaseStatus, Loading, Stale } from '../parts/Status.tsx';

const FILTERS = {
  all: { label: 'All', keeps: () => true },
  urgent: { label: 'Urgent', keeps: (item: CaseSummary) => item.isUrgent },
  unsure: { label: 'Unsure', keeps: (item: CaseSummary) => item.unsure.length > 0 },
  open: { label: 'Open', keeps: (item: CaseSummary) => item.status === 'OPEN' },
};

export function CasesPage({ user }: { user: User }) {
  const { data, error } = useApi<CaseSummary[]>('/cases', 4_000);
  const [filter, setFilter] = useState<keyof typeof FILTERS>('all');
  // Urgent cases come first, then the newest.
  const shown = useMemo(() => data?.filter(FILTERS[filter].keeps).sort((a, b) => Number(b.isUrgent) - Number(a.isUrgent)), [data, filter]);
  if (!data) return <Loading error={error} />;
  const atRisk = data.reduce((sum, item) => sum + item.atRisk, 0);

  return (
    <>
      <header className="page-head">
        <h1>{atRisk ? <><em className="ember">{taka(atRisk)}</em> can still get away</> : 'No stolen money is on the move'}</h1>
        <p>{user.bank ? `Cases that involve ${user.bankName}. The service handles them by itself; nothing here waits for you.` : 'Cases across all banks.'}</p>
      </header>
      <Stale error={error} />
      <div className="filters" role="group" aria-label="Show">
        {Object.entries(FILTERS).map(([key, { label, keeps }]) => (
          <button key={key} className="chip" aria-pressed={filter === key} onClick={() => setFilter(key as keyof typeof FILTERS)}>{label} <b>{data.filter(keeps).length}</b></button>
        ))}
      </div>
      {!shown?.length ? <p className="empty">{data.length ? 'No case fits this filter.' : 'No cases yet. They appear here as soon as customers write.'}</p> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Case</th><th>Victim's or holder's bank</th><th className="num">Reported</th><th className="num">Frozen</th><th>Status</th><th className="num">AI cost</th></tr></thead>
          <tbody>{shown.map((item) => (
            <tr key={item.caseUid} className={item.isUrgent ? 'is-urgent' : ''}>
              <td><Link href={`/cases/${item.caseUid}`}>{item.kind === 'THEFT' ? 'Theft' : 'Release request'}{item.customer ? `, ${item.customer}` : ''}</Link>
                <small>{item.run} at {clock(item.openedAt)}{item.unsure.length > 0 && <span className="unsure" title={item.unsure.join('. ')}> Unsure: {item.unsure[0]}</span>}</small></td>
              <td>{item.homeBank}</td>
              <td className="num">{taka(item.kind === 'THEFT' ? item.lost : item.underReview)}</td>
              <td className="num">{item.frozen ? <b className="ice">{taka(item.frozen)}</b> : '–'}</td>
              <td><CaseStatus item={item} /></td>
              <td className="num">{usd(item.cost)}</td>
            </tr>))}</tbody>
        </table></div>
      )}
    </>
  );
}
