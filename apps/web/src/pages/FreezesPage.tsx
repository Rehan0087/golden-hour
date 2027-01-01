import { useState } from 'react';
import { Link } from 'wouter';
import { useApi } from '../api.ts';
import { clock, taka } from '../format.ts';
import { Loading, Stale } from '../parts/Status.tsx';

interface FreezeRow { freezeId: string; accountId: string; amount: number; kind: string; basis: string; status: string; expiresAt: string | null; caseUid: string; run: string }
interface PagedFreezes { items: FreezeRow[]; total: number; totalHeld: number; limit: number; offset: number; hasMore: boolean }
const HOLDS = ['STARTING', 'ACTIVE', 'UNDER_REVIEW'];
const STATUS: Record<string, string> = { STARTING: 'Starting', ACTIVE: 'Active', UNDER_REVIEW: 'Under review: the rule changed', LAPSED: 'Ended by itself', RELEASED: 'Lifted' };
const PAGE_SIZE = 50;

export function FreezesPage() {
  const [offset, setOffset] = useState(0);
  const { data: page, error } = useApi<PagedFreezes>(`/freezes?paged=1&limit=${PAGE_SIZE}&offset=${offset}`, 5_000);
  if (!page) return <Loading error={error} />;
  const data = page.items;
  const from = page.total ? offset + 1 : 0;
  const to = offset + data.length;
  return (
    <>
      <header className="page-head"><h1><em className="ice">{taka(page.totalHeld)}</em> is held by freezes</h1><p>Freezes that Golden Hour asked for. Each names the bank document that allows it.</p></header>
      <Stale error={error} />
      {!data.length ? <p className="empty">No freezes yet. They appear here when a bank accepts one.</p> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Account</th><th className="num">Amount</th><th>Kind</th><th>Status</th><th>Rule</th><th>Case</th></tr></thead>
          <tbody>{data.map((freeze) => <tr key={`${freeze.caseUid}${freeze.freezeId}`}>
            <td><code>{freeze.accountId}</code></td><td className="num">{taka(freeze.amount)}</td>
            <td>{freeze.kind === 'PERMANENT' ? 'For good' : `Temporary${freeze.expiresAt && HOLDS.includes(freeze.status) ? `, until about ${clock(freeze.expiresAt)}` : ''}`}</td>
            <td><span className={`tag ${HOLDS.includes(freeze.status) ? 'frozen' : ''}`}>{STATUS[freeze.status]}</span></td>
            <td><Link href={`/documents/${freeze.basis}`}>{freeze.basis}</Link></td><td><Link href={`/cases/${freeze.caseUid}`}>{freeze.run}, {freeze.freezeId}</Link></td>
          </tr>)}</tbody>
        </table></div>)}
      {page.total > PAGE_SIZE && (
        <nav className="pager" aria-label="Freezes pages">
          <span>Showing {from}–{to} of {page.total} freezes</span>
          <div className="row">
            <button className="quiet" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Previous</button>
            <button className="quiet" disabled={!page.hasMore} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</button>
          </div>
        </nav>
      )}
    </>
  );
}
