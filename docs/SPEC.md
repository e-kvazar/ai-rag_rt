# SPEC — our interpretation of the assignment

`docs/ASSIGNMENT.md` says *what*. This file says *exactly how* we behave, including
every ambiguity we resolved. Tests are written against this file.

---

## 1. Users and roles

Registry = `DEMO_USERS_JSON` (array of `{ userId, role, token }`), parsed and validated
at startup.
Lookup: the `Authorization` header must be `Bearer <token>` (scheme
case-insensitive, exactly one space, then one token with no whitespace; `Bearer  abc`
with two spaces → 401). Whitespace around the whole header value is not our concern:
Node's HTTP parser strips it before we see it. The token is compared against
every registry entry in constant time (`crypto.timingSafeEqual` on equal-length
buffers, unequal length = no match). Anything else → 401.

| Role | Upload | Visibilities readable | Sees protected values |
|---|---|---|---|
| `reviewer` | yes | `shared`, `reviewer` | yes (restored) |
| `operator` | no → 403 | `shared` | no (placeholders) |

**Registry validation at startup (fail fast, fail closed).** The service refuses to
start if `DEMO_USERS_JSON`:
- is missing, not valid JSON, or not a non-empty array
- has an entry without a non-empty string `userId` and `token`
- has a `token` containing any whitespace or control character (tokens are never trimmed)
- has a `role` other than `reviewer` or `operator`
- contains a duplicate `token` or a duplicate `userId`
- has a `userId` equal to any entry's `token` (user IDs are logged); the error gives the index only

Error messages identify the entry by array index and `userId` only, never by token
value. Example: `DEMO_USERS_JSON: duplicate token at entries 0 and 2 (op-101, rev-201)`.

## 2. Documents and access

Document metadata: `{ documentId, visibility, allowedUserIds: string[], uploadedBy, pageCount, createdAt }`.
Each document also stores its locally detected spans, person names and identifiers (§6).
They are never logged or returned.

`canAccess(user, doc)` is true iff:
1. the role may read `doc.visibility`, AND
2. `doc.allowedUserIds` is empty OR contains `user.userId`.

The allowlist also applies to `shared` documents (it can restrict operators too).

`documentId` format: server-generated, `doc-<random>` (not guessable, not sequential).

## 3. HTTP contract

### `GET /health`
`200 { "status": "ok" }`. No auth, no audit.

### `POST /documents?visibility=shared|reviewer[&allowedUserId=…]*`
Body: raw `application/pdf`. Order of checks:

| Check | Response |
|---|---|
| missing / unknown bearer token | `401` — checked before the body is read |
| role is operator | `403` (audited, decision `denied`) |
| `visibility` missing or not `shared`/`reviewer` | `400` |
| any `allowedUserId` empty or whitespace-only | `400` — never silently dropped, which would widen access |
| any other query parameter | `400` — a typo such as `allowedUserID` must not widen access |
| body empty, wrong content type, or not starting with `%PDF-` | `400` (415 for wrong content type) |
| ingestion failure | `422` |
| success | `201 { "documentId": "..." }` — only after indexing is complete |

`allowedUserId` may repeat; parse as an array, trim, de-duplicate. Unknown user IDs are
accepted (the registry may change). No `allowedUserId` at all means no allowlist.
Body limit: 50 MB (`413`). Role and query checks run before the body is read.

### `POST /answer`
Body: `{ "question": string (1–2000 chars, not blank), "documentId"?: non-empty string }`.
Any other field, such as a mistyped `documentID`, is a `400`: ignoring it would silently
search everything the caller may access.

| Check | Response |
|---|---|
| missing / unknown token | `401` |
| invalid body | `400` |
| `documentId` unknown OR not accessible | `404` — before retrieval and before any model call |
| model call still failing after its retry (§7) | `502`, audit outcome `error` |
| otherwise | `200` with `answered` or `needs_review` |

Response:
```json
{
  "runId": "run-…",
  "status": "answered" | "needs_review",
  "answers": ["..."],
  "evidence": [{ "documentId": "doc-…", "page": 1, "quote": "..." }]
}
```
`needs_review` ⇒ `answers: []` and `evidence: []`. Error bodies: `{ "error": "<code>", "runId": "..." }`.

## 4. Ingestion

Pages are 1-based. A page has "usable text" if its extracted text has ≥ 20 letters and
≥ 50 % of non-space characters are letters/digits/punctuation, and at most 80 % of its words
are single letters (letter-spaced text would hide values from detection); otherwise it is OCR'd.
Each page keeps `{ pageNumber, text, source: "text" | "ocr" }`.

Empty OCR output is an empty page (`text: ""`, `source: "ocr"`), not an error: the
page keeps its number, produces no chunks, and the upload still succeeds. A failed
OCR call is an ingestion failure (`422`).

- Text layer: `pdfjs-dist`. Pages without usable text are rendered to PNG at 150 DPI, at most
  2,000 pixels on the longest side, and sent to `OCR_MODEL` with the retry rules of §7.
- OCR output: HTML, Markdown, LaTeX and table markup is removed before detection, because markup
  between a label and its value would hide the value.
- Three guards against text that OCR invents on blank pages and covers. Such a page becomes an
  empty page, and only their number is logged (`discardedPages`):
  1. no visible marks on the rendered page (OCR is not called);
  2. the reply was cut off at the length limit;
  3. most characters of the reply are in a non-Latin script.
- At most 3 OCR calls at once across all uploads. At most 500 pages per document (`422`).

## 5. Retrieval

- Chunks never cross page boundaries. ~120 words per chunk, ~30-word overlap.
  Each chunk: `{ chunkId, documentId, page, start, end, text }`, where `start` (inclusive)
  and `end` (exclusive) are offsets into the page text: `text = pageText.slice(start, end)`.
- Tokenizer: lowercase, Unicode-aware, splits on non-alphanumerics (so `1894–1898` →
  `1894`, `1898`), removes a small English stopword list, light suffix stemming.
- BM25 (`k1 = 1.2`, `b = 0.75`) with `idf = ln(1 + (N - df + 0.5) / (df + 0.5))`, which
  stays positive even when the searched set is a single chunk.
- **Corpus statistics (N, df, avg length) are computed only over the documents
  actually searched:** the given document when `documentId` is set, otherwise all
  documents the caller may access.
- **Two token streams per chunk:** the full text for reviewers; for operators, a version with
  each protected span (§6) replaced by its type (`name`, `number`, `amount`, `email`). So an
  operator's hits, scores and response times cannot confirm a guessed value. Per request, the
  spans also include values known from any other document the operator may access. Terms are
  never dropped from the question: a readable word that finds nothing would confirm a value.
- **Hybrid search (phase 11):** each chunk also has a vector from the hosted `bge-m3` embedding
  service, computed at upload from the chunk **masked with type tokens** (`[name]`, `[number]`…),
  using its spans plus the protected values of **all** stored documents (option A). An upload that
  reveals new values re-embeds earlier chunks containing them; if that fails, they lose their
  vector. The question is masked the same way (for operators also every guess-like span, §7) and
  embedded once per request; if that fails, search is BM25 only. Vector hits need cosine ≥ 0.5,
  over the same permitted chunks; BM25 and vector lists (top 20 each) are merged with Reciprocal
  Rank Fusion (k = 60).
- Return the top `K = 6` chunks with score > 0. Zero hits ⇒ `needs_review`
  without calling the model.

## 6. Privacy: detection, masking, restore

### What is protected
| Type | Placeholder | Initial rules (tune with real PDFs) |
|---|---|---|
| Person name | `[name-n]` | Names of 2–4 capitalized words, with lowercase particles (`van`, `de`, `von`, `der`, `da`), after person labels (`approver`, `approved by`, `signed`, `name`, `employee`, `contact`, `prepared by`, `reviewed by`…) or after `By`; each name in a list joined by `and`, `,` or `&`; names with initials (`G. L. Rygg`, `E. M, Harvey`), but not `U.S.` + `Department`, `Dept`, `Government` or `Agriculture`. See "Finding names" below |
| Private identifier | `[number-n]` | Value after identifier labels (`reference`, `ref`, `ID`, `employee no`, `account`, `IBAN`, `phone`…), only if the value contains a digit (`account receivable` is not masked); standalone digit runs of ≥ 5 digits that are not years (1800–2100) |
| Confidential amount | `[amount-n]` | Currency + number in either order: `EUR 480`, `480 EUR`, `€480`, `$1,200.50`, `USD`, `CZK`, `GBP`… |
| Email address | `[email-n]` | Anything shaped like `name@domain.tld` |

**Not protected (must stay readable):** counts and quantities (`18 cartons`), durations
(`2 business days`), years, page numbers, dates, percentages.

Matching details:
- Labels match case-insensitively; the name itself must be capitalized (so
  `Employee reference:` is never read as a name) and is detected within one line, though that line may be up to 3
  line breaks below a label ending in a colon.
- Trailing sentence punctuation stays outside the placeholder: `EUR 480.` → `[amount-1].`
- Every currency amount is treated as confidential, including public prices (D5).
- **Text clean-up:** page text (at upload, before chunking and detection) and the question
  (before detection) are normalized, so all offsets refer to normalized text: NFKC, zero-width
  characters removed, NBSP → space, dashes and quotes unified. Diacritics are kept, and so are
  fractions, superscripts and symbols (NFKC would turn `40½` into `401⁄2`, `№5` into `No5`).
  A zero-width character between a word and a 5+ digit number becomes a space, so the
  number stays detectable. Literal text like `[name-1]` becomes `(name-1)`, so it can never
  be restored as a real placeholder.
- **Joined names:** removing a zero-width character can join a name (`Mara\u200BVale` →
  `MaraVale`). Spaces inside a known name are therefore optional when matching, and a joined
  name after a person label counts as a name.
- **Repeated identifiers:** an identifier found by its label is masked everywhere else it
  occurs, if it has ≥ 4 characters, on word boundaries. Years stay readable.

These rules are frozen until phase 8 unless a test shows a leak.

### Local NER (phase 10)
- A local model (`Xenova/bert-base-NER`, quantized, baked into the image; remote models off) marks
  person names in each page at upload and in the question. Only `PER` with confidence ≥ 0.8 counts.
- It only **adds** spans: rule spans are never removed. Names never span a line break, a comma or
  a sentence end.
- Its names join the document's name list, so they are masked everywhere, except names without a
  word of ≥ 3 letters (initials such as `R.E`), which are masked only where found. A one-word
  name follows the name-part rules, including D14.
- The guessing cap (§7) never uses NER. If the model can't load, the service doesn't start.

### Detecting on whole pages
- **At upload:** detect on each whole page and store spans `{ start, end, type }` (offsets
  into the page text). This includes every occurrence of the document's own names and
  repeated identifiers.
- **Per request:** a span that overlaps a chunk, even partially, is masked in that chunk
  with the placeholder of the **full** value. So `EUR` | `480` and `…approver: Mara` |
  `Vale.…` split across two chunks are masked in both.
- Names and identifiers that come from elsewhere (other accessible documents, the question)
  are also matched against the whole page, then clipped to the chunk.

### Finding names
1. **At upload:** run the name rules on each whole document and store the result as
   that document's name list.
2. **Per request:** take the name lists of the documents the caller may access and
   mask every occurrence in the question and excerpts, labelled or not. Line breaks
   inside a name count as spaces. Full names (2+ words) match in any case: `mara vale`.
   **Never use a name list from a forbidden document:**
   masking a name would reveal that it exists there.
3. **Question only:** also run a generic detector: capitalized sequences of 2+ words.
   A sentence's first word is skipped only if it is a common opener (`Who`, `What`, `When`,
   `Did`, `Is`, `Does`…): `Did Mara Vale approve it?` and `Mara Vale approved it?` both
   → `Mara Vale`. Over-masking places (`Los Angeles`) is accepted (D6).
   Anything found is masked in the excerpts too.
4. **Name parts:** a single first name or surname of a known name from a permitted document
   is masked, only if capitalized, ≥ 3 letters and not a stopword (`Did Vale approve it?`).
   It gets the full name's placeholder only if that full name appears in the **same
   document**; otherwise, or if several names share the part, it gets its own placeholder.
   **Exception (D14):** the only part of a name (`Oranges` in `B. Oranges`) is not masked on its own in a document that also uses the word in
   lowercase, outside known full names, emails and addresses (`Oranges` / `oranges`). In the
   question, this must hold for every accessible document that has such a name.
   In the question, a part that belongs to exactly one known name gets that name's placeholder.

### Pseudonymizer (one instance per request)
- Masks the question AND all retrieved excerpts with **one shared map**, so the
  same original value ⇒ the same placeholder everywhere in the request.
- Numbering starts at 1 per type per request, in order of first appearance
  (excerpts in rank order first, then the question: otherwise the number would reveal
  which guess in an operator's question matched).
- Map entry: `placeholder → { original, type, sources }`, where `sources` lists every sent
  excerpt containing the value, plus `"question"` if it occurs there.
- Lives only in memory for the request, then is discarded. Never logged, never sent.

### Restore
- `answers[]` are restored through the placeholder map.
- Evidence `quote`s are not: for a reviewer, the quote's position in the masked excerpt is
  mapped back through the span offsets and the **original chunk text** is returned verbatim.
  Operators get the masked quote.
- Only if caller role = `reviewer`.
- Only placeholders present in this request's map; unknown placeholders (e.g. one the
  model hallucinated) stay as they are.
- Operators receive placeholders unchanged — even for `shared` documents.
- Audit source of a restored value: the first cited excerpt containing it; else the
  first sent excerpt containing it; `"question"` only if it occurs in no sent excerpt.

## 7. Model call

- One integration: `openai` SDK, `baseURL = OPENAI_BASE_URL`, `model = OPENAI_MODEL`.
- Input: masked question + masked excerpts labelled `E1..Ek` (page/document metadata
  is NOT needed by the model and is not sent).
- System prompt: answer only from excerpts; copy placeholders verbatim; never guess
  values behind placeholders; if excerpts don't answer, return `supported: false`.
- Output (JSON, parsed + validated with zod):
  `{ "supported": boolean, "answers": string[], "citations": [{ "excerpt": "E2", "quote": "..." }] }`
- `temperature: 0`, timeout 60 s, 1 retry on network/5xx/invalid JSON. On 429: up to 2
  retries, waiting as long as `Retry-After` says, all within 60 s of the first attempt. No
  retry on any other 4xx. If it still fails: `502`, audit outcome `error`.
- Errors never contain request or reply content.

### Post-validation (in code, never trust the model)
- Drop citations whose quote is trivial: fewer than two words and no placeholder.
- Drop citations whose excerpt label wasn't sent or whose quote isn't a substring of
  that masked excerpt (whitespace-normalized comparison).
- `supported: false`, no answer that isn't blank, or no valid citation ⇒ `needs_review`.
- Keyword overlap alone can trigger a model call ("handling cost" matches "Handling
  instructions"). `needs_review` then relies on `supported: false` and the citation check.
- **Guessing cap (operators only):** a question with more than 5 distinct guess-like
  candidates ⇒ `needs_review` without calling the model, audited with
  `reason: "too_many_protected_values"`. Candidates count **whether or not they match a known
  value**: capitalized word sequences (one word or more; one candidate per 4 words, rounded
  up, since a name has at most 4; a sentence's first word is skipped only if it is a common
  opener, the same list as in §6), digit runs of ≥ 4 characters except years 1800–2100,
  currency amounts and emails, plus whatever else the §6 rules find in the question on its
  own. The count never depends on stored values:
  otherwise being refused would confirm a guess. Overlapping candidates count once.
- Evidence = valid citations mapped back to `{ documentId, page }`, de-duplicated.

## 8. Audit log

One JSON line to stdout per authenticated `upload` or `answer` request, including
denials (403, 404). A 401 logs only `type`, `runId`, `timestamp`, `userId: null` and
`outcome: "unauthorized"`.

```json
{
  "type": "audit",
  "runId": "run-…",
  "timestamp": "ISO-8601",
  "userId": "rev-201",
  "role": "reviewer",
  "action": "upload" | "answer",
  "accessDecision": "allowed" | "denied" | "not_evaluated",
  "outcome": "indexed" | "answered" | "needs_review" | "forbidden" | "not_found" | "bad_request" | "unauthorized" | "error",
  "durationMs": 812,
  "documentIds": ["doc-…"],
  "citedPages": [{ "documentId": "doc-…", "page": 1 }],
  "restored": [{ "placeholder": "[amount-1]", "documentId": "doc-…", "page": 1 }],
  "maskedCounts": { "name": 1, "number": 1, "amount": 0, "email": 0 },
  "modelCalled": true,
  "discardedPages": 0,
  "reason": "too_many_protected_values"
}
```

- `documentIds` for `answer`: the requested document, or else the documents whose excerpts
  were sent to the model.
- `discardedPages` is present only for a successful upload (§4).
- `reason` is present only when it applies; that value is the only one so far.
- `accessDecision` is `not_evaluated` when validation fails before the access check
  (400, 415); `denied` for 403 and 404; otherwise `allowed`.
- `documentIds` lists only IDs of documents that exist. A submitted ID that matches no
  document is never logged, because it can contain anything.
- A restored value with no document source is `{ "placeholder": "[name-1]", "source": "question" }`.

Never in the log: token, raw question, document text, excerpts, original values,
the map, model input/output text.

`runId` is the same in the HTTP response and its audit line.

## 9. Resolved ambiguities

| Question | Decision |
|---|---|
| 403 or 404 for an existing doc the caller can't access? | 404 — the service doesn't reveal that the document exists |
| Can rev-202 see real values in the shared delivery note? | Yes — restore depends on role, the doc is accessible |
| Does the allowlist apply to `shared` docs? | Yes, the rule is generic |
| Hosted OCR sees raw scans — allowed? | Yes, the assignment explicitly allows it; noted in DECISIONS.md |
| Vector search? | BM25 only until phase 11; then hybrid BM25 + vectors over masked chunks (D16) |
| Log 401s? | Minimal line, no user details |
| Can an uploader exclude themselves via allowlist? | Allowed; their choice |
| Empty `allowedUserId=`? | 400 — ignoring it would widen access |
| Model fails after its retry? | 502, audit outcome `error` |
| Which documents feed BM25 statistics? | Only those actually searched |
| Whose names are masked? | Names from documents the caller may access, plus names found in the question |
| Are public prices confidential? | Yes, all currency amounts are masked (D5) |