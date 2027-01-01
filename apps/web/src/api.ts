import { useCallback, useEffect, useState } from 'react';
import type { User } from '../../server/src/portal/accounts.ts';
import type { CaseView, caseSummary } from '../../server/src/portal/visibility.ts';

export type { CaseView, User };
export type CaseSummary = ReturnType<typeof caseSummary>;

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(`/api${path}`, { method, headers: body && { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
    .catch(() => { throw new ApiError(0, "The server can't be reached. Check your connection."); });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, answer.error ?? 'Something went wrong. Try again.');
  return answer as T;
}

/** Loads data and keeps it fresh. While a reload fails, the last good data stays on the page. */
export function useApi<T>(path: string, refreshMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const reload = useCallback(async () => {
    try {
      setData(await api<T>(path));
      setError(null);
    } catch (problem) {
      setError(problem as ApiError);
      // Access can end at any moment, for example when a bank is suspended. Then nothing may stay on the screen.
      if ([401, 403].includes((problem as ApiError).status)) window.dispatchEvent(new Event('access-changed'));
    }
  }, [path]);
  useEffect(() => {
    setData(null);
    void reload();
    if (!refreshMs) return;
    const timer = setInterval(reload, refreshMs);
    return () => clearInterval(timer);
  }, [reload, refreshMs]);
  return { data, error, reload };
}
