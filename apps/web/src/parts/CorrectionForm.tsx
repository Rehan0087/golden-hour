import { useState, type FormEvent } from 'react';
import { api, type CaseView } from '../api.ts';

interface Props {
  caseUid: string;
  accountId: string;
  correction: CaseView['accounts'][number]['correction'];
  onSaved: () => void;
}

/** An officer says that a decision was wrong. It changes later, similar cases, never the one that is running. */
export function CorrectionForm({ caseUid, accountId, correction, onSaved }: Props) {
  const [isOpen, setIsOpen] = useState(false);
  const [problem, setProblem] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsBusy(true);
    try {
      await api(`/cases/${caseUid}/corrections`, 'POST', { accountId, ...Object.fromEntries(new FormData(event.currentTarget)) });
      setIsOpen(false);
      setProblem('');
      onSaved();
    } catch (error) { setProblem((error as Error).message); } finally { setIsBusy(false); }
  };

  if (correction && !isOpen) {
    return <p className="correction">{correction.by} marked this as wrong: the money was <b>{correction.verdict === 'HONEST' ? 'honest' : 'stolen'}</b>. "{correction.reason}" Later similar cases use this. <button className="quiet" onClick={() => setIsOpen(true)}>Change</button></p>;
  }
  if (!isOpen) return <button className="quiet" onClick={() => setIsOpen(true)}>Mark this decision as wrong</button>;
  return (
    <form className="correction-form" onSubmit={save}>
      <fieldset><legend>What was the money in {accountId}?</legend>
        <label><input type="radio" name="verdict" value="HONEST" required defaultChecked={correction?.verdict === 'HONEST'} /> Honest, it should not be frozen</label>
        <label><input type="radio" name="verdict" value="STOLEN" defaultChecked={correction?.verdict === 'STOLEN'} /> Stolen, it should be frozen</label></fieldset>
      <label>How do you know?<textarea name="reason" required minLength={5} maxLength={500} rows={2} defaultValue={correction?.reason} /></label>
      <p className="hint">The service uses this in later cases with similar evidence, and shows it there.</p>
      {problem && <p className="problem" role="alert">{problem}</p>}
      <div className="row"><button disabled={isBusy}>Save correction</button><button type="button" className="quiet" onClick={() => setIsOpen(false)}>Cancel</button></div>
    </form>
  );
}
