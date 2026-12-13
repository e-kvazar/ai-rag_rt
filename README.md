# Secure document Q&A

A Dockerized Node.js 22 + TypeScript service that ingests PDFs and answers questions with
citations. Access is filtered per user before retrieval, and names, private identifiers,
confidential amounts and emails are replaced by placeholders before the answering model sees them.

## Run

```sh
cp .env.example .env      # then set OPENAI_API_KEY
docker compose up --build
sh scripts/demo.sh        # the assignment's demo; run from the directory with pdf/
docker compose logs app   # the audit trail: one JSON line per request
```

The output of a real run is in [docs/demo-output.md](docs/demo-output.md), together with the exact
request the answering model received.

## Tests

```sh
npm ci && npm test        # Node 22.18+; stubbed model, no network
```

The tests the assignment asks for are in [test/assignment.test.ts](test/assignment.test.ts): the
outbound payload checked with a stubbed model and at the HTTP level, both role views, direct and
cross-document access for two reviewers, and everything a real process prints. Tests that need the
real PDFs read them from `pdf/` and are skipped if it is missing.

## Audit samples (from the real run)

A restored answer:

```json
{"type":"audit","runId":"run-1ed85cd9-e04f-4bf5-9dde-809cf103d513","timestamp":"2026-12-11T18:48:01.329Z","userId":"rev-201","role":"reviewer","action":"answer","accessDecision":"allowed","outcome":"answered","durationMs":398,"documentIds":["doc-84fd3f97-be07-4220-a6e0-b119f4a4ea8f"],"citedPages":[{"documentId":"doc-84fd3f97-be07-4220-a6e0-b119f4a4ea8f","page":1}],"restored":[{"placeholder":"[name-1]","documentId":"doc-84fd3f97-be07-4220-a6e0-b119f4a4ea8f","page":1},{"placeholder":"[number-1]","documentId":"doc-84fd3f97-be07-4220-a6e0-b119f4a4ea8f","page":1}],"maskedCounts":{"name":1,"number":1,"amount":0,"email":0},"modelCalled":true}
```

A denied request:

```json
{"type":"audit","runId":"run-bca88a44-013c-48bb-87d6-abe2b106ac99","timestamp":"2026-12-11T18:48:01.344Z","userId":"op-101","role":"operator","action":"answer","accessDecision":"denied","outcome":"not_found","durationMs":1,"documentIds":["doc-7822c00f-d6ae-44a9-a4bb-d2a55074b47f"],"modelCalled":false}
```

## One design choice: access before retrieval

The caller's permitted documents are computed first, and BM25 runs only over them, including its
statistics (document frequencies, average length). A forbidden document therefore cannot affect
even the ranking or scores of what a user sees, not only whether it is returned. Unknown and
inaccessible document IDs both return the same 404 before any model call. See D1 and D3 in
[docs/DECISIONS.md](docs/DECISIONS.md).

## More

- Behaviour and every resolved ambiguity: [docs/SPEC.md](docs/SPEC.md)
- Design decisions and known limits: [docs/DECISIONS.md](docs/DECISIONS.md) (D8, D11–D14)
- The license acceptance statement for [SUBMISSION_LICENSE.md](SUBMISSION_LICENSE.md) is sent
  separately through the recruitment channel, with the commit hash of this archive.
- Developed with Claude Code; its project instructions are in `CLAUDE.md` and its agents and
  skill in `.claude/`.
