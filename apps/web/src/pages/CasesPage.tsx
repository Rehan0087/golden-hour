import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import { useApi, useTitle, type CaseSummary, type User } from '../api.ts';
import { clock, taka, usd } from '../format.ts';
import { FrozenShare } from '../parts/MoneyBar.tsx';
import { CaseStatus, Loading, Stale } from '../parts/Status.tsx';

const FILTERS = {
  all: { label: 'All', keeps: () => true },
  urgent: { label: 'Urgent', keeps: (item: CaseSummary) => item.isUrgent },
  unsure: { label: 'Unsure', keeps: (item: CaseSummary) => item.unsure.length > 0 },
  open: { label: 'Open', keeps: (item: CaseSummary) => item.status === 'OPEN' },
};

interface PagedCases {
  items: CaseSummary[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

const PAGE_SIZE = 50;

export function CasesPage({ user }: { user: User }) {
  useTitle('Cases');
  const [offset, setOffset] = useState(0);
  const { data: page, error } = useApi<PagedCases>(`/cases?paged=1&limit=${PAGE_SIZE}&offset=${offset}`, 4_000);
  const [filter, setFilter] = useState<keyof typeof FILTERS>('all');
  const [runFilter, setRunFilter] = useState('ALL');
  const [kindFilter, setKindFilter] = useState<'ALL' | 'THEFT' | 'RELEASE'>('ALL');
  const turnTo = (next: number) => { setOffset(next); setRunFilter('ALL'); };
  const data = page?.items ?? null;
  const runs = useMemo(() => [...new Set((data ?? []).map((item) => item.run))], [data]);
  const scoped = useMemo(() => (data ?? []).filter((item) =>
    (runFilter === 'ALL' || item.run === runFilter) && (kindFilter === 'ALL' || item.kind === kindFilter)), [data, runFilter, kindFilter]);
  // Urgent cases come first ordered by money at risk, then the newest.
  const shown = useMemo(() => [...scoped.filter(FILTERS[filter].keeps)]
    .sort((a, b) => Number(b.isUrgent) - Number(a.isUrgent) || b.atRisk - a.atRisk), [scoped, filter]);
  if (!page || !data) return <Loading error={error} />;
  const atRisk = scoped.reduce((sum, item) => sum + item.atRisk, 0);
  const from = page.total ? offset + 1 : 0;
  const to = offset + data.length;

  return (
    <>
      <header className="page-head">
        <h1>{atRisk ? <><em className="ember">{taka(atRisk)}</em> can still get away</> : 'No stolen money is on the move'}</h1>
        <p>{user.bank ? `Cases that involve ${user.bankName}. The service handles them by itself; nothing here waits for you.` : 'Cases across all banks.'}{page.total > PAGE_SIZE && ' The amount above and the filters cover this page of the list.'}</p>
      </header>
      <Stale error={error} />
      <div className="filters" role="group" aria-label="Show">
        {Object.entries(FILTERS).map(([key, { label, keeps }]) => (
          <button key={key} className="chip" aria-pressed={filter === key} onClick={() => setFilter(key as keyof typeof FILTERS)}>{label} <b>{scoped.filter(keeps).length}</b></button>
        ))}
        {runs.length > 1 && (
          <select className="filter-select" aria-label="Filter by run" value={runFilter} onChange={(event) => setRunFilter(event.target.value)}>
            <option value="ALL">All runs</option>
            {runs.map((run) => <option key={run} value={run}>{run}</option>)}
          </select>
        )}
        <select className="filter-select" aria-label="Filter by type" value={kindFilter} onChange={(event) => setKindFilter(event.target.value as 'ALL' | 'THEFT' | 'RELEASE')}>
          <option value="ALL">All types</option>
          <option value="THEFT">Thefts only</option>
          <option value="RELEASE">Release requests only</option>
        </select>
      </div>
      {!shown.length ? <p className="empty">{page.total ? 'No case fits this filter on this page.' : 'No cases yet. They appear here as soon as customers write.'}</p> : (
        <div className="table-wrap"><table className="stack case-list">
          <thead><tr><th>Case</th><th>Bank</th><th className="num">Reported</th><th className="num">Frozen</th><th>Status</th><th className="num">AI cost</th></tr></thead>
          <tbody>{shown.map((item) => (
            <tr key={item.caseUid} className={item.isUrgent ? 'is-urgent' : ''}>
              <td><Link href={`/cases/${item.caseUid}`}>{item.kind === 'THEFT' ? 'Theft' : 'Release request'}{item.customer ? `, ${item.customer}` : ''}</Link>
                <small>{item.run} at {clock(item.openedAt)}{item.unsure.length > 0 && <span className="unsure-tag" title={item.unsure.join('. ')}>Unsure</span>}</small></td>
              <td data-label="Bank">{item.homeBank}</td>
              <td className="num" data-label="Reported">{taka(item.kind === 'THEFT' ? item.lost : item.underReview)}</td>
              <td className="num" data-label="Frozen">{item.frozen ? <b className="ice">{taka(item.frozen)}</b> : '–'}{item.kind === 'THEFT' && item.outcome !== 'REJECTED' && <FrozenShare frozen={item.frozen} lost={item.lost} />}</td>
              <td data-label="Status"><CaseStatus item={item} /></td>
              <td className="num" data-label="AI cost">{usd(item.cost)}</td>
            </tr>))}</tbody>
        </table></div>
      )}
      {page.total > PAGE_SIZE && (
        <nav className="pager" aria-label="Cases pages">
          <span>Showing {from}–{to} of {page.total} cases</span>
          <div className="row">
            <button className="quiet" disabled={offset === 0} onClick={() => turnTo(Math.max(0, offset - PAGE_SIZE))}>Previous</button>
            <button className="quiet" disabled={!page.hasMore} onClick={() => turnTo(offset + PAGE_SIZE)}>Next</button>
          </div>
        </nav>
      )}
    </>
  );
}
