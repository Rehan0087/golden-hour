import type { Closing } from '../cases/nextSteps.ts';
import type { CaseFile } from '../cases/caseFile.ts';
import type { Investigation } from '../cases/investigator.ts';
import { taka, type Signal } from '../decisions/signals.ts';

const reasons = (signals: Signal[]) => signals.filter((signal) => signal.code !== 'START').map((signal) => `  ${signal.weight > 0 ? 'For' : 'Against'}: ${signal.text}.`);

/** The report for the bank. It is built from our records by code, so it needs no LLM and can't say anything else. */
export function bankReport(file: CaseFile, result: Investigation, closing: Closing): string {
  const lines = [`Outcome: ${closing.outcome}.`];
  if (result.kind === 'THEFT') {
    lines.push(result.thefts.length
      ? `Reported: ${taka(closing.lost)} from ${result.sourceAccount} (${result.thefts.map((theft) => `${theft.ref} to ${theft.to}`).join(', ')}).`
      : 'No payment in the records fits the report.');
    for (const theft of result.thefts) lines.push(`${theft.ref}, estimate that it was stolen: ${theft.estimate}.`, ...reasons(theft.signals));
    for (const account of result.accounts) lines.push(`${account.accountId} (${account.bank}), estimate ${account.estimate}. ${account.explanation}.`, ...reasons(account.signals));
    for (const freeze of file.freezes) lines.push(`Freeze ${freeze.freeze_id}: ${taka(freeze.amount)} in ${freeze.account_id}, ${freeze.kind.toLowerCase()}, ${freeze.status.toLowerCase()}, under ${freeze.basis}.`);
    for (const action of file.actions.filter(({ result: answer }) => answer?.status === 'REJECTED' || answer?.status === 'REFUSED')) lines.push(`The bank refused ${action.key}: ${action.result!.reason}.`);
    if (closing.cashedOut) lines.push(`${taka(closing.cashedOut)} was taken out as cash.`);
  } else {
    for (const freeze of result.freezes) lines.push(`Freeze ${freeze.freezeId} on ${freeze.accountId}, ${taka(freeze.amount)}: ${freeze.decision}, estimate that the money is honest: ${freeze.estimate}.`, ...reasons(freeze.signals));
  }
  if (result.uncertain.length) lines.push(`Unsure about: ${result.uncertain.join('; ')}.`);
  return lines.join('\n');
}

/** All ids behind the decision, in the form that the city accepts as evidence. */
export function closingEvidence(file: CaseFile, result: Investigation): string[] {
  const traced = result.kind === 'THEFT'
    ? [...result.thefts.map((theft) => theft.ref), ...result.accounts.flatMap((account) => [...account.arrivals, account.accountId])]
    : result.freezes.flatMap((freeze) => [freeze.accountId, ...(freeze.payment ? [freeze.payment.ref] : [])]);
  return [...new Set([...traced, ...file.evidence.map((entry) => entry.evidence_id), ...file.files.keys()])];
}
