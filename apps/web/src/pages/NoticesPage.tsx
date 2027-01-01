import { useState, type FormEvent } from 'react';
import { api, useApi } from '../api.ts';
import { dateTime } from '../format.ts';
import { Loading } from '../parts/Status.tsx';

interface Notice { id: number; title: string; body: string; updatedAt: string; writtenBy: string | null }

export function NoticesPage() {
  const { data, error, reload } = useApi<Notice[]>('/notices');
  const [editing, setEditing] = useState<number | null>(null);
  const [message, setMessage] = useState('');
  if (!data) return <Loading error={error} />;
  const done = (text: string) => { setMessage(text); setEditing(null); void reload(); };
  const remove = (notice: Notice) => api(`/notices/${notice.id}`, 'DELETE').then(() => done(`"${notice.title}" is removed. Answers no longer use it.`), (problem: Error) => setMessage(problem.message));
  return (
    <>
      <header className="page-head"><h1>Our notices</h1><p>Short news for your customers, such as new opening hours. The next answer uses a change at once. Notices only help to answer questions: they never allow a freeze.</p></header>
      {message && <p className="done" role="status">{message}</p>}
      <div className="columns">
        <div>{!data.length && <p className="empty">You have no notices. Write the first one on this page.</p>}
          {data.map((notice) => <section key={notice.id} className="part">{editing === notice.id
            ? <NoticeForm notice={notice} onDone={() => done('The notice is replaced. The next answer uses the new text.')} onCancel={() => setEditing(null)} />
            : <><h2>{notice.title}</h2><p className="notice-body">{notice.body}</p><p className="meta">{notice.writtenBy}, {dateTime(notice.updatedAt)}</p>
              <div className="row"><button className="quiet" onClick={() => setEditing(notice.id)}>Replace</button><button className="quiet" onClick={() => remove(notice)}>Remove</button></div></>}</section>)}</div>
        <section className="part"><h2>Add a notice</h2><NoticeForm onDone={() => done('The notice is added. The next answer can use it.')} /></section>
      </div>
    </>
  );
}

function NoticeForm({ notice, onDone, onCancel }: { notice?: Notice; onDone: () => void; onCancel?: () => void }) {
  const [problem, setProblem] = useState('');
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await api(notice ? `/notices/${notice.id}` : '/notices', notice ? 'PUT' : 'POST', Object.fromEntries(new FormData(form)));
      form.reset();
      setProblem('');
      onDone();
    } catch (error) { setProblem((error as Error).message); }
  };
  return (
    <form onSubmit={save}>
      <label>Title<input name="title" required minLength={3} maxLength={120} defaultValue={notice?.title} /></label>
      <label>Text<textarea name="body" required minLength={3} maxLength={2000} rows={4} defaultValue={notice?.body} /></label>
      {problem && <p className="problem" role="alert">{problem}</p>}
      <div className="row"><button>{notice ? 'Replace notice' : 'Add notice'}</button>{onCancel && <button type="button" className="quiet" onClick={onCancel}>Cancel</button>}</div>
    </form>
  );
}
