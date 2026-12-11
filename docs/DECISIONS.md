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
 
## D2 — Keyword retrieval instead of embeddings
**Decision:** BM25 only; no hosted embedding service.
**Why:** embeddings would require masking chunks before embedding, adding a second
privacy surface. Questions in scope are keyword-friendly (years, labels, amounts).
**Trade-off:** no synonym matching ("price" vs "cost").
 
## D3 — 404 for inaccessible documents
**Decision:** same response as for an unknown ID.
**Why:** a 403 would confirm the document exists.
 
## D4 — Hosted OCR receives raw page images
**Decision:** (to confirm in phase 8)
**Why / trade-off:** explicitly allowed by the assignment; a local engine would keep
scans inside the container at the cost of OCR quality and image size.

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
  The faster routes, search hits and placeholder numbering, are closed (SPEC §5, §6).
- Homoglyphs, such as Cyrillic letters inside a Latin name, can evade matching.
**Why:** all three are rare or slow to exploit.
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
