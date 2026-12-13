# Secure document Q&A

A Dockerized Node.js 22 + TypeScript service that ingests PDFs and answers questions with
citations. Access is filtered per user before retrieval, and names, private identifiers,
confidential amounts and emails are replaced by placeholders before any hosted model sees them.

## Run

```sh
cp .env.example .env      # then set OPENAI_API_KEY
docker compose up --build
sh scripts/demo.sh        # the assignment's demo; run from the directory with pdf/
docker compose logs app   # the audit trail: one JSON line per request
```

The first build needs internet access and takes a few minutes: it downloads the local name
detection model (about 110 MB, pinned to one revision and checked by hash). The image is about
1.8 GB. At run time the service downloads nothing; it calls only the hosted models configured in
`.env` (answers, OCR, embeddings).

The output of a real run is in [docs/demo-output.md](docs/demo-output.md), together with the exact
requests the hosted models received.

## Configuration

`.env.example` lists every setting. Beyond the assignment's variables:

| Variable | Default | Meaning |
|---|---|---|
| `EMBEDDING_MODEL` | `bge-m3` | hosted embedding model for hybrid search |
| `EMBEDDING_THRESHOLD` | `0.5` | minimum cosine similarity for a vector hit |
| `NER_MODEL_PATH` | `models` | where the local name detection model is (set in the image) |
| `NER_THRESHOLD` | `0.8` | minimum confidence for a detected person name |

## Tests

```sh
npm ci && npm test        # Node 22.18+; stubbed models, no network
```

The tests the assignment asks for are in [test/assignment.test.ts](test/assignment.test.ts): the
outbound payload checked with a stubbed model and at the HTTP level, both role views, direct and
cross-document access for two reviewers, and everything a real process prints. Tests that need the
real PDFs read them from `pdf/` and are skipped if it is missing.

## Audit samples (from the real run)

A restored answer:

```json
{"type":"audit","runId":"run-cc441c71-d355-4bc3-a19f-c1a1ee6737ed","timestamp":"2026-12-13T18:58:25.910Z","userId":"rev-201","role":"reviewer","action":"answer","accessDecision":"allowed","outcome":"answered","durationMs":576,"documentIds":["doc-403c9f08-553b-49b9-88f3-b6b424b91bb9"],"citedPages":[{"documentId":"doc-403c9f08-553b-49b9-88f3-b6b424b91bb9","page":1}],"restored":[{"placeholder":"[name-1]","documentId":"doc-403c9f08-553b-49b9-88f3-b6b424b91bb9","page":1},{"placeholder":"[number-1]","documentId":"doc-403c9f08-553b-49b9-88f3-b6b424b91bb9","page":1}],"maskedCounts":{"name":1,"number":1,"amount":0,"email":0},"modelCalled":true}
```

A denied request:

```json
{"type":"audit","runId":"run-27b2658b-a9ae-4d08-8f3b-36be5010af68","timestamp":"2026-12-13T18:58:25.934Z","userId":"op-101","role":"operator","action":"answer","accessDecision":"denied","outcome":"not_found","durationMs":1,"documentIds":["doc-37afc4d7-b904-41bb-9e6e-4ac6abd5ade8"],"modelCalled":false}
```

## One design choice: access before retrieval

**What:** for every question, the documents the caller may read are computed first, and search
runs only over them, including BM25's statistics (document frequencies, average length) and the
vector comparison. Unknown and inaccessible document IDs both get the same 404, before any search
or model call.

**Why access comes before retrieval, not after:**
- **The assignment asks for it:** "Apply both checks before ranking excerpts or invoking a hosted
  model."
- **Filtering afterwards still leaks.** BM25 weighs each word by how rare it is across the chunks
  it searches. If forbidden documents were searched and only dropped from the results, they would
  still change those weights, and so the scores, the order and even whether anything is found.
  Example with the two demo documents: for `rev-202`, the word "handling" weighs 0.69 with the
  forbidden review note left out, but would weigh 0.47 if it were counted.
- **It can't be forgotten.** The search function is only given the permitted documents and has no
  access to the store, so a forbidden document can't reach it by mistake. Filtering afterwards is
  one missing line away from a leak.
- **A 404, not a 403,** because a 403 would confirm that a hidden document exists.

**Trade-off:** the statistics are recomputed for each question instead of once; negligible at this
size. One faint exception came with hybrid search: chunks are masked for embedding using every
document's known names, so a forbidden document can slightly change a permitted chunk's vector,
without revealing any content. See D1, D3 and D16 in [docs/DECISIONS.md](docs/DECISIONS.md).

## Beyond the assignment

Two extensions, each measured before and after, and each only adds protection or recall:

- **Local name detection (NER).** A BERT model running inside the container adds person names that
  the rules miss, such as names without a label. On a labelled set of hard cases
  ([test/fixtures/ner-eval.json](test/fixtures/ner-eval.json)), recall rose from 27 % to 97 %. It
  only adds masking, and the service refuses to start without it. See D15;
  `NER_MODEL_PATH=<model folder> node scripts/eval-ner.ts --ner` reproduces the numbers
  (without `--ner`: the rules alone).
- **Hybrid search.** Chunks are masked with type tokens (`[name]`…), embedded with `bge-m3`, and
  the vector results are merged with BM25 (Reciprocal Rank Fusion). On 10 questions over the 12
  PDFs, the right page reached the top 6 for 8 instead of 5, including 3 of 5 questions that share
  no word with their page. See D16; `node --env-file=.env scripts/eval-retrieval.ts` reproduces the numbers
  (needs `pdf/`; about 17 embedding calls, then cached in `.cache/`).

## Enhancements

What got measurably better during the project, from the first working version to the final one.

| Area | Before | After | How it was measured |
|---|---|---|---|
| Name detection, **recall** | 27 % (9 of 33 names) | **97 %** (32 of 33) | labelled hard cases, `scripts/eval-ner.ts` (D15) |
| Name detection, **precision** | 82 % | **88 %** | same set: share of masked spans that really are names |
| Unlabelled names in the real PDFs | not masked | masked (e.g. Konrad Knudson, Harlan Barber, James Wilson) | NER run over the 12 PDFs |
| Retrieval, right page in the **top 6** | 5 of 10 | **8 of 10** | 10 questions with known pages, `scripts/eval-retrieval.ts` (D16) |
| Retrieval, right page **first** | 4 of 10 | **5 of 10** | same questions |
| Questions sharing **no word** with their page | 0 of 5 found | **3 of 5** | same questions (synonym-only) |
| Off-topic questions | – | **no hits**: highest similarity 0.41, below the 0.5 threshold | "no hits, no model call" still holds |
| **Over-masking** of ordinary words | 938 masked name spots | **720** (−23 %), no full name unmasked | all 12 PDFs, as an operator request masks them (D11, D14) |
| Operator search for words like "Agriculture", "Department" | 0 of 6 shared hits with a reviewer | **6 of 6** | top-6 overlap, operator vs reviewer |
| Operator search for "Oranges" / "Biphenyl" | 3 / 5 of 6 | **6 / 6 of 6** | same comparison |
| Text **invented by OCR** on blank pages and covers | 9 pages (e.g. 5,232 characters on a red cover) | **0** | real run over the 12 PDFs (D13) |
| OCR calls for the 12 PDFs | 23 | **12** | blank pages are no longer sent |
| Masking leaks found by adversarial privacy reviews | – | **all fixed** with a regression test, or recorded as a known limit | one review per phase, e.g. 7 leak types in phase 4 |
| Tests | – | **1,171**, no network | `npm test` |
| Tests that catch a deliberately broken safeguard | – | **33 of 34** breaks caught | manual mutation testing (masking off, access check skipped, …) |

## More

- Behaviour and every resolved ambiguity: [docs/SPEC.md](docs/SPEC.md)
- Design decisions and known limits: [docs/DECISIONS.md](docs/DECISIONS.md) (limits in D8 and
  D11–D16)
- How the work was planned, phase by phase: [docs/PLAN.md](docs/PLAN.md)
- The license acceptance statement for [SUBMISSION_LICENSE.md](SUBMISSION_LICENSE.md) is sent
  separately through the recruitment channel, with the commit hash of this archive.
- Developed with Claude Code; its project instructions are in `CLAUDE.md` and its agents and
  skill in `.claude/`.
