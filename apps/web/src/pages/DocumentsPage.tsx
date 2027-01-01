import { useEffect, useRef, useState } from 'react';
import { Link } from 'wouter';
import { useApi, useTitle, type User } from '../api.ts';
import { Loading } from '../parts/Status.tsx';

interface DocumentRow { id: string; issuer: string; title: string; effective: string; replaces: string | null; isPdf: boolean; isReplaced: boolean; runId?: string | null }

export function DocumentsPage({ id, user }: { id?: string; user: User }) {
  const { data, error } = useApi<DocumentRow[]>('/documents');
  useTitle(id ?? 'Bank documents');
  const [search, setSearch] = useState('');
  const [issuer, setIssuer] = useState('ALL');
  if (!data) return <Loading error={error} />;
  const issuers = [...new Set(data.map((row) => row.issuer))].sort();
  const shown = data.filter((row) =>
    (issuer === 'ALL' || row.issuer === issuer) && `${row.id} ${row.title}`.toLowerCase().includes(search.toLowerCase()));
  return (
    <>
      <header className="page-head"><h1>Bank documents</h1><p>{user.bank ? `The rules of ${user.bankName} and the City Banking Office.` : 'The rules of all banks.'} They can be read here, but not changed.{user.bank && ' To tell customers something new, write a notice.'}</p></header>
      <div className="library">
        <div>
          <label className="search">Find a document<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
          {!user.bank && issuers.length > 1 && (
            <label className="search">Issuer<select value={issuer} onChange={(event) => setIssuer(event.target.value)}>
              <option value="ALL">All issuers ({data.length})</option>
              {issuers.map((code) => <option key={code} value={code}>{code}</option>)}
            </select></label>
          )}
          <ul className="doc-list">{shown.map((row) => <li key={`${row.id}-${row.runId ?? 'lib'}`}><Link href={`/documents/${row.id}`} aria-current={row.id === id ? 'page' : undefined}><b>{row.title}</b><small>{row.id}, in force from {row.effective}{row.isReplaced && <span className="unsure"> Replaced</span>}{row.runId && <> <span className="tag">Rule change ({row.runId})</span></>}</small></Link></li>)}
            {!shown.length && <li className="empty">{data.length ? 'No document fits this search.' : 'The documents have not been loaded from the city yet.'}</li>}</ul></div>
        {id ? <Document id={id} /> : <p className="empty">Choose a document to read it.</p>}
      </div>
    </>
  );
}

/** The documents use simple marks for headings and bold text. Here they would only be in the way. */
const plain = (body: string) => body.replaceAll('**', '').replace(/^#+ /gm, '');

function Document({ id }: { id: string }) {
  const { data, error } = useApi<DocumentRow & { body: string | null }>(`/documents/${id}`);
  const paper = useRef<HTMLElement>(null);
  const isLoaded = data !== null;
  // On a narrow screen the document stands below the list, so bring it into view.
  useEffect(() => {
    if (isLoaded && window.matchMedia('(max-width: 60rem)').matches) paper.current?.scrollIntoView({ block: 'start' });
  }, [id, isLoaded]);
  if (!data) return <Loading error={error} />;
  return (
    <article className="paper" ref={paper}>
      <h2>{data.title}</h2>
      <p className="meta">{data.id}, in force from {data.effective}{data.replaces && `, replaces ${data.replaces}`}{data.runId && `, mid-run rule change for ${data.runId} only`}{data.isPdf && <> <a href={`/api/documents/${id}/pdf`} target="_blank" rel="noreferrer">Open the original PDF</a></>}</p>
      {data.body ? <pre>{plain(data.body)}</pre> : <p>This is a scan. Open the original PDF to read it.</p>}
    </article>
  );
}
