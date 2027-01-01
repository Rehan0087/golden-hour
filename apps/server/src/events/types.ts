import type { ActionResult, Info } from '../actions/actionTypes.ts';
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

export interface ActionResultReceived extends EventBase {
  kind: 'ACTION_RESULT';
  action_id: string;
  result: ActionResult;
}

export interface CallerUpdated extends EventBase {
  kind: 'CALLER_UPDATE';
  message_id: string;
  info: Info;
  evidence_id: string;
  text: string;
  attachments: CityFile[];
}

export interface TransferSeen extends EventBase {
  kind: 'TRANSFER_SEEN';
  action_id: string;
  account_id: string;
  transfer: { ref: string; dir: 'IN' | 'OUT'; amount: number };
}

export interface FreezeLapsed extends EventBase {
  kind: 'FREEZE_LAPSED';
  freeze_id: string;
}

export interface OtherEvent extends EventBase {
  kind: 'RUN_ENDED' | 'CONNECTION_CHECK';
}

export type CityEvent = BankJoined | RunStarted | MessageReceived | RuleChanged
  | ActionResultReceived | CallerUpdated | TransferSeen | FreezeLapsed | OtherEvent;

export function isCityEvent(body: unknown): body is CityEvent {
  if (typeof body !== 'object' || body === null) return false;
  const event = body as Record<string, unknown>;
  return typeof event.run_id === 'string' && Number.isInteger(event.n)
    && typeof event.kind === 'string' && typeof event.at === 'string' && !Number.isNaN(Date.parse(event.at))
    && (event.kind !== 'BANK_JOINED' || (typeof event.bank === 'string' && typeof event.token === 'string'));
}
