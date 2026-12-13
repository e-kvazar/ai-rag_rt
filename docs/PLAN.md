# PLAN — phases and progress

Rules: one phase at a time. A phase is done only when every box is ticked,
`npm run typecheck && npm test` passes, and the reviews in CLAUDE.md have run.

Phase 8 (ingestion) deliberately comes after the core logic, which is built and
tested on text fixtures first. `pdf/` is already available. Until phase 8, documents enter the store through `documentStore.add(meta, pages)` and
the upload route uses a placeholder `extractPages()`.

---

## Phase 0 — Scaffold
- [x] `package.json` (type: module, engines node >=22), lockfile committed
- [x] `tsconfig.json` strict, ESM, `dist/` output
- [x] Fastify server with `buildServer(deps)` factory; `GET /health` → `{ "status": "ok" }`
- [x] `src/config.ts` validates env with zod; clear error on missing values
- [x] Vitest configured; one health test using `app.inject()`
- [x] Multi-stage `Dockerfile` (node:22-slim), `docker-compose.yml` on port 3000 with `env_file: .env`
- [x] `.gitignore`, `.env.example`
- **Done when:** `docker compose up --build` → `curl localhost:3000/health` returns ok.

## Phase 1 — Auth + audit skeleton
- [x] `auth/registry.ts`: parse `DEMO_USERS_JSON`, `resolve(token)`
- [x] Registry validation + strict `Bearer` parsing per SPEC §1; a test comment notes that Node's
      HTTP parser strips leading/trailing header whitespace (`app.inject()` bypasses that parser)
- [x] Auth `onRequest` hook on POST routes (before the body is read) → 401 with `{ error, runId }`
- [x] `runId` generated per request (`run-` + random), start timestamp kept
- [x] `audit/logger.ts`: writes one JSON line; typed so forbidden fields can't be passed
- [x] Fastify `logger: false`; no header/body logging anywhere
- **Done when:** tests for missing/invalid/valid tokens pass; audit lines contain only spec fields.

## Phase 2 — Documents + access policy
- [x] `access/policy.ts`: `canUpload`, `canAccess` (pure)
- [x] `store/documents.ts`: `add(meta, pages)`, `getAccessible(user, id)`, `listAccessible(user)`
- [x] `POST /documents`: 403 operator, 400 visibility, 400 empty `allowedUserId`, 400 unknown query parameter, repeated `allowedUserId`, 201
- [x] 50 MB `bodyLimit` on `/documents` only, never server-wide
- [x] Handlers set the audit outcome explicitly (phase 1 derives it from the status code)
- [x] Placeholder `extractPages()` returning a clear "not implemented" for now
- [x] Test matrix: 3 users × {shared doc, reviewer doc, reviewer doc allowlisted to rev-201}
- **Done when:** every cell of the matrix matches SPEC §2.

## Phase 3 — Search
- [x] Chunker (per page, overlap), tokenizer, stemmer, stopwords
- [x] BM25 over an explicit permitted chunk set (stats computed only over the documents searched)
- [x] Non-negative IDF (SPEC §5); test that a single-chunk document is findable
- [x] Tests: "internal handling cost" as rev-202/op-101 never returns the review note;
      year tokens `1894` match; ranking sanity checks
- **Done when:** search tests pass.

## Phase 4 — Privacy (highest-risk phase)
- [x] `privacy/detector.ts` per SPEC §6
- [x] `privacy/pseudonymizer.ts`: shared map, stable numbering, `mask`, `restore`
- [x] Table-driven tests: name masked, `582931` masked, `EUR 480` masked,
      `18 cartons` / `2 business days` / years untouched, repeated value → same placeholder,
      name in question + excerpt → same placeholder, hallucinated `[name-9]` not restored,
      operator restore is a no-op, `EUR 480.` keeps its full stop, `account receivable` untouched
- [x] Per-document name lists stored at upload; tests: unlabelled `Mara Vale` masked, name
      that exists only in a forbidden document does not affect masking
- [x] Page-level spans stored at upload; any span overlapping a chunk is masked there with the
      full value's placeholder. Tests: label cut off (`EUR` | `480`) and value split across
      two chunks (`Mara` | `Vale`)
- [x] Generic name detector on the question (SPEC §6); tests: `Did Mara Vale approve it?` and
      `Mara Vale approved it?` both mask the name when no document lists it
- [x] Name parts masked when capitalised, ≥ 3 letters, not a stopword; test: `Did Vale approve it?`
- [x] Known full names match in any case; test: `did mara vale approve it?`
- [x] Repeated identifiers ≥ 4 characters; test: a later bare `AB-12`
- [x] Emails as `[email-n]`; test
- [x] Two token streams per chunk: full for reviewers, spans replaced by type for operators; test: guessing a value gives no hit
- [x] Excerpts numbered before the question; test: a guess's position is not revealed
- [x] Text normalized at upload and in questions; tests: `Griﬃn` and `Mara\u200BVale` masked, `40½` and
      diacritics unchanged
- [x] Names in lists (`and`, `,`, `&`); test
- [x] Names of 2–4 words with particles (`Jan de Vries`); test
- [x] Name parts linked to a full name only within the same document
- [x] Reviewer quotes verbatim from the chunk; test: doc A "Mara Vale", doc B only "Vale",
      both retrieved → doc B's quote reads "Vale"
- [x] Placeholder sources: cited excerpt → any sent excerpt → question
- **Done when:** all tests pass and `privacy-reviewer` reports no blocking issue.

## Phase 5 — Model client
- [x] `AnswerModel` interface + `OpenAIAnswerModel` (openai SDK, baseURL from env)
- [x] Prompt + zod schema for the model's JSON reply; retries per SPEC §7
- [x] `StubAnswerModel` in `test/` that records every outbound payload
- [x] Manual smoke script `scripts/smoke-model.ts` (masked sample text only)
- **Done when:** smoke call to `qwen38-flash-next` returns schema-valid JSON.

## Phase 6 — `/answer` orchestration
- [x] auth → validate → access/404 → search → mask → model → verify citations →
      needs_review → restore → audit → respond (SPEC §3, §7, §8)
- [x] Model not called on 404 or zero search hits
- [x] Operator search must not confirm a name or identifier that is labelled only in another
      accessible document (SPEC §5; found in the phase 4 review)
- [x] Guessing cap per SPEC §7: operator question with more than 5 guess-like candidates, matching
      or not → `needs_review`, no model call, audit `reason`; reviewers unaffected. Tests: 11
      wrong-plus-right guesses refused; `Which report covers 1894–1898?` passes; one-word
      sentences (`Smith. Novak. …`) refused; a long run of names without commas refused;
      `What did the United States Department of Agriculture report in 1894?` passes
- [x] One shared opener list for the question name detector and the cap
- [x] Strict body: unknown field, blank question or empty `documentId` → 400
- [x] Excerpts sent to the model are built from page + spans, never from the raw `Hit.chunk.text`
- [x] Citation check: a trivial quote (under two words and no placeholder) is not evidence; blank answers count as
      empty
- [x] Pass only `{ question, excerpts }` to the model, never the whole `pseudonymize()` result
- [x] `/answer` rejects non-JSON bodies with 415 (Fastify accepts `text/plain` by default)
- [x] Uncaught errors never print request or document text (a risk once model and PDF errors exist)
- [x] Model failure after retry → 502, audit outcome `error`
- **Done when:** all scenarios in the demo section of `docs/ASSIGNMENT.md` pass against text fixtures.

## Phase 7 — Required tests (stubbed model)
- [x] Outbound payload contains `[name-1]`, `[number-1]`, `[amount-1]`; never `Mara Vale`, `582931`, `EUR 480`
- [x] Full HTTP flow: upload → answer, with a fixture extractor and the stub model
- [x] Real `OpenAIAnswerModel` with a fake fetch: the actual HTTP request body has placeholders
      and no raw demo values
- [x] Operator view vs reviewer view of the same approver question
- [x] Direct access: rev-201 answered, rev-202 → 404, op-101 → 404, stub call count 0 for the 404s
- [x] Cross-document: rev-201 → `EUR 480` cited p.1 of review note; rev-202 and op-101 → `needs_review`
- [x] Model called but stub returns `supported: false` → `needs_review`, empty `answers` and `evidence`
- [x] Audit: 400 → `not_evaluated`; unknown `documentId` never logged
- [x] Default audit sink: capture ALL stdout and stderr across the demo scenarios, a denied request
      and a model error; audit lines match SPEC §8, and no output contains a token, question,
      document text or original value; restored entry has placeholder + doc + page
- **Done when:** `npm test` green.

## Phase 8 — Ingestion (uses `pdf/`)
- [x] Per-page text extraction (pdfjs-dist), usable-text check (SPEC §4)
- [x] Render non-text pages to PNG, OCR via `paddleocr-vl-1.6` (or local engine), limited concurrency
- [x] Empty OCR output → empty page, upload still succeeds (SPEC §4)
- [x] Guards against invented OCR text (blank page, cut-off reply, non-Latin reply); count logged;
      test: both delivery-note pages are still OCR'd
- [x] Mixed PDF: `california-citrus-rotterdam.pdf` p.1 OCR, p.6 text
- [x] Upload all 12 PDFs. Over-masking reduced without unmasking any full name: `U.S. Department`
      and the like are not names, and ordinary words are not masked on their own (D14)
- [x] Operator search still works despite over-masking: questions with "Ship", "Fruits",
      "Temperatures" find the right chunks, and the 1894–1898 question works as op-101
- [x] Run the detector on the real OCR output: Markdown or table marks between a label and its
      value (`**Approver:** Mara Vale`) would hide the value
- [x] Phase 7's output test also runs the real extractor, including on a broken PDF: PDF and OCR
      libraries often print warnings
- [x] Phase 7's full HTTP flow also runs on the real PDFs in `pdf/` (skipped if missing)
- **Done when:** all 12 index; demo answers match the demo section of `docs/ASSIGNMENT.md`.

## Phase 9 — Submission
- [x] Real end-to-end demo via `docker compose` + curl, outputs saved in `docs/demo-output.md`
- [x] Two audit samples (restored answer, denied request) in README
- [x] Submission README: run instructions, tests, one design choice (from DECISIONS.md)
- [ ] License acceptance statement + commit hash

## Phase 10 — Local NER (optional extension)
- [x] Spike: a local NER model runs in Node and in Docker, offline, with exact positions
- [x] Evaluation set (`test/fixtures/ner-eval.json`) and `scripts/eval-ner.ts`; baseline measured
- [x] `detectNames` injected; person names above a threshold are added to the rule spans and
      the document's name list (only adds masking); also run on the question
- [x] Threshold tuned on the evaluation set; recall and precision before and after recorded (D15)
- [x] Over-masking checked on the 12 real PDFs
- [x] Tests with a fake NER; reviews; Docker image builds with the model baked in, no download at run time
- **Done when:** recall rises on the evaluation set, nothing masked before becomes readable, tests green.

## Phase 11 — Hybrid search (optional extension)
- [x] Embeddings client (`bge-m3` via `/embeddings`), same client hardening and retries; input is
      masked text only (type-checked)
- [x] Chunks masked with type tokens (`[name]`…) using page spans plus the protected values of
      **all** stored documents (option A), embedded at upload; embedding fails → 422, nothing stored
- [x] Re-embedding: when an upload reveals new names or identifiers, earlier chunks containing
      them are re-masked and re-embedded; if that fails, those chunks lose their vector (BM25 only)
- [x] Question masked the same way and embedded once per request; if that fails, BM25 only
- [x] Search: BM25 list + vector list (cosine ≥ threshold, permitted chunks only), merged with RRF;
      neither → `needs_review` without a model call
- [x] Retrieval evaluation (~10 questions with known pages), BM25 vs hybrid; threshold tuned
- [x] Tests with a fake embedder; reviews; short real demo
- **Done when:** a synonym-only question finds the right page, nothing unmasked reaches the
  embedding service, and every earlier test still passes.
