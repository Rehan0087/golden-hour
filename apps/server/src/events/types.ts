import type { CityDocument, CityFile } from '../city/cityClient.ts';

/** Only the fields this code reads. The full payload is always stored as received. */
interface EventBase {
  run_id: string;
  n: number;
  at: string;
}

export interface BankJoined extends EventBase {
  kind: 'BANK_JOINED';
  bank: string;
  token: string;
}

export interface RunStarted extends EventBase {
  kind: 'RUN_STARTED';
  starts_at: string;
  ends_at: string;
  seconds_per_minute: number;
}

export interface MessageReceived extends EventBase {
  kind: 'MESSAGE';
  id: string;
  bank: string;
  customer: { id: string; name: string; accounts: string[] };
  text: string;
  transfer_ref: string | null;
  attachments: CityFile[];
}

export interface RuleChanged extends EventBase {
  kind: 'RULE_CHANGE';
  bank: string;
  withdrawn: string;
  document: CityDocument;
  freezes_under_review: string[];
}

export interface OtherEvent extends EventBase {
  kind:
    | 'ACTION_RESULT' | 'CALLER_UPDATE' | 'TRANSFER_SEEN'
    | 'FREEZE_LAPSED' | 'RUN_ENDED' | 'CONNECTION_CHECK';
}

export type CityEvent = BankJoined | RunStarted | MessageReceived | RuleChanged | OtherEvent;

export function isCityEvent(body: unknown): body is CityEvent {
  if (typeof body !== 'object' || body === null) return false;
  const event = body as Record<string, unknown>;
  return typeof event.run_id === 'string' && Number.isInteger(event.n)
    && typeof event.kind === 'string' && typeof event.at === 'string' && !Number.isNaN(Date.parse(event.at))
    && (event.kind !== 'BANK_JOINED' || (typeof event.bank === 'string' && typeof event.token === 'string'));
}
