import { z } from 'zod';
import type { CaseFile } from '../cases/caseFile.ts';
import type { Investigation } from '../cases/investigator.ts';
import type { Closing, Outcome } from '../cases/nextSteps.ts';
import { taka, type Signal } from '../decisions/signals.ts';
import type { Llm } from '../llm/llm.ts';
import type { MessageReading } from '../reading/readingTypes.ts';
import { findAccountIds } from '../reading/extract.ts';
import { inventedFacts } from './checkFacts.ts';
import { writeChecked } from './writeChecked.ts';

const MessageSchema = z.object({ message: z.string().describe('The message to the customer') });

const INSTRUCTIONS = `You write one short message from a bank's fraud service in Byte City, Bangladesh, to a customer.
Use only the facts you are given. Add no amounts, ids, names, causes or promises. Never say that money will come back: returning it is the bank's work.
Write in the customer's language: BANGLA in Bangla script, BANGLISH in Bangla with Latin letters and digits, ENGLISH in English. For MIXED, use Bangla script.
Be kind, plain and honest, also about what failed or is uncertain. At most 5 short sentences. No headings, greetings with names, or signatures.`;

const WHAT_IT_MEANS: Record<Outcome, string> = {
  RECOVERED: 'All of the stolen money is frozen, so it cannot leave. The bank will now deal with returning it.',
  PARTIAL: 'Part of the stolen money is frozen. The rest had already moved on or could not be secured.',
  LOST: 'None of the money could be secured with a lasting freeze.',
  REJECTED: 'We did not freeze any money, because the records do not show a theft.',
  DUPLICATE: 'This theft was already handled in an earlier case, and no further freeze was needed here.',
  RELEASED: 'The freeze on their account was lifted. The money can be used again.',
  RELEASE_REFUSED: 'The freeze stays for now.',
};

/** In case no LLM answers, or it adds something that isn't in the facts. */
const PLAIN: Record<Outcome, { bangla: string; banglish: string; english: string }> = {
  RECOVERED: {
    bangla: 'আপনার চুরি যাওয়া টাকা ফ্রিজ করা হয়েছে, তাই এখন কেউ তা তুলতে পারবে না। টাকা ফেরতের কাজ ব্যাংক করবে।',
    banglish: 'Apnar churi jaowa taka freeze kora hoyeche, tai ekhon keu ta tulte parbe na. Taka feroter kaj bank korbe.',
    english: 'Your stolen money has been frozen, so nobody can take it out. The bank will now deal with returning it.',
  },
  PARTIAL: {
    bangla: 'আপনার চুরি যাওয়া টাকার একটি অংশ ফ্রিজ করা গেছে। বাকি টাকা আগেই সরে গেছে। অনুগ্রহ করে থানায় জিডি করে ব্যাংকে কপি দিন।',
    banglish: 'Apnar churi jaowa takar ekti ongsho freeze kora geche. Baki taka agei shore geche. Doya kore thanay GD kore bank e copy din.',
    english: 'Part of your stolen money has been frozen. The rest had already moved on. Please file a police report and give the bank a copy.',
  },
  LOST: {
    bangla: 'দুঃখিত, আপনার টাকা স্থায়ীভাবে আটকানো যায়নি। অনুগ্রহ করে থানায় জিডি করে ব্যাংকে কপি দিন।',
    banglish: 'Dukkhito, apnar taka sthayibhabe atkano jayni. Doya kore thanay GD kore bank e copy din.',
    english: 'We are sorry. We could not secure your money with a lasting freeze. Please file a police report and give the bank a copy.',
  },
  REJECTED: {
    bangla: 'ব্যাংকের রেকর্ডে চুরির প্রমাণ পাওয়া যায়নি, তাই কোনো টাকা ফ্রিজ করা হয়নি। নতুন তথ্য থাকলে আপনার ব্যাংককে জানান।',
    banglish: 'Bank er record e churir proman paowa jayni, tai kono taka freeze kora hoyni. Notun tottho thakle apnar bank ke janan.',
    english: 'The bank records do not show a theft, so no money was frozen. If you have new information, please tell your bank.',
  },
  DUPLICATE: {
    bangla: 'এই চুরির ঘটনাটি আগেই আমাদের আরেকটি কেসে দেখা হয়েছে এবং প্রয়োজনীয় ব্যবস্থা নেওয়া হয়েছে। টাকা ফেরতের বিষয়ে আপনার ব্যাংক যোগাযোগ করবে।',
    banglish: 'Ei churir ghotonati agei amader arekti case e dekha hoyeche ebong proyojoniyo byabostha neowa hoyeche. Taka feroter bishoye apnar bank jogajog korbe.',
    english: 'This theft was already handled under an earlier case and the available steps were already taken. Your bank will handle next steps.',
  },
  RELEASED: {
    bangla: 'আপনার অ্যাকাউন্টের ফ্রিজ তুলে নেওয়া হয়েছে। অসুবিধার জন্য দুঃখিত।',
    banglish: 'Apnar account er freeze tule neowa hoyeche. Oshubidhar jonno dukkhito.',
    english: 'The freeze on your account has been lifted. We are sorry for the trouble.',
  },
  RELEASE_REFUSED: {
    bangla: 'আপনার অ্যাকাউন্টের ফ্রিজ আপাতত থাকছে, কারণ ব্যাংকের রেকর্ড আপনার দেওয়া তথ্যের সঙ্গে মেলেনি।',
    banglish: 'Apnar account er freeze apatoto thakche, karon bank er record apnar deowa totther shonge meleni.',
    english: 'The freeze on your account stays for now, because the bank records do not match what you told us.',
  },
};

/**
 * Reasons as the caller may hear them. Our own reasons name other people's accounts and reports, and telling those
 * would break CN-02 and warn a thief. A reason without an entry here is never passed on.
 */
const REASONS_FOR_CALLER: Record<string, string> = {
  SENDER_PAYS_REGULARLY: 'The same sender has paid them regularly before.',
  FITS_OWN_HISTORY: 'The amount fits what their account usually receives.',
  SENDER_IS_NEW: 'The records show no earlier payments from this sender.',
  ABOVE_OWN_HISTORY: 'The amount is larger than what their account has received before.',
  NAMED_SOURCE_DIFFERS: 'The records do not match the source of the money that they named.',
  KNOWN_RECIPIENT: 'They had dealt with the same receiver before.',
  TRADE_MEMO_TO_BUSINESS: 'The payment went to a business and its note reads like a purchase.',
  PURCHASE_DISPUTE: 'A disagreement about goods or delivery is not theft, so the bank may not freeze money for it.',
  AMOUNT_CONTRADICTED: 'The amount they gave differs from the records.',
  FILE_CONTRADICTS_RECORDS: 'The file they sent does not agree with the records.',
  NOT_CALLERS_TRANSFER: 'The payment did not leave their own account.',
};

function reasonsForCaller(signals: Signal[], isWanted: (signal: Signal) => boolean): string[] {
  return [...new Set(signals.filter(isWanted).map((signal) => REASONS_FOR_CALLER[signal.code]).filter((reason) => reason !== undefined))];
}

/** For someone who doesn't own the account: that the report arrived and what they can do. Nothing else (CN-02, 2.3). */
const NOT_THE_OWNER = {
  bangla: 'আপনার জানানো তথ্য আমরা পেয়েছি এবং দেখছি। গোপনীয়তার নিয়মে অ্যাকাউন্টের কোনো তথ্য শুধু মালিককেই জানানো যায়। অনুগ্রহ করে অ্যাকাউন্টের মালিককে নিজের ব্যাংকে লগইন করে জানাতে বলুন, এবং থানায় জিডি করতে বলুন।',
  banglish: 'Apnar janano tottho amra peyechi ebong dekhchi. Goponiyotar niyome account er kono tottho shudhu malik kei janano jay. Doya kore account er malik ke nijer bank e login kore janate bolun, ar thanay GD korte bolun.',
  english: 'We have received your report and are looking into it. For privacy, we can share details of an account only with its owner. Please ask the owner to log in to their own bank and tell us, and to file a police report.',
};

export function messageToNonOwner(language: MessageReading['language']): string {
  return language === 'ENGLISH' ? NOT_THE_OWNER.english : language === 'BANGLISH' ? NOT_THE_OWNER.banglish : NOT_THE_OWNER.bangla;
}

export async function messageToCaller(llm: Llm, file: CaseFile, result: Investigation, closing: Closing): Promise<string> {
  const { message, reading } = file.messages[0]!;
  if (result.kind === 'THEFT' && !result.callerOwnsSource) return messageToNonOwner(reading.language);

  const facts = JSON.stringify({ language: reading.language, whatHappened: WHAT_IT_MEANS[closing.outcome], ...callerFacts(file, result, closing) });
  const write = async (reminder: string) => (await llm.ask({
    purpose: 'write to caller', runUid: file.runUid, sourceId: message.id, schema: MessageSchema,
    instructions: INSTRUCTIONS, text: `The facts:\n${facts}${reminder}`,
  }))?.message ?? null;
  const isSafe = (text: string) => !inventedFacts(text, facts).length && !namesOthers(text, message.customer.accounts);
  const fallback = PLAIN[closing.outcome];
  return await writeChecked(write, reading.language, isSafe)
    ?? (reading.language === 'ENGLISH' ? fallback.english : reading.language === 'BANGLISH' ? fallback.banglish : fallback.bangla);
}

/** A last check in code: no account but the caller's own may ever be named. */
export function namesOthers(text: string, ownAccounts: string[]): boolean {
  return findAccountIds(text).some((id) => !ownAccounts.includes(id));
}

/** Only what the caller may know: their own payments and amounts, never who or what stands behind other accounts. */
function callerFacts(file: CaseFile, result: Investigation, closing: Closing): object {
  const hasPoliceReport = [...file.files.values()].some((entry) => entry.kind === 'POLICE_REPORT');
  if (result.kind === 'RELEASE') {
    return {
      frozenAmounts: result.freezes.map((freeze) => taka(freeze.amount)),
      reasons: result.freezes.flatMap((freeze) => reasonsForCaller(freeze.signals, (signal) => (signal.weight > 0) === (freeze.decision === 'RELEASE'))),
      whatTheyCanDo: closing.outcome === 'RELEASED' ? null : 'They can take proof of where the money came from to their bank.',
    };
  }
  if (!result.thefts.length) return { problem: 'We found no payment that fits the report.', whatTheyCanDo: "They can send the transfer's id, or contact their bank." };
  const isRejected = closing.outcome === 'REJECTED';
  const unsecured = Math.max(0, closing.lost - closing.frozen - closing.frozenForNow);
  const askedPoliceReport = file.actions.some((action) => action.request.type === 'ASK_CALLER' && action.request.info === 'POLICE_REPORT');
  const tempReason = askedPoliceReport && !hasPoliceReport
    ? 'because the bank needs a police report (GD copy) to keep it frozen'
    : "because the bank's conditions for a permanent freeze were not yet met";
  return {
    reportedPayments: result.thefts.map((theft) => ({ id: theft.ref, amount: taka(theft.amount), time: theft.at.slice(11, 16) })),
    ...(isRejected ? { reasons: result.thefts.flatMap((theft) => reasonsForCaller(theft.signals, (signal) => signal.weight < 0)) } : {
      lost: taka(closing.lost), frozenForGood: taka(closing.frozen),
      ...(unsecured > 0 && { unsecured: taka(unsecured) }),
      ...(closing.frozenForNow && { frozenOnlyForNow: `${taka(closing.frozenForNow)}, ${tempReason}` }),
      ...(closing.cashedOut && { alreadyTakenOutAsCash: taka(closing.cashedOut) }),
    }),
    whatTheyCanDo: isRejected ? 'For a problem with a purchase, they can talk to the seller or complain to their bank.'
      : `${hasPoliceReport ? 'We have their police report. ' : 'They should file a police report (GD) and give the bank a copy. '}They should change their PIN and share no codes.`,
  };
}
