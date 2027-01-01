# Submission sheet

| The form asks for | Our answer |
|---|---|
| Team name and reference | Fill in from the dashboard. Not written here, because the reference must stay private |
| Event API URL | `https://<our-address>/events` (use https: an http address redirects, and a redirect doesn't count as an answer) |
| Front-end URL | `https://<our-address>/` |
| Logins | `admin@goldenhour.test`, `officer@bcb.test`, `officer@neon.test`. The passwords are in the hosting settings, not in this repository |
| GitHub link | This repository. Diagrams: [architecture](architecture.md), [decisions](decisions.md) |
| Stop and restart | See the [README](../README.md#stop-and-restart). A sudden stop is safe at any moment |

## Optional tasks and how to check them

**Private logs.** Search the service's log for a victim's phone number, in full or only its last six digits. Every line passes
through one filter (`apps/server/src/logging/logger.ts`), and messages lose their phone numbers before the LLM reads them.

**Money map.** Open any theft case in the bank portal: "Where the money went" draws each step from bank to bank.
The blue part of an account is frozen.

**Linked cases.** When two victims' money reaches the same account, both cases list each other under "Linked cases",
for every bank that may see both. The second case also counts it as evidence: "Money from 1 other reported theft(s) reached it too".

**Officer corrections.** Open a case, choose "Mark this decision as wrong", and say why. In a later case at the same bank, with the
same type of account and mostly the same reasons, the correction appears among the reasons with its number and your words, and
moves the estimate. It can tip a close case. It can't overrule clear evidence.

## Before 4:00 PM
1. Set `CITY_URL` and `CITY_KEY` to the Evaluator's values from the email, and restart.
2. Check: `curl -H "Authorization: Bearer $CITY_KEY" "$CITY_URL/v1/documents?limit=1"` must answer with a document.
   In our portal, "Bank documents" must then show 97 documents.
3. Sign in once with each of the three logins.
4. Check that the deployed version matches the last commit, and that the judges can open the repository.
