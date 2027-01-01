import { useCallback, useEffect, useRef, useState } from 'react';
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

export async function api<T>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body && { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, "The server can't be reached. Check your connection.");
  }
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, answer.error ?? 'Something went wrong. Try again.');
  return answer as T;
}

/** Names the browser tab, so that several open cases can be told apart. */
export function useTitle(title: string | undefined) {
  useEffect(() => {
    if (title) document.title = `${title} · Golden Hour`;
    return () => { document.title = 'Golden Hour'; };
  }, [title]);
}

/** Loads data and keeps it fresh without overlapping slow requests or letting stale route responses overwrite current state. */
export function useApi<T>(path: string, refreshMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const requestId = useRef(0);
  const activeAbort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    activeAbort.current?.abort();
    const controller = new AbortController();
    activeAbort.current = controller;
    const id = ++requestId.current;
    try {
      const fresh = await api<T>(path, 'GET', undefined, controller.signal);
      if (id !== requestId.current) return;
      setData(fresh);
      setError(null);
    } catch (problem) {
      if (problem instanceof DOMException && problem.name === 'AbortError') return;
      if (id !== requestId.current) return;
      setError(problem as ApiError);
      // Access can end at any moment, for example when a bank is suspended. Then nothing may stay on the screen.
      if ([401, 403].includes((problem as ApiError).status)) window.dispatchEvent(new Event('access-changed'));
    }
  }, [path]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setData(null);
    setError(null);

    const poll = async () => {
      await load();
      if (!stopped && refreshMs > 0) timer = setTimeout(() => void poll(), refreshMs);
    };
    void poll();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      activeAbort.current?.abort();
    };
  }, [load, refreshMs]);

  return { data, error, reload: load };
}
