import type { CaseView } from '../api.ts';
import { DECISIONS, OUTCOMES, taka, words } from '../format.ts';

export interface ReadableStep {
  at: string;
  title: string;
  text: string;
  why: string | null;
  tone: 'money' | 'frozen' | 'refused' | 'plain';
  /** Key steps tell the story. The others are checks and small movements. */
  isKey: boolean;
}

const INFO: Record<string, string> = {
  HOW_IT_HAPPENED: 'how it happened', POLICE_REPORT: 'the police report', TRANSACTION_ID: 'the transfer id', AMOUNT_AND_TIME: 'the amount and time', RECIPIENT: 'who got the money',
  PAYMENT_PROOF: 'proof of the payment', ONE_TIME_CODE: 'the one-time code', RECENT_ACTIVITY: 'recent activity', SOURCE_OF_MONEY: 'where the money came from',
};
const RESULT = /^(ask|watch|freeze|approve|confirm|release|renew):(.+?): (Started|ACCEPTED|REJECTED|APPROVED|REFUSED|AVAILABLE|LATER|NONE)(?:, ([\s\S]*))?$/;

/** Our records name steps for the machine. An officer should read sentences. The facts stay exactly the same. */
export function readableSteps(view: CaseView): ReadableStep[] {
  // Results can be recorded a moment late, so the city's time decides the order.
  return view.steps.map((step): ReadableStep => ({ at: step.at, why: null, tone: 'plain', isKey: false, ...read(step.kind, step.text, view) }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function read(kind: string, text: string, view: CaseView): Omit<ReadableStep, 'at' | 'why' | 'tone' | 'isKey'> & Partial<ReadableStep> {
  switch (kind) {
    case 'MESSAGE': return { title: 'Message', text: plain(text), isKey: true };
    case 'INVESTIGATION': return { title: 'Checked the records', text: plain(text) };
    case 'RULE': return { title: 'Rule changed', text: plain(text), isKey: true };
    case 'TRANSFER': return { title: 'Money moved', text: plain(text), tone: 'money' };
    case 'CLOSED': {
      const outcome = text.match(/^Closed as ([A-Z_]+)/)?.[1];
      return { title: 'Case closed', text: outcome ? `${OUTCOMES[outcome] ?? words(outcome)}.` : plain(text), isKey: true, tone: ['RECOVERED', 'PARTIAL'].includes(view.outcome ?? '') ? 'frozen' : 'plain' };
    }
    case 'ACTION': {
      const [what = '', ...reasons] = text.split('. Why: ');
      const isMoreTime = /^It ends at/.test(reasons[0] ?? '');
      const isKey = /freeze|approval/i.test(what) && !isMoreTime;
      return { title: isMoreTime ? 'Asked for more time' : isKey ? 'Asked the bank' : what.startsWith('Ask the caller') ? 'Asked the customer' : 'Started watching', text: `${plain(what.replace(/^Ask for a freeze of/, 'To freeze').replace(/^Ask for approval to/, 'For approval to').replace(/^Ask the caller for/, 'For'))}.`, why: reasons.length ? plain(reasons.join('. Why: ')) : null, isKey };
    }
    case 'RESULT': return readResult(text);
    default: return { title: words(kind), text: plain(text) };
  }
}

function readResult(text: string): ReturnType<typeof read> {
  const found = text.match(RESULT);
  if (!found) return { title: /^The caller sent/.test(text) ? 'The customer answered' : 'Update', text: plain(text), isKey: true, tone: /ended without/.test(text) ? 'money' : 'plain' };
  const [, what, key = '', status = '', rest = ''] = found;
  const target = key.replace(/(:\d+)+$/, '');
  const isTemporary = rest.includes('TEMPORARY');
  const reason = words(rest.split(', ')[0] ?? '').toLowerCase();
  if (what === 'watch') return { title: 'Watching', text: `${upper(target)}${rest ? `, ${rest}` : ''}.` };
  if (what === 'ask') {
    const asked = INFO[target] ?? words(target).toLowerCase();
    const quote = text.match(/"([\s\S]*)"/)?.[1];
    if (status === 'AVAILABLE') return { title: 'The customer answered', text: quote ? `About ${asked}: “${quote}”` : `They sent ${asked}.`, isKey: true };
    return { title: 'The customer answered', text: status === 'LATER' ? `They will send ${asked} later.` : `They don't have ${asked}.` };
  }
  if (status === 'REJECTED' || status === 'REFUSED') return { title: 'The bank refused', text: `${SUBJECT[what!]} ${what === 'freeze' || what === 'approve' ? target : ''}: ${reason}.`.replace(' :', ':'), tone: 'refused', isKey: true };
  if (what === 'approve') return { title: 'The bank approved', text: `The freeze in ${target} may go ahead.`, isKey: true };
  if (what === 'release') return { title: 'Freeze lifted', text: 'The money can be used again.', isKey: true };
  if (what === 'renew') return { title: 'Freeze extended', text: 'The temporary freeze got more time.' };
  if (what === 'confirm') return { title: 'Frozen for good', text: 'The bank made the freeze permanent.', tone: 'frozen', isKey: true };
  return { title: isTemporary ? 'Frozen for now' : 'Frozen for good', text: `The bank froze the money in ${target}.`, tone: 'frozen', isKey: true };
}

const SUBJECT: Record<string, string> = { freeze: 'The freeze in', approve: 'Approval for', confirm: 'Making the freeze permanent', release: 'Lifting the freeze', renew: 'Extending the freeze' };

function plain(text: string): string {
  const readable = text
    .replace(/\b[A-Z]+(?:_[A-Z]+)+\b/g, (code) => INFO[code] ?? words(code).toLowerCase())
    .replace(/: (FREEZE|GATHER|WATCH|LEAVE|FROZEN|RELEASE|KEEP)\b/g, (_, code: string) => `: ${DECISIONS[code]!.toLowerCase()}`)
    .replaceAll('**', '').replace(/; 0 Tk cashed out/, '').replace(/\bfreeze a freeze\b/g, 'a freeze');
  return upper(readable);
}

const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The short answers that an officer looks for first. */
export function inBrief(view: CaseView): { question: string; answers: string[] }[] {
  const isTheft = view.kind === 'THEFT';
  const reached = [...new Set(view.map.nodes.filter((node) => !node.isSource && node.bank !== 'Cash').map((node) => node.bank))];
  const first = view.track.money[0];
  const happened = isTheft
    ? !view.lost ? ['A loss was reported, but no payment in the records fits it.']
      : [`${taka(view.lost)} left a ${view.homeBank} customer${first ? ` at ${first.at.slice(11, 16)}` : ''}.`, ...(reached.length ? [`It went to ${reached.length > 1 ? 'accounts' : 'an account'} at ${list(reached)}.`] : [])]
    : view.underReview ? [`The holder of an account at ${view.homeBank} wants ${taka(view.underReview)} unfrozen.`] : ['Someone asked for a freeze to be lifted, but no freeze was found.'];

  // The reasons that carried the decision: for a refused claim those against it, otherwise those for it.
  const reasons = isTheft ? [...view.thefts, ...view.accounts].flatMap((item) => item.signals) : view.reviews.flatMap((item) => item.signals);
  const wantsFor = isTheft ? view.outcome !== 'REJECTED' : !view.reviews.some((review) => review.decision === 'KEEP');
  const why = reasons.filter((signal) => signal.code !== 'START' && (signal.weight > 0) === wantsFor).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  const unsure = [...new Set([...view.unsure, ...view.uncertain])];
  return [
    { question: 'What happened', answers: happened },
    { question: 'What we decided', answers: [decision(view)] },
    { question: 'Why', answers: why.length ? [...new Set(why.map((signal) => `${signal.text}.`))].slice(0, 2) : ['The reasons belong to another bank, or the case is still new.'] },
    { question: 'What we are unsure of', answers: unsure.length ? [unsure[0]!.replace(/\.?$/, '.'), ...(unsure.length > 1 ? [`And ${unsure.length - 1} more.`] : [])] : ['Nothing that changes the decision.'] },
  ];
}

function decision(view: CaseView): string {
  if (view.isUrgent) return 'Freeze the money before it moves on. This is under way.';
  switch (view.outcome) {
    case 'RECOVERED': return 'It is theft. All the money is frozen for good.';
    case 'PARTIAL': return `It is theft. ${taka(view.frozen)} is frozen; the rest was already gone.`;
    case 'LOST': return 'It is theft, but the money could not be secured.';
    case 'REJECTED': return 'Not a theft that we may act on. Nothing was frozen.';
    case 'RELEASED': return 'The money is honest. The freeze was lifted.';
    case 'RELEASE_REFUSED': return 'The story does not fit the records. The freeze stays.';
    default: return view.status === 'OPEN' ? 'Still being checked.' : 'The run ended before the case was finished.';
  }
}

function list(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}
