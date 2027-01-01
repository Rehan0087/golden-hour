import type { ApiError, CaseSummary } from '../api.ts';
import { OUTCOMES } from '../format.ts';

export function CaseStatus({ item }: { item: Pick<CaseSummary, 'status' | 'outcome' | 'isUrgent'> }) {
  if (item.isUrgent) return <span className="tag moving">Money still moving</span>;
  if (item.status === 'OPEN') return <span className="tag">In progress</span>;
  if (item.status === 'UNFINISHED') return <span className="tag">Run ended first</span>;
  const good = ['RECOVERED', 'PARTIAL'].includes(item.outcome ?? '');
  return <span className={`tag ${good ? 'frozen' : item.outcome === 'RELEASED' ? 'honest' : ''}`}>{OUTCOMES[item.outcome ?? ''] ?? 'Closed'}</span>;
}

export function Loading({ error }: { error: ApiError | null }) {
  return error ? <p className="problem" role="alert">{error.message}</p> : <p className="loading">Loading…</p>;
}

export function Stale({ error }: { error: ApiError | null }) {
  return error && <p className="problem" role="alert">{error.message} This page shows the last data that arrived.</p>;
}
