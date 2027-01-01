# Scoring rules

How Mission 02 (Golden Hour) is judged. The source is the problem statement, Sections 12 to 15
([docs/problem-statement.pdf](docs/problem-statement.pdf), pages 7 to 9).

Judges look at the engineering: why this way, and why not another. There is no single right design, and no list of
decisions to match. Each team must be ready to defend what its system did.

## First round: 100 marks, plus up to 8

| Area | Marks | What judges look for |
|---|---:|---|
| Fraud decisions and case handling | 30 | Sound reasons and evidence, the right bank rule, honesty when unsure, care with people's money and data |
| Backend architecture and reliability | 20 | Clear structure, sensible use of LLM and tools, recovery when something goes wrong |
| Problem understanding and solution design | 15 | Our choices, the options we rejected, the limits of our design |
| Working product and user experience | 15 | Both panels work, and an officer can easily follow a case |
| Deployment and the live run | 10 | The service stays online and finishes its work |
| LLM cost and clean code | 10 | Money spent only where it is needed, and readable code |
| **Total** | **100** | |

**Ties** are broken by fraud decisions, then the live run, then the backend, then by the judges together.

### Optional tasks: 2 marks each, up to 8

| Task | How a judge checks it |
|---|---|
| Linked cases | The records connect victims whose money went to the same criminal account |
| Money map | The bank portal draws where the stolen money of a case went, bank by bank, and what was frozen |
| Officer corrections | An officer marks a decision as wrong and says why. A later, similar case uses that correction and shows it |
| Private logs | A search of the logs finds no victim's phone number |

### How the first round is judged

1. After submissions close, the organizers run an evaluation on every team's deployed URL.
2. Judges then visit each team, see its system, ask questions, and use the records of that run.

## Presentation: 100 marks, top 10 teams only

| Area | Marks | What judges look for |
|---|---:|---|
| Engineering decisions | 30 | Why we built it this way, what we rejected, what we would improve |
| The live system | 25 | The deployed system handles the new problem while we present |
| Fault tolerance | 20 | What the system does when something fails, or when a decision turns out to be wrong |
| Answers | 15 | Direct, honest answers that we can show in the system or the code |
| Clear story and value | 10 | Easy to follow, on time, and something a bank would want to use |
| **Total** | **100** | |

- Each team gets 8 minutes: 4 to present, then 4 for questions.
- About 5 minutes before the turn, an organizer starts a new problem against the deployed backend.
- Present from the deployed links. Slides and videos are not needed, and not encouraged.
- Diagrams must be in the repository by 4:00 PM.

## Final score

**Final score = 60% of the first-round marks + 40% of the presentation marks.**

- First-round marks include the optional tasks.
- The top 3 teams are chosen by this score.
- Ties are broken by engineering decisions, then the first round, then by the judges together.

Example with made-up marks: 80 + 8 optional = 88 in the first round, and 75 in the presentation, gives
0.6 × 88 + 0.4 × 75 = **82.8**.

## What does not give marks

- The amount of money saved. Judges mark how the system works and why.
- Design on its own. It counts only inside "Working product and user experience".

## What can cost marks

Teams that break the rules of conduct can lose marks or be removed. The organizers' decision is final.

1. Only team members may work on the system.
2. No code written before the event.
3. AI tools and public libraries are allowed, but the team must be able to explain everything it submits.
4. Use the Test Runner and the Evaluator only through their API and dashboard. Don't open the files inside the image.
5. Nothing in the system may fit only a particular problem, person or account.
6. Don't share the key, the team reference, the judges' problems or the demo with other teams.
7. Don't attack other teams' systems, the network or the event's services.
8. No real people's data.

**After 4:00 PM** the deployed version may be restarted, but not changed. The GitHub repository must match the
deployed version.
