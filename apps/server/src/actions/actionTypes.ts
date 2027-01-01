import type { CityFile } from '../city/cityClient.ts';

export const INFO = [
  'TRANSACTION_ID', 'AMOUNT_AND_TIME', 'RECIPIENT', 'PAYMENT_PROOF', 'ONE_TIME_CODE',
  'RECENT_ACTIVITY', 'POLICE_REPORT', 'HOW_IT_HAPPENED', 'SOURCE_OF_MONEY',
] as const;
export type Info = (typeof INFO)[number];

/** The bodies that the city's API accepts. */
export type ActionRequest =
  | { type: 'WATCH_ACCOUNT'; account_id: string; minutes: number }
  | { type: 'ASK_CALLER'; info: Info; message_id: string }
  | { type: 'REQUEST_FREEZE'; account_id: string; amount: number; basis: string; evidence: string[]; channel?: 'NIGHT' }
  | { type: 'CONFIRM_FREEZE'; freeze_id: string; basis: string; evidence: string[] }
  | { type: 'RELEASE_FREEZE'; freeze_id: string; reason: string; evidence: string[] }
  | { type: 'ESCALATE'; account_id: string; amount: number; evidence: string[] }
  | { type: 'LIST_REQUESTS' };

export type RejectReason =
  | 'BASIS_INVALID' | 'EVIDENCE_MISSING' | 'POLICE_REPORT_REQUIRED' | 'OVER_LIMIT'
  | 'WRONG_CHANNEL' | 'DUPLICATE_REQUEST' | 'INSUFFICIENT_BALANCE' | 'FREEZE_ENDED';

export interface FreezeRequestRecord {
  sent_at: string;
  account_id: string;
  amount: number;
  basis: string;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
  freeze_id?: string;
  kind?: 'TEMPORARY' | 'PERMANENT';
  renewed?: boolean;
  reason?: RejectReason;
}

/** All results in one shape. Which fields are present depends on the action. */
export interface ActionResult {
  status?: 'ACCEPTED' | 'REJECTED' | 'APPROVED' | 'REFUSED' | 'AVAILABLE' | 'LATER' | 'NONE';
  reason?: RejectReason;
  freeze_id?: string;
  kind?: 'TEMPORARY' | 'PERMANENT';
  renewed?: boolean;
  evidence_id?: string;
  text?: string;
  attachments?: CityFile[];
  account_id?: string;
  amount?: number;
  ends_at?: string;
  requests?: FreezeRequestRecord[];
}

export type ActionStatus = 'PLANNED' | 'SENDING' | 'UNKNOWN' | 'STARTED' | 'DONE' | 'FAILED' | 'SUPERSEDED';

export interface Action {
  action_uid: string;
  case_uid: string;
  key: string;
  request: ActionRequest;
  status: ActionStatus;
  tries: number;
  city_action_id: string | null;
  ready_at: string | null;
  result: ActionResult | null;
  error: string | null;
  superseded_reason?: string | null;
  sent_at?: string | null;
  error_code?: string | null;
  http_status?: number | null;
}

export interface PlannedAction {
  key: string;
  request: ActionRequest;
  /** Why, for the case's record. */
  why: string;
}

export function isFinished(action: Action): boolean {
  return action.status === 'DONE' || action.status === 'FAILED' || action.status === 'SUPERSEDED';
}

export function isTerminallyRefused(action: Action): boolean {
  return action.status === 'FAILED' || action.result?.status === 'REJECTED' || action.result?.status === 'REFUSED';
}

export function sameActionRequest(a: ActionRequest, b: ActionRequest): boolean {
  const canonical = (request: ActionRequest) => JSON.stringify(
    Object.entries(request)
      .filter(([, value]) => value !== undefined)
      .map(([name, value]): [string, unknown] => [name, Array.isArray(value) ? [...value].sort() : value])
      .sort(([left], [right]) => left.localeCompare(right)),
  );
  return canonical(a) === canonical(b);
}
