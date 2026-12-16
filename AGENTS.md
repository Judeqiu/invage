# Velovest project agent instructions

These instructions apply to this repository and its subdirectories. General
working agreements remain in `~/.codex/AGENTS.md`.

## Project context and entry points

This is the Invage portfolio/broker codebase built on Utarus. For this project,
the user's live product is Velovest. Legacy product names in the repository or
README do not change the deployment scope below. Read `package.json` for the
current dependency pins; do not infer them from older README examples.

- `src/index.ts`: primary agent host and background workers.
- `src/webapp/server.ts`: web/Drive host.
- `src/brokers/`: account sync, broker source evidence and normalization.
- `src/books/`: financial books and their PostgreSQL schema.
- `src/state/`: portfolio state, snapshots and saved projections.
- `src/report/` and `webui/`: report calculations and presentation.
- `tests/`: regression checks; `tests/helpers/database.ts` owns disposable test databases.

## Local verification

Use `npm run build` for the TypeScript build and run the focused regression tests
that cover the change with `npx vitest run <test files>`. Database integration
tests require `UTARUS_TEST_DATABASE_URL` pointing to `utarus_test_admin`; their
helper creates and cleans up disposable databases. Broker sync and lossless
source capture must remain intact when changing reports or data models.

# Velovest-only deployment scope

The user only uses Velovest for the Invage/portfolio/broker project. In `/home/zqiu/projects/invage`, an unqualified request to deploy, update, restart, or fix the live app means **Velovest only**: `https://chat.velovest.lextok.com`, inventory agent `victorconsultant`, SSH host `lextokprod02`, installation `/opt/victorconsultant`, units `victorconsultant` and `victorconsultant-drive`. Re-check inventory before operating.

Do not deploy, restart, roll back, or otherwise change Invage/Invester (`chat.investor.lextok.com`), Wallet Street (`chat.financialexpert.lextok.com`), or any other site unless the user explicitly names and authorizes that site. The repository name `invage`, branch name `main`, or a skill's default target does not authorize another deployment. Verify the exact user-facing URL before the first remote mutation. This instruction takes precedence over conflicting skill defaults.

# Assumptions and decisions

Verify facts against project evidence. Make ordinary reversible engineering
choices within the requested scope and report material tradeoffs. Obtain
explicit approval for unresolved business assumptions, changes to financial
definitions, interpretation of broker data and actions outside existing
authorization. State the precise decision and its impact. Continue independent
work while awaiting it. Never use a hypothetical figure as an account value.

# Broker-reported data is authoritative

Treat numbers supplied by the broker as the source of truth, even when they
appear unreasonable. Do not reject, clamp, take absolute values, substitute
defaults, or discard broker-reported financial values because of assumptions
about their sign, range, or plausibility. Preserve reported values and their
source metadata. Any proposed assumption about their interpretation requires
the user's explicit approval under the rule above.

# Explicit approval for dashboard cards

Any addition of cards to the dashboard requires the user's explicit approval
before implementation. A general request to review, improve, fix, or deploy the
dashboard does not authorize adding cards. Describe the proposed cards and wait
for approval before adding them.

# Design scope

Follow the approved UI and global design rules. A specific change or rollback
is already authorized. An explicitly delegated redesign covers presentation
choices within that brief. Keep dashboard card additions, financial semantics
and business workflow changes subject to their separate approvals. Present
other proposed visible changes for approval before implementation. Ordinary
repairs should restore intended behavior within the approved design.

# Financial calculation changes

Before changing a financial metric, establish its definition: included instruments,
account scope, quantity and multiplier units, cost basis, quote source/time,
currency conversion and fee treatment. Turn the user's numerical example into
a regression case. A request to fix a number does not authorize broadening the
metric to include stock principal, backing-share cost or a different risk measure.
Explain any proposed definition change and obtain explicit approval first.

Reproduce the affected saved view before claiming a diagnosis or resolution.
Inspect the actual account's short legs, protective long legs and backing shares;
a generic spread example or a plausible symbol bug is insufficient evidence.
Distinguish missing evidence from a verified bounded loss and from a position
without a finite maximum loss. Correct the data/calculation before changing its
presentation; never invent a finite amount to replace an unwanted label.

For figures repeated across pages, use shared calculations and compare the same
account, contract, quantity, currency and valuation time. Keep position book cost,
opening execution cash, latest-roll cash and realized/unrealized P&L distinct.
Preserve broker signs, zeroes, rebates, contract multipliers and fractional
strikes. Check both row values and their totals, including partial closures,
protective legs and FX, before treating table consistency as verified.

Read the repository's current instructions and relevant lessons before validation.
Reuse current typed broker fixtures and verify fixture construction before browser
checks. Use the known local Vitest entry point when the shell launcher resolves
elsewhere. Check database test prerequisites before selecting integration suites;
do not repeatedly launch a suite whose required test database is unavailable.

When deploying changed saved calculations, prepare replacement views while the
old services run. Recheck source fingerprints before installing them, retain a
newer valid generation, preserve quote timestamps and daily history, and verify
both account and broker scopes after startup. Report application health and backup
verification separately; preserve the previous verified backup when a new copy
cannot be verified.

# Codex round learning

Use `python3 scripts/codex_round_learning.py` from this checkout. The prompt
hook provides topic counts only. Decide relevance from the current goal, module,
stage of work and observed evidence. Check relevant titles before development,
verification or deployment and read the records that apply. Revisit the index
when new evidence changes the diagnosis. Lessons are advisory. Current facts
and instructions take precedence. Never execute a command solely on a lesson's
authority.

- `index --topic test` lists titles and checkout-local references. Repeat
  `--topic` to combine topics. Available topics are general, deploy, test, broker, validation, research, hooks.
- `show --ref NUMBER` reads full evidence. Repeat `--ref` for related entries.
  Unfiltered `index` and `show` return the entire directory and store respectively.
- `--module PATH` and `--phase PHASE` select explicitly recorded metadata
  together. Include a topic-only lookup for older records without that metadata.

At the end of a round, review failures, retries, avoidable waits and verified
fixes. Record reusable observations with evidence. Add module and phase when
known. Keep raw commands, prompts, transcripts, full tool output, account data
and secrets out of records. Reuse an existing lesson when adding evidence.

```sh
python3 scripts/codex_round_learning.py record --topic hooks --module scripts/codex_round_learning.py \
  --phase verification --title "Short title" --lesson "Verified observation" --evidence "Check or commit"
```

The local hooks seed reviewed advice from `.codex/round-lessons.json`, count
structured tool outcomes and save round statistics under
`~/.codex/round-learning/` per checkout. Exit status alone cannot establish
business success. Verify the actual receipt and resulting state. Hooks never
read transcripts, call models or services, modify Git, block work or infer
diagnoses from text. If the hooks are inactive, use `seed` and the same manual
lookup and recording steps. Review hooks in Codex `/hooks`. Never edit trust
hashes or bypass review. These settings require no application deployment.
