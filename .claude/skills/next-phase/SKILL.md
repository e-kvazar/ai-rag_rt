---
name: next-phase
description: Implement the next unfinished phase (or the phase number given as an argument) from docs/PLAN.md, then run the QA and privacy reviews. Use when the user says "next phase", "phase N" or "continue the plan".
---

# Implement a phase

1. Read `CLAUDE.md`, `docs/PLAN.md` and the SPEC sections the phase refers to.
   If a phase number was given, use it; otherwise pick the first phase with
   unticked boxes. Never skip ahead past an unfinished phase.
2. Before coding, write a short plan for this phase (files, public functions,
   tests) and show it to the user. Wait for approval.
3. Delegate implementation to the `ts-developer` subagent with the approved plan,
   the phase number and the SPEC sections. Then check its summary.
4. Run `npm run typecheck && npm test` and fix failures.
5. Delegate to the `qa-tester` subagent: "Verify phase N against docs/SPEC.md".
6. If the phase touches auth, access, search, privacy, llm, answer or audit code,
   delegate to the `privacy-reviewer` subagent.
7. Fix every blocking finding, re-run tests.
8. Tick the phase's boxes in `docs/PLAN.md`; add any non-obvious choice to
   `docs/DECISIONS.md`.
9. Summarise: what was built, test results, review findings and how they were
   resolved, and the suggested commit message `phase N: <what>`.