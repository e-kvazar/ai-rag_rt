# GymBeam Secure Document Q&A — project memory

Dockerized HTTP service: upload PDFs, ask questions, get answers with citations.
Access is filtered per user BEFORE retrieval, and protected values (names, private
identifiers, confidential amounts) are pseudonymized before any hosted model sees them.

- Original assignment: `docs/ASSIGNMENT.md` (source of truth for requirements)
- Our interpretation + every resolved ambiguity: `docs/SPEC.md` (source of truth for behaviour)
- Phases, done-criteria, progress checkboxes: `docs/PLAN.md`
- Design decisions log (feeds the submission write-up): `docs/DECISIONS.md`

If ASSIGNMENT.md and SPEC.md seem to disagree, stop and ask — do not guess.

## Stack

Node.js 22+, TypeScript (strict, ESM), Fastify, zod, `openai` SDK (the ONLY model
integration), Vitest, Docker + docker compose. In-memory storage, hand-written BM25.
No database, no vector store.

## Commands

```sh
npm run dev          # local dev server (port 3000)
npm run build        # tsc → dist/
npm run typecheck
npm test             # vitest run (stubbed model, no network)
docker compose up --build
```

Env (see `.env.example`): `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`,
`OCR_MODEL`, `DEMO_USERS_JSON`, `PORT`.

## Source layout

```
src/
  config.ts            env parsing + validation (zod)
  server.ts            buildServer(deps) → Fastify instance (deps injectable for tests)
  index.ts             entry point
  auth/registry.ts     bearer token → { userId, role }
  access/policy.ts     canUpload(user), canAccess(user, doc)  — pure functions
  store/documents.ts   documents, metadata, pages
  search/bm25.ts       chunking + BM25 over an explicit set of permitted docs
  privacy/detector.ts  local detection of names / identifiers / amounts
  privacy/pseudonymizer.ts  per-request map: mask(), restore()
  llm/model.ts         AnswerModel interface
  llm/openaiModel.ts   real implementation
  llm/prompt.ts        prompt + response JSON schema
  answer/service.ts    POST /answer orchestration
  audit/logger.ts      structured JSON audit lines
  ingest/              PDF text extraction + OCR (phase 8)
test/
  fixtures/            text fixtures mirroring the demo PDFs
```

## Hard rules (never break these)

1. **Access before retrieval.** Compute the caller's permitted document set first;
   BM25 (including IDF/avg length statistics) runs only over that set.
2. **404 for unknown OR inaccessible `documentId`**, returned before any model call.
3. **No raw protected value leaves the process** to any hosted service except the OCR
   step (explicitly allowed by the assignment). Model input = masked text only.
4. **The detector is local.** Never ask a hosted model to find PII.
5. **Restore** only for reviewers, only placeholders present in THIS request's map.
6. **Logs never contain** tokens, raw questions, document text, original values or
   the placeholder map. Fastify's built-in request logging stays disabled.
7. **The model is behind the `AnswerModel` interface**; tests use a stub that records
   the outbound payload. Tests never hit the network.
8. **Citations are verified in code**: excerpt ID must have been sent, quote must be
   a substring of that excerpt. Otherwise → `needs_review`.
9. Never commit `.env`, API keys or the `pdf/` folder.
9. **Git is the user's job.** Never run `git add`, `git commit`, `git push` or
   `git reset`. Only suggest a commit message; the user commits.
10. **The PDFs stay in `pdf/` only.** Never copy, move or create PDF files anywhere
    in the repo. Test fixtures contain extracted text (`*.pages.json`), never PDFs.
    Tests that need real PDFs read them from `pdf/` and skip if it's missing.
11. Never read, print or edit `.env`; the app reads it at runtime.

## Working style

- Work one phase from `docs/PLAN.md` at a time. Don't start the next phase unasked.
- After a phase: run `npm run typecheck && npm test`, then delegate to the
  `qa-tester` subagent, then to the `privacy-reviewer` subagent for any phase that
  touches auth, access, search, privacy, llm, answer or audit code.
- Fix their findings, tick the phase's checkboxes in PLAN.md, and record any
  non-obvious choice in DECISIONS.md.
- Small, focused commits per phase: `phase N: <what>`.
- Prefer small pure functions; keep I/O at the edges so logic is unit-testable.
