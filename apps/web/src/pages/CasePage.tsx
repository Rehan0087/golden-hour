import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { useApi, useTitle, type CaseView, type User } from '../api.ts';
import { clock, DECISIONS, minutesBetween, taka, usd, words } from '../format.ts';
import { CorrectionForm } from '../parts/CorrectionForm.tsx';
import { Estimate, Evidence } from '../parts/Evidence.tsx';
import { MoneyBar } from '../parts/MoneyBar.tsx';
import { MoneyMap } from '../parts/MoneyMap.tsx';
import { RaceTrack } from '../parts/RaceTrack.tsx';
import { inBrief } from '../parts/readableSteps.ts';
import { CaseStatus, Loading, Stale } from '../parts/Status.tsx';
import { Steps } from '../parts/Steps.tsx';

const ACTION_NAMES: Record<string, string> = { ASK_CALLER: 'Question to the caller', WATCH_ACCOUNT: 'Watch an account', REQUEST_FREEZE: 'Freeze request', CONFIRM_FREEZE: 'Make a freeze permanent', RELEASE_FREEZE: 'Lift a freeze', ESCALATE: 'Request for approval', LIST_REQUESTS: 'Check earlier requests' };
const ACTION_STATE: Record<string, string> = { PLANNED: 'Queued', SENDING: 'Sending', UNKNOWN: 'No answer, checking', STARTED: 'Waiting for the bank', DONE: 'Completed', FAILED: 'Refused', SUPERSEDED: 'Replaced' };

export function CasePage({ id, user }: { id: string; user: User }) {
  const { data: view, error, reload } = useApi<CaseView>(`/cases/${id}`, 4_000);
  useTitle(view ? `${view.kind === 'THEFT' ? 'Theft' : 'Release request'}${view.customer ? `, ${view.customer}` : ''} (${view.run})` : 'Case');
  if (!view) return <Loading error={error} />;
  const isTheft = view.kind === 'THEFT';

  return (
    <article className="case">
      <header className="page-head">
        <p className="crumb"><Link href="/cases">Cases</Link> / {view.run} at {clock(view.openedAt)}{view.customer && ` / ${view.customer}`}</p>
        <h1>{headline(view)}</h1>
        <p className="row"><CaseStatus item={view} /><span>{subline(view)}</span>{view.parentCase && <Link href={`/cases/${view.parentCase.caseUid}`}>Follow-up to closed case ({view.parentCase.outcome ?? view.parentCase.run})</Link>}</p>
      </header>
      <Stale error={error} />
      <MoneyBar view={view} />

      <section className="brief" aria-label="The case in brief">
        {inBrief(view).map(({ question, answers }) => <div key={question}><h2>{question}</h2>{answers.map((answer) => <p key={answer}>{answer}</p>)}</div>)}
      </section>

      {view.hidden.length > 0 && <details className="hidden-note"><summary>Some details are hidden from your bank. See what, and why</summary><ul>{view.hidden.map((text) => <li key={text}>{text}</li>)}</ul></details>}

      <nav className="jump" aria-label="On this page">
        {view.track.money.length > 0 && <a href="#race">Timeline</a>}
        {isTheft && view.map.links.length > 0 && <a href="#money">Money map</a>}
        {(view.thefts.length > 0 || view.accounts.length > 0 || view.reviews.length > 0) && <a href="#evidence">Evidence</a>}
        <a href="#steps">Step by step</a>
        {(view.messages.length > 0 || view.messageToCaller) && <a href="#messages">Messages</a>}
      </nav>

      {view.track.money.length > 0 && <div id="race"><RaceTrack view={view} /></div>}

      {isTheft && view.map.links.length > 0 && <div id="money"><Section title="Where the money went"><MoneyMap view={view} /></Section></div>}

      <div className="columns">
        <div id="evidence">
          {view.thefts.length > 0 && <Section title="Was it a theft?">
            {view.thefts.map((theft) => <div key={theft.ref} className="block">
              <h3>{taka(theft.amount)} at {clock(theft.at)} <code>{theft.ref}</code></h3>
              <Estimate value={theft.estimate} meaning="this payment was stolen" />
              <Evidence signals={theft.signals} claim="it was stolen" />
            </div>)}
          </Section>}
          {view.accounts.length > 0 && <Section title={user.bank ? 'Our accounts that the money reached' : 'Accounts that the money reached'}>
            {view.accounts.map((account) => <div key={account.accountId} className="block">
              <h3><code>{account.accountId}</code> {account.bank}, {account.type.toLowerCase()} account <span className="decision">{account.stolen ? DECISIONS[account.decision] : 'The money has moved on'}</span></h3>
              {account.isLimited && <p className="meta-tags"><span className="tag">Unconnected bank · limited records</span></p>}
              <p>{account.explanation}.</p>
              <Estimate value={account.estimate} meaning="the money here is stolen" />
              <Evidence signals={account.signals} claim="this money is stolen" />
              <Rule rule={account.rule} missing={account.missing} />
              {user.bank && <CorrectionForm caseUid={view.caseUid} accountId={account.accountId} correction={account.correction} onSaved={reload} />}
            </div>)}
          </Section>}
          {view.reviews.length > 0 && <Section title="Should the freeze be lifted?">
            {view.reviews.map((review) => <div key={review.freezeId} className="block">
              <h3>{taka(review.amount)} in <code>{review.accountId}</code> <span className="decision">{DECISIONS[review.decision]}</span></h3>
              <Estimate value={review.estimate} meaning="the money is honest" />
              <Evidence signals={review.signals} claim="this money is honest" />
              <Rule rule={review.rule} missing={[]} />
              {user.bank && <CorrectionForm caseUid={view.caseUid} accountId={review.accountId} correction={review.correction} onSaved={reload} />}
            </div>)}
          </Section>}
          <div id="steps"><Section title="Step by step"><Steps view={view} /></Section></div>
        </div>
        <div id="messages">
          {(view.unsure.length > 0 || view.uncertain.length > 0) && <Section title="What we were unsure about"><ul className="plain">{[...new Set([...view.unsure, ...view.uncertain])].map((text) => <li key={text}>{text}</li>)}</ul></Section>}
          {view.freezes.length > 0 && <Section title="Freezes">
            <ul className="plain">{view.freezes.map((freeze) => <li key={freeze.freezeId}><b className="ice">{taka(freeze.amount)}</b> in <code>{freeze.accountId}</code><br />{freeze.kind === 'PERMANENT' ? 'For good' : `Temporary${freeze.expiresAt ? `, until about ${clock(freeze.expiresAt)}` : ''}`}, {freeze.status.toLowerCase().replace('_', ' ')}, under <Link href={`/documents/${freeze.basis}`}>{freeze.basis}</Link></li>)}</ul>
          </Section>}
          {view.linked.length > 0 && <Section title="Linked cases">
            <p>Money from these thefts reached the same account.</p>
            <ul className="plain">{view.linked.map((other) => <li key={other.caseUid}><Link href={`/cases/${other.caseUid}`}>{taka(other.lost)} from a {other.homeBank} customer</Link><br />also reached <code>{other.accounts.join(', ')}</code></li>)}</ul>
          </Section>}
          {view.messages.length > 0 && <Section title="What the customer wrote">{view.messages.map((message) => <div key={message.id} className="letter">
            <p className="meta">{message.from} at {clock(message.at)}{message.files.length > 0 && `, with ${message.files.join(', ')}`}{message.givesOrders && <> <span className="tag moving">Manipulation attempt ignored</span></>}</p><blockquote>{message.text}</blockquote>
            {message.reply && <><p className="meta">We replied</p><blockquote className="from-us">{message.reply}</blockquote></>}
          </div>)}</Section>}
          {view.statements.length > 0 && <Section title="What they answered">{view.statements.map((entry) => <div key={entry.id} className="letter"><p className="meta">{entry.asked?.toLowerCase().replaceAll('_', ' ')} <code>{entry.id}</code></p><blockquote>{entry.text}</blockquote></div>)}</Section>}
          {view.messageToCaller && <Section title="What we told the customer"><blockquote className="from-us">{view.messageToCaller}</blockquote></Section>}
          {view.actions.length > 0 && <Section title="What we asked for">
            <ul className="plain">{view.actions.map((action) => {
              const label = action.status === 'DONE' && action.resultStatus ? words(action.resultStatus) : (ACTION_STATE[action.status] ?? action.status);
              const tone = action.resultStatus === 'ACCEPTED' || action.resultStatus === 'APPROVED' ? 'frozen' : action.status === 'FAILED' || action.resultStatus === 'REJECTED' || action.resultStatus === 'REFUSED' ? 'moving' : '';
              return <li key={action.key}><span className="split"><b>{ACTION_NAMES[action.type] ?? words(action.type)}</b><span className={`tag ${tone}`}>{label}</span></span>
                {(action.supersededReason || action.reason || action.error) && <small>{words(action.supersededReason ?? action.reason ?? action.error ?? '')}</small>}</li>;
            })}</ul>
          </Section>}
          {view.reportToBank && <Section title="Report to the bank"><details><summary>Read the report</summary><pre>{view.reportToBank}</pre></details></Section>}
          <Section title="AI cost"><p><b>{usd(view.cost)}</b> estimated for this case.</p></Section>
        </div>
      </div>
    </article>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="part"><h2>{title}</h2>{children}</section>;
}

function Rule({ rule, missing }: { rule: { basis: string; quote: string } | null | undefined; missing: string[] }) {
  if (!rule) return null;
  return <p className="rule">Rule: <Link href={`/documents/${rule.basis}`}>{rule.basis}</Link>{rule.quote && <> says "{rule.quote.replaceAll('**', '')}"</>}{missing.length > 0 && <b> Still missing: {missing.join(', ').toLowerCase().replaceAll('_', ' ')}.</b>}</p>;
}

function headline(view: CaseView) {
  if (view.kind === 'RELEASE') {
    const amount = taka(view.underReview);
    return view.outcome === 'RELEASED' ? <>{amount} was given back to its owner</> : view.underReview ? <>{amount} stays <em className="ice">frozen</em>{view.status === 'OPEN' && ' while we check'}</> : <>A release request without a freeze</>;
  }
  if (!view.lost) return <>A report without a payment that fits it</>;
  if (view.outcome === 'REJECTED') return <>{taka(view.lost)} was not stolen, as far as the records show</>;
  return <><em className="ice">{taka(view.frozen)}</em> of {taka(view.lost)} is frozen</>;
}

/** How long it took from the report to the first freeze. */
function subline(view: CaseView): string {
  const reported = view.track.ours.find((step) => step.kind === 'REPORT'), frozen = view.track.ours.find((step) => step.kind === 'FROZEN');
  if (view.atRisk) return `${taka(view.atRisk)} can still get away.`;
  if (reported && frozen) return `First freeze ${Math.round(minutesBetween(reported.at, frozen.at))} city minutes after the report.`;
  return view.homeBank;
}
