# Design decisions
 
Short entries: context → decision → why → trade-off. One of these becomes the
"briefly explain one design choice" part of the submission.
 
---
 
## D1 — BM25 statistics computed over the documents actually searched
**Context:** BM25's IDF and average length depend on which chunks are counted.
**Decision:** filter to permitted documents first, then build/score BM25 on that set, or on
just the given document when `documentId` is set. IDF uses the non-negative `ln(1 + …)`
form, because the classic one goes negative on very small sets.
**Why:** a forbidden document must not influence ranking at all, not even indirectly
through corpus statistics. This is the strict reading of "apply checks before ranking".
**Trade-off:** slightly more work per request; negligible at this corpus size.
 
## D2 — Keyword retrieval instead of embeddings (superseded by D16 in phase 11)
**Decision:** BM25 only; no hosted embedding service.
**Why:** embeddings would require masking chunks before embedding, adding a second
privacy surface. Questions in scope are keyword-friendly (years, labels, amounts).
**Trade-off:** no synonym matching ("price" vs "cost").
 
## D3 — 404 for inaccessible documents
**Decision:** same response as for an unknown ID.
**Why:** a 403 would confirm the document exists.
 
## D4 — Hosted OCR receives raw page images
**Decision:** pages without usable text go to the hosted `paddleocr-vl-1.6`.
**Why:** explicitly allowed by the assignment, and it reads scans well.
**Trade-off:** the OCR model sees unmasked page images; the answer model never sees unmasked
text. Local Tesseract would keep scans inside the container, at lower quality.

## D5 — All currency amounts are masked, including public prices
**Context:** the dataset PDFs contain public figures such as `$530,000`; nothing in the
text separates them from confidential amounts.
**Decision:** mask every currency amount.
**Why:** over-masking is the safe failure; missing a confidential amount is a leak.
**Trade-off:** operators see `[amount-n]` instead of public prices. Accepted deliberately.

## D6 — Names are stored per document and applied by access
**Context:** label rules miss unlabelled mentions ("Mara Vale confirmed the delivery")
when the labelled line isn't retrieved.
**Decision:** detect names once per document at upload. In a request, apply only the lists
of documents the caller may access, plus a generic detector on the question.
**Why:** a global name list would leak: seeing a name masked would reveal that it exists
in a document the caller can't see.
**Trade-off:** the generic detector can over-mask places and organisations in questions,
including at a sentence start. Hiding a city is better than leaking a name.

## D7 — The audit line is written before the response is sent
**Context:** Fastify's `onResponse` hook never fires if the client hangs up first.
**Decision:** audit in `onSend`, and fail the request if the audit write fails.
**Why:** otherwise a caller could ask a question, disconnect, and leave no trace.
**Trade-off:** `durationMs` excludes sending the response; a broken log means no answers,
and an upload whose audit write fails returns 500 although the document is already stored.

## D8 — Known limits of masking
**Context:** detection is rule-based and works one page at a time.
**Accepted limits:**
- A value split across two pages (`EUR` ends one, `480` starts the next) is not detected.
- An operator can check guesses ("is it 582931?"): the assignment requires the same
  placeholder for repeated values, so a correct guess shares the excerpt's one. Listing
  several guesses in one question checks them all at once.
  The faster routes, search hits and placeholder numbering, are closed (SPEC §5, §6); for vector
  search, see D16.
- A table with its labels in a header row and the values in the row below: names and short
  identifiers in it are not detected. Nor are they on a single letter-spaced line of a normal page.
- Homoglyphs, such as Cyrillic letters inside a Latin name, can evade matching.
**Why:** all are rare or slow to exploit.
**In production:** rate limiting plus alerts on the audit log would catch repeated guessing.

## D9 — Operator questions are capped at 5 guess-like values
**Context:** one question can list hundreds of guesses, and the model can then be asked which
one matched an excerpt (D8).
**Decision:** more than 5 distinct candidates in an operator's question returns `needs_review`
without calling the model, and the audit line says why. Candidates (SPEC §7) count whether or
not they match a known value.
**Why:** bare surnames and similar are masked only when they are right. Counting masked values
alone let 11 guesses count as 2, so wrong guesses must count too. Real questions rarely name
more than a few such values.
The count looks at the question alone. If it used stored values, a refusal would confirm a guess.
**Trade-off:** this caps guessing but doesn't remove it. One candidate covers up to 4 capitalized
words, so about 10 spaced or 20 joined full names still fit in a question. Wrong guesses written
as lowercase names or short codes (`AB-11`) are hardly counted. A genuine question naming many
places or people is refused.

## D10 — Reviewer quotes come from the original text, not the placeholder map
**Context:** "Vale" in one document may not be the "Mara Vale" of another; one spelling of a
value stands for all of them in the map.
**Decision:** quotes are copied verbatim from the stored chunk; only answers use the map. A name
part is linked to a full name only within the same document.
**Why:** a citation must say what the page says, and must not name the wrong person.
**Trade-off:** the model sees two placeholders where one person may be meant.

## D11 — Full-name matches in the dataset PDFs may be over-masked
**Context:** the initials rule reads "letter, full stop, capitalized word" as a person, so it also
catches "B. Oranges" and "Ship F. Temperatures" in the USDA reports.
**Decision:** keep masking them. Only `U.S.` followed by Department, Dept, Government or
Agriculture is exempt, as that is never a person.
**Why:** to a rule, "B. Oranges" and "B. Smith" look the same, so masking less could expose a
real name. Over-masking leaks nothing.
**Trade-off:** placeholders for some ordinary phrases.

## D12 — PDFs are parsed in the service's own process
**Context:** a crafted PDF of a few kilobytes can make the PDF library use gigabytes of memory or
block the event loop.
**Decision:** cap pages, image sizes and render sizes, but accept the rest for this demo.
**Why:** only reviewers can upload, and nothing leaks; the worst case is a restart, which empties
the in-memory index.
**In production:** extract in a separate process with a time and memory limit.

## D13 — OCR output that looks invented is discarded
**Context:** on blank pages and covers the OCR model invents text: Chinese book titles, a maths
problem, "2023". A citation could then quote something that isn't in the document.
**Decision:** skip pages with no visible marks; drop replies that hit the length limit or are
mostly in a non-Latin script.
**Why:** a wrong citation is worse than a missing page.
**Trade-off:** dense tables whose OCR is cut off are lost, as are scans in other scripts.

## D14 — Ordinary words are not masked on their own (an exception to "never unmask")
**Context:** every word of a detected name is also masked on its own. After false names such as
"B. Oranges", that hid "Oranges", "Temperatures" and "Department" everywhere, spoiled answers and
made the words unsearchable for operators.
**Decision:** a single word is not masked on its own in a document that also uses it in lowercase,
if it is the only word of its name ("B. Oranges"). Words of longer names always stay masked.
Lowercase inside a known full name, an email or a web address doesn't count.
**Why:** a word that a document also uses in lowercase is most likely an ordinary word. This
is a deliberate, bounded exception: a bare surname that is also a common word ("Vale" of
"G. L. Vale", in a document about a vale) can become visible. Full names never do, which is why
longer names are excluded: "Brown, Grace" could otherwise appear.
**Trade-off:** that bare-surname case. On the dataset, every occurrence it uncovered was an ordinary word.

## D15 — A local NER model is added on top of the rules
**Context:** the regex rules only catch names after a known label or with initials. On a labelled
set of 42 hard cases with 33 names (`test/fixtures/ner-eval.json`) they masked 27 % of names.
**Decision:** a local BERT NER model adds person names at upload and in the question. It only adds
masking, runs offline inside the container, and the service refuses to start without it.
**Result:** recall 27 % → 97 %, precision 82 % → 88 % on that set (threshold 0.8; 0.5–0.8 gave the
same numbers). On the 12 real PDFs it found unlabelled names such as Konrad Knudson and
Harlan Barber.
**Trade-off:** the image grows to about 1.8 GB; produce names (Bing, Crenshaw, Okra) are sometimes
masked; reversed initials ("Hardwick, P. E.") are still missed; NER isn't used for the guessing cap,
so its view of names can't turn refusals into an oracle.
**Hardening:** the model's revision and file hashes are pinned in the Dockerfile; the library's own
logging is off (it would print a failed run's input); pages go to the model in batches that never
exceed its 512-piece limit; at most 2 model runs at once.

## D16 — Hybrid search over chunks masked before embedding
**Context:** BM25 can't find a page that shares no word with the question ("price" vs "cost").
The assignment allows `bge-m3` through `/embeddings`, but a hosted embedding service may only see
pseudonymized text.
**Decision:**
- Chunks are masked with type tokens (`[name]`…) using the protected values of **all** stored
  documents, then embedded at upload. Vectors and BM25 are merged with Reciprocal Rank Fusion; a
  vector hit needs cosine ≥ 0.5, over the same permitted chunks as BM25.
- When an upload reveals new values, earlier chunks containing them lose their vector at once and
  are re-embedded in the background, after the upload has replied, so the reply's timing doesn't
  depend on other documents. A late result never overwrites a newer change (per-chunk version).
- Operators' questions are also masked at every guess-like span and every word containing a
  digit before embedding, so a right and a wrong capitalized name or code (any shape an identifier
  can have) gives the same ranking.
**Result:** on 10 questions over the 12 PDFs, the right page was in the top 6 for 8 instead of 5;
3 of 5 questions sharing no word with their page were found (BM25: 0). Off-topic questions stay
below 0.41, so "no hits, no model call" still holds.
**Trade-offs and limits:**
- Using all documents' values means a forbidden document can slightly change a permitted chunk's
  vector: a faint ranking effect, no content. The alternative sends known names to a third party.
- A name no rule and no NER catches in its own document reaches the embedding service unmasked;
  re-embedding fixes the stored vector but can't undo that.
- A lowercase full-name guess ("mara vale") is masked only if the name is known, so it can change
  an operator's ranking: the same signal the answer model already gives (D8), and not counted by
  the guess cap (D9).
- Background re-embedding shares the event loop: a request sent right after an upload can be a few
  milliseconds slower when an earlier, possibly forbidden, document contained a new value. Noisy
  over a network and needs upload rights.
**In production:** a self-hosted embedding model (raw text never leaves), and re-embedding in a
separate worker.
