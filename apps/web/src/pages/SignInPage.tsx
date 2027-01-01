import { useState, type FormEvent } from 'react';
import { api, ApiError, useTitle, type User } from '../api.ts';

const BANKS = { BCB: 'Byte City Bank', DOEL: 'Doel Wallet', NEON: 'Neon Bank', OHB: 'Old Harbour Bank', SKY: 'Skyline Bank' };

export function SignInPage({ onSignedIn }: { onSignedIn: (user: User) => void }) {
  useTitle('Sign in');
  const [isNew, setIsNew] = useState(false);
  const [problem, setProblem] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>;
    setIsBusy(true);
    setProblem('');
    try {
      if (isNew) await api('/signup', 'POST', form);
      onSignedIn(await api<User>('/login', 'POST', { email: form.email, password: form.password }));
    } catch (error) {
      // The server never says that an email is taken, so a new sign-up that can't sign in gets a hint here.
      const mayExist = isNew && error instanceof ApiError && error.status === 401;
      setProblem(mayExist ? 'We could not sign you in. If you already have an account, choose "I already have an account".' : (error as Error).message);
      setIsBusy(false);
    }
  };

  return (
    <div className="gate">
      <section className="gate-story">
        <p className="brand"><span className="brand-mark" aria-hidden="true" />Golden Hour</p>
        <h1>Stolen money moves in minutes. So does this.</h1>
        <p>One service for the banks of Byte City. It follows stolen money from bank to bank and freezes it before it turns into cash.</p>
        <div className="gate-race" aria-hidden="true"><i className="money" /><i className="ours" /></div>
      </section>
      <form className="gate-card" onSubmit={submit}>
        <h2>{isNew ? 'Sign up as a fraud officer' : 'Sign in'}</h2>
        {isNew && <>
          <label>Your name<input name="name" required minLength={2} autoComplete="name" /></label>
          <label>Your bank<select name="bank" required defaultValue="">
            <option value="" disabled>Choose your bank</option>
            {Object.entries(BANKS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select></label>
        </>}
        <label>Email<input name="email" type="email" required autoComplete="username" /></label>
        <label>Password<input name="password" type="password" required minLength={isNew ? 10 : 1} autoComplete={isNew ? 'new-password' : 'current-password'} />
          {isNew && <small>At least 10 characters</small>}</label>
        {problem && <p className="problem" role="alert">{problem}</p>}
        <button disabled={isBusy}>{isNew ? 'Sign up' : 'Sign in'}</button>
        <button type="button" className="quiet" onClick={() => { setIsNew(!isNew); setProblem(''); }}>{isNew ? 'I already have an account' : 'Sign up for your bank'}</button>
      </form>
    </div>
  );
}
