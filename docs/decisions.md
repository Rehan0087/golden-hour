# How Golden Hour decides

The LLM turns messages and files into claims. Everything below is plain code.

```mermaid
flowchart TD
  M[Message or file] --> L[LLM: what does the writer claim?]
  M --> X[Code: transfer and account ids]
  L --> Q{What is it about?}
  X --> Q
  Q -->|question, thanks| A[Answer only]
  Q -->|wants frozen money back| R[Score the frozen payment from the records]
  Q -->|money is gone| T[Find the stolen payments in the records]
  T --> G[Join the case of the same theft, or open one]
  G --> F[Follow the money, bank by bank]
  F --> S[Score each account: for and against]
  S --> P{Money saved outweighs harm?}
  P -->|no| W[Watch or leave]
  P -->|yes| B[Pick the bank's rule]
  B -->|evidence complete| Z[Freeze]
  B -->|something missing| E[Ask the caller or the bank for it]
```

## Following the money
- First-in, first-out, in time order, over all banks at once. Splits, merges and circles need no special code.
- One exception: a payment that the holder could have made with their own money counts as their own.
  Otherwise, a mule's small shop payment would mark the shop's money as stolen.
- We stop at an honest business that was paid (CN-03, section 3), and below 500 Tk.
- A bank that isn't connected hides the receiver in its list, but a lookup of the transfer itself shows it.

## Scoring
- Each sign for or against adds a weight; the sum becomes an estimate from 0.01 to 0.99.
- All weights are in `apps/server/src/decisions/config.ts`. They are our judgement, based on the banks' own guidance.
  They are not measured probabilities.
- Two accounts know each other only if they dealt before this night. A thief often takes money in several payments.
- No sign is enough by itself. A new account, a changed SIM or a shared phone alone proves nothing (CN-02, CN-03, BC-C08).
- We freeze when `P(stolen) x amount likely to escape > P(innocent) x harm of the freeze`.
  A temporary freeze does less harm, so it needs less certainty.
- A file is a claim too. If a receipt's amount differs from the records, it counts against the caller.
- An officer's correction of a similar earlier decision counts as one more reason (1.5 either way). It can tip a close
  case, never a clear one, and it shows the officer's words.
- For a release, owning the account counts for nothing (BC-M04, 2.2). The sender's history does.

## Choosing a rule
CN-01 in code: only the bank's own documents count, from their effective date; a circular wins over a manual,
then the later one wins. Withdrawing a document doesn't bring back the one it had replaced. Of the rules that are justified, we take the one that we can meet soonest.

## Keeping a freeze
- Only permanent, active freezes count as saved. Near the end of a run, we say honestly what is frozen only for now.
- Neon's document says that a temporary freeze lasts 30 minutes; we saw 20. So we renew after a third of the stated time.
- When a rule changes, freezes under review are confirmed under the new rule, also in closed cases.
- If new facts lower the estimate enough, we lift our own freeze.

## Options we rejected
| Option | Why not |
|---|---|
| Let the LLM decide on freezes | It can't be tested or repeated exactly, and a caller's text could steer it |
| Strict FIFO with the holder's own balance first | It leaves "stolen" money behind in accounts that passed everything on |
| Split by share (pro rata) | Every later shop payment would carry a little stolen money |
| A trained fraud model | No labelled data, and no reasons that an officer could check |
| Wait for an officer's click | Money moves in minutes, and no case may wait for a person |
| Block lists of accounts | It would only fit known problems, and old accounts get sold (BC-C08) |
| Search documents with the LLM for each case | Slow, costly, and it could pick a replaced or fake rule |

## Known limits
- The weights come from judgement and from the test problems, not from real fraud statistics.
- Balances and owners are unknown at a bank that isn't connected, so amounts there are less certain.
- The records list at most 200 payments for an account, so a very busy shop's older history can be cut off.
- We can't always tell a wrong freeze of ours from a thief's complaint: money traced from a reported theft is released
  only if new evidence changes the score.
- Payments in the same minute have no known order; we use the order in which the banks list them.
- We judge whether a file matches the records, not whether the file itself is genuine.
