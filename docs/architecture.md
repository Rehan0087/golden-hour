# Architecture

One Node process and one Postgres database. Everything that matters is in the database, so the process can stop at any moment.

```mermaid
flowchart LR
  City[Byte City] -->|events| R[Event route: save, answer 200]
  R --> DB[(Postgres)]
  DB --> W[Worker]
  W --> Rd[Reader: LLM, or keyword rules]
  W --> CM[Case manager]
  T[Clock tick, every 2 s] --> CM
  CM --> I[Investigator: trace, score, pick the rule]
  CM --> N[Next steps: plain code]
  N --> DB
  DB --> S[Action sender]
  S -->|actions| City
  I -->|lookups| City
```

## How a case moves
After every change (a message, a result, a transfer, a rule change, or a few quiet minutes), the case manager looks at the
whole case again: it traces the money, scores the accounts, and lists what should happen next. Each step has a key, such as
`freeze:NB-4471:1:1`, and a case never does one key twice. So looking again is always safe.

## When things go wrong
| Problem | What happens |
|---|---|
| The same event twice | One row for each run and event number; the second is ignored |
| A bank is down (503) | The action didn't happen, so it is sent again with a growing delay |
| No answer (504), an answer that breaks off, or a crash while sending | We look in the city's file of the case. If the action is there, we adopt it. If not, we send it again with the same key |
| The process stops | Unfinished events and cases continue; missed events are read from the city's inbox |
| The LLM fails | Second try, then the backup model, then keyword rules, marked as unsure |
| The LLM writes an amount, id or account that isn't in the facts | The message is dropped and a plain one is sent |
| A freeze is refused | The reason is used: another rule, amount or channel. The same request is never repeated unchanged |
| A renewal is refused for its channel | It goes out once more through the other channel, under a key of its own |
| A caller's file can't be opened | It counts as unreadable, and the message is still handled |
| A document is wrong about how long a freeze lasts | We renew after a third of the stated time, and remember the real length once we see it |
| R-1 appears again | Bank tokens are new for each run, so new tokens mean a new run |

## The portal
```mermaid
flowchart LR
  B[Browser] -->|session cookie| A[API: who is it, is the bank open?]
  A --> V[visibility.ts: builds what this bank may see]
  V --> DB[(Postgres)]
```
- Access is read from the database on every request, so a suspension works at once.
- An officer needs two approvals: their own, and their bank's. Signing up for an approved bank gives nothing by itself.
- `visibility.ts` is an allowlist: a new field in our records stays hidden until someone adds it there.

| In a case that crosses banks | The victim's bank | A bank the money reached | Any other bank |
|---|---|---|---|
| Amounts and times, bank by bank | Yes | Yes, so banks can work together | No |
| The victim's name, messages and answers | Yes, they are its customer's | No | No |
| An account's number, reasons and freezes | Its own accounts | Its own accounts | No |
| That the case exists | Yes | Yes | No |

## Who may know what
- Callers hear only about their own accounts and payments. Reasons are translated into safe sentences by code,
  so the LLM never sees a victim's account when it writes to a suspected thief.
- Someone who reports for another person hears only that the report arrived and what the owner can do (CN-02, 2.3).
- No phone number is written to a log or sent to the LLM with a message's text.
