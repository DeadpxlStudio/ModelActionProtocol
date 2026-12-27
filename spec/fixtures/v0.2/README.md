# MAP v0.2 fixtures (draft)

One workstream of three ledgers, and copies of it that are wrong in ways a
verifier has to catch. They go with [`spec/SPEC-v0.2-draft.md`](../../SPEC-v0.2-draft.md).
The format is a draft, and these files will change with it.

## The workstream

Dana, an HR business partner, asks an HR agent to move one role from Sales
to Support. The HR agent changes the headcount plan and hands the budget side
to a finance agent. The finance agent reforecasts, holds the budget transfer
until Omar, the controller, approves it, and hands the pay change to a
payroll agent. Each result travels back the way the task came. Omar reviews
finance's ledger and Dana reviews HR's. Nobody reviews payroll's.

| File | Ledger | Signers |
|---|---|---|
| `workstream/hr.json` | `hr` | Dana, the HR agent |
| `workstream/finance.json` | `finance` | the finance agent, Omar |
| `workstream/payroll.json` | `payroll` | the payroll agent |

## The cases

`cases.json` lists six cases. Each names the ledger files to read, whether
to use the key set, and what a verifier must report.

| Case | What is wrong | Result |
|---|---|---|
| `workstream` | Nothing. The result lists payroll's change as unreviewed, which is information and not a failure | verified |
| `forged-handoff` | The payroll agent shows a second ledger in which finance hands it the budget transfer. It signed that handoff itself, under finance's name | broken, in `payroll-side` |
| `denied-handoff` | HR presents its ledger as it stood before the handoff to finance. Finance carries the handoff HR signed | broken, in `hr` |
| `backdated-review` | Payroll's ledger is rebuilt with a review placed before the result went back, and signed again. Finance carries the records payroll signed first | broken, in `payroll` |
| `without-keys` | Nothing, and no key set is given, so no signature can be checked | inconclusive |
| `without-hr` | Nothing, and HR's ledger is not given. The handoff from HR travels with finance's acceptance, so the rules about it still run | inconclusive |

Two of the broken ledgers, `denied-handoff/hr.json` and
`backdated-review/payroll.json`, verify when read on their own. That is the
reason a workstream is verified as a set.

In `cases.json`, `failures` and `unchecked` list the findings a verifier
must report, each as a ledger, a check and, unless it is about the ledger as
a whole, a sequence: the record the finding is about, or the place where the
ledger should hold a record and does not. A verifier reports exactly these
and no others (spec §11). Messages are for people and are not compared.

## Keys

`keys.json` is the key set: one row for each of the five signers.

The keys are public by construction. Each comes from a 32-byte seed, which is
the SHA-256 digest of the text `map-v0.2-fixture-key:` followed by the
actor's id (for example `map-v0.2-fixture-key:finance-agent`). The seed is
the Ed25519 private key, as RFC 8032 §5.1.5 defines it. Anyone can derive
them, so they sign fixtures and nothing else.

## Writing them again

```bash
npm run build
node scripts/generate-v2-fixtures.mjs           # write
node scripts/generate-v2-fixtures.mjs --check   # compare with what is here
```

Nothing in the script is random: the keys come from the seeds above, the
clock is fixed, and Ed25519 signatures are deterministic. Two runs write the
same bytes. An implementation in another language that takes the same steps
writes the same bytes too, and that is the strongest check there is that two
implementations agree.
