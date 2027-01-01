import type { Investigation } from './investigator.ts';
import type { Action } from '../actions/actionTypes.ts';
import type { Database } from '../db/database.ts';
import type { MessageReceived } from '../events/types.ts';
import type { FileReading, MessageReading } from '../reading/readingTypes.ts';
import { toCityTime } from '../runs/cityClock.ts';

export interface CaseMessage {
  message: MessageReceived;
  reading: MessageReading;
  sentToCity: boolean;
}

export interface Evidence {
  evidence_id: string;
  kind: 'STATEMENT' | 'FILE' | 'APPROVAL';
  info: string | null;
  account_id: string | null;
  amount: number | null;
  text: string | null;
  reading: MessageReading | FileReading | null;
}

export interface OurFreeze {
  freeze_id: string;
  account_id: string;
  amount: number;
  kind: 'TEMPORARY' | 'PERMANENT';
  basis: string;
  status: 'STARTING' | 'ACTIVE' | 'UNDER_REVIEW' | 'LAPSED' | 'RELEASED';
  expires_at: string | null;
  accepted_at: string | null;
}

/** Everything we know about one case. */
export interface CaseFile {
  caseUid: string;
  runUid: string;
  runId: string;
  runStatus: string;
  endsAt: string;
  kind: 'THEFT' | 'RELEASE';
  cityCaseId: string | null;
  isClosed: boolean;
  theftRefs: string[];
  /** The owner's own message first. */
  messages: CaseMessage[];
  evidence: Evidence[];
  files: Map<string, FileReading>;
  actions: Action[];
  freezes: OurFreeze[];
  /** What the last look at this case concluded. */
  lastResult: Investigation | null;
}

const HOLDS_MONEY = ['STARTING', 'ACTIVE', 'UNDER_REVIEW'];
export const holdsMoney = (freeze: { status: string }) => HOLDS_MONEY.includes(freeze.status);

export async function loadCase(db: Database, caseUid: string): Promise<CaseFile> {
  const rows = async (sql: string, values: unknown[] = [caseUid]) => (await db.query(sql, values)).rows;
  const [found] = await rows(
    `SELECT c.*, r.run_id, r.status AS run_status, r.ends_at FROM cases c JOIN runs r USING (run_uid) WHERE case_uid = $1`);
  const [thefts, messages, evidence, actions, freezes, looks] = await Promise.all([
    rows('SELECT transfer_ref FROM case_thefts WHERE case_uid = $1'),
    rows(`SELECT e.payload AS message, g.reading, m.sent_to_city AS "sentToCity"
          FROM case_messages m
          JOIN events e ON e.run_uid = m.run_uid AND e.kind = 'MESSAGE' AND e.payload->>'id' = m.message_id
          JOIN readings g ON g.run_uid = m.run_uid AND g.source_id = m.message_id
          WHERE m.case_uid = $1 ORDER BY e.n`),
    rows('SELECT * FROM evidence WHERE case_uid = $1 ORDER BY city_time, evidence_id'),
    rows('SELECT * FROM actions WHERE case_uid = $1 ORDER BY planned_at'),
    rows('SELECT * FROM freezes WHERE case_uid = $1 ORDER BY freeze_id'),
    rows('SELECT result FROM investigations WHERE case_uid = $1 ORDER BY id DESC LIMIT 1'),
  ]);
  const attached = (messages as CaseMessage[]).flatMap(({ message }) => message.attachments.map((file) => file.id));
  const fileRows = await rows(`SELECT source_id, reading FROM readings WHERE run_uid = $1 AND kind = 'FILE' AND source_id = ANY($2)`, [found.run_uid, attached]);
  return {
    caseUid, runUid: found.run_uid, runId: found.run_id, runStatus: found.run_status, endsAt: toCityTime(found.ends_at ?? 0), kind: found.kind,
    cityCaseId: found.city_case_id, isClosed: found.closed_at !== null, theftRefs: thefts.map((row) => row.transfer_ref),
    messages: ownersFirst(messages), evidence,
    files: new Map([...fileRows.map((row) => [row.source_id, row.reading]),
      ...evidence.filter((entry) => entry.kind === 'FILE').map((entry) => [entry.evidence_id, entry.reading])] as [string, FileReading][]),
    actions: actions.map((row) => ({ ...row, ready_at: row.ready_at && toCityTime(row.ready_at) })),
    freezes: freezes.map((row) => ({ ...row, expires_at: row.expires_at && toCityTime(row.expires_at), accepted_at: row.accepted_at && toCityTime(row.accepted_at) })),
    lastResult: looks[0]?.result ?? null,
  };
}

/** The owner's account of the theft is the basis of the case. A relative's message only supports it. */
function ownersFirst(messages: CaseMessage[]): CaseMessage[] {
  const isForSomeoneElse = ({ reading }: CaseMessage) => Number(reading.concerns === 'SOMEONE_ELSE');
  return [...messages].sort((a, b) => isForSomeoneElse(a) - isForSomeoneElse(b));
}
