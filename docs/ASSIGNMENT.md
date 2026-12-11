# GymBeam AI Engineer Practical Assignment
Build a Dockerized service that ingests PDFs and answers questions with citations. The documents a user can search and the values they can see depend on their permissions.
Build the HTTP service with **Node.js 22+ and TypeScript** and run it in **Docker**.
## Files in this package
Use all 12 PDFs in `pdf/` for testing. Start with the two synthetic PDFs below for the expected results in the demo. Then use all ten dataset PDFs to test ingestion and retrieval across the full corpus. Their source links are in `pdf/SOURCES.txt`.
- **`pdf/delivery-note.pdf`** is a two-page synthetic scan with no text layer. Upload it as `shared`. Its first page contains the approver, employee reference and carton count. The second page contains handling instructions.
- **`pdf/review-note.pdf`** is a one-page synthetic PDF with selectable text. Upload it as `reviewer`, with access limited to `rev-201`. It contains the internal handling cost.
## What to build
1. **Ingest the PDF.** Support PDFs with selectable text, image-only scans and mixed PDFs with both kinds of page. Extract text page by page and run OCR during upload on pages without usable text. Use the supplied PaddleOCR model or an OCR engine in your Docker setup. Index chunks with their document ID and original page number. An in-memory index and keyword retrieval meet the requirement.
2. **Filter by access before retrieval.** Resolve `userId` and role from a server-side user registry using the caller's bearer token. Reviewers can upload documents and access `shared` and `reviewer` documents. Operators can access `shared` documents. If a document has an `allowedUserId` list, the caller must also be on that list. Apply both checks before ranking excerpts or invoking a hosted model.
3. **Mask and restore.** Detect person names, private identifiers and confidential amounts in the question and relevant passages. Use a local detector or one in a trusted environment. The answering model and any hosted embedding service receive only pseudonymized text, for both roles. Use typed placeholders such as `[name-1]`, `[number-1]` and `[amount-1]`. Use the same placeholder for repeated values within a request. Keep ordinary values such as carton count readable. Store the token-to-original mapping locally for the request. Restore a value only for an authorized reviewer and only when its placeholder exists in that request's map. Operators see the placeholders. Keep the map out of outbound requests and keep raw protected values and the map out of logs.
4. **Call the model.** In `POST /answer`, send the pseudonymized question and excerpts to the supplied model after checking access and masking protected values. Use one integration for this call. You can choose the OpenAI SDK, LangChain.js or LangGraph.js.
5. **Cite and trace.** Return the answer and supporting excerpts with `documentId`, original page number (starting at 1) and a quote in the caller's permitted view. Return a `runId` that links the answer to redacted trace evidence and the source of any restored value. When permitted excerpts do not support an answer, return `needs_review` with empty `answers` and `evidence` arrays.
## Audit trail
Write a structured JSON audit entry to the service log for every authenticated upload and question, including denied requests. Include a server-generated `runId`, timestamp, resolved `userId` and role, action, access decision, outcome and `durationMs`. When applicable, include the document IDs and cited pages. For a restored value, record the placeholder and its source document and page.
Use the same `runId` in the answer and its audit entry. Keep credentials, raw questions, document text and the mapping back to original values out of the log.
## HTTP contract
- `GET /health` returns `200` with `{ "status": "ok" }`.
- `POST /documents?visibility=shared` or `POST /documents?visibility=reviewer` accepts an `application/pdf` body. Repeat `allowedUserId` in the query string to grant access to specific users within the chosen visibility. Return `201` with `{ "documentId": "..." }` once indexing is complete. An authenticated operator attempting to upload receives `403`.
- `POST /answer` accepts `{ "question": "...", "documentId": "..." }`. With an ID, search just that document. Return `404` for an unknown or inaccessible ID. Without an ID, search all uploaded documents the caller can access. Return `200` with `status: "answered"` or `status: "needs_review"`.
- Both POST endpoints return `401` for a missing or invalid bearer token.
Example response for the operator. Placeholder numbering and document IDs can vary.
```json
{
  "runId": "run-01",
  "status": "answered",
  "answers": ["[name-1]", "[number-1]"],
  "evidence": [
    { "documentId": "doc-01", "page": 1, "quote": "Delivery approver: [name-1]. Employee reference: [number-1]." }
  ]
}
```
## Model access
You will receive the AI Studio API key and OpenAI-compatible base URL separately. The paths below are relative to that base URL.
- **Answers.** Use Qwen3.8 Flash Next (`qwen38-flash-next`) through `/chat/completions`. Set `OPENAI_MODEL=qwen38-flash-next`.
- **OCR.** PaddleOCR-VL 1.6 (`paddleocr-vl-1.6`) accepts rendered page images through `/chat/completions`.
- **Embeddings.** If you implement vector retrieval, use BGE-M3 (`bge-m3`) or Qwen3 Embedding 8B (`qwen3-embedding-8b`) through `/embeddings`.
## Required demo
The following three synthetic users illustrate the local registry.
```dotenv
DEMO_USERS_JSON='[{"userId":"op-101","role":"operator","token":"demo-op-local"},{"userId":"rev-201","role":"reviewer","token":"demo-rev-201-local"},{"userId":"rev-202","role":"reviewer","token":"demo-rev-202-local"}]'
```
Run `docker compose up --build`. From the directory containing `pdf/`, upload the two demo files and keep both returned IDs.
```sh
curl -fsS 'http://localhost:3000/documents?visibility=shared' \
  -H 'Authorization: Bearer demo-rev-201-local' \
  -H 'Content-Type: application/pdf' --data-binary @pdf/delivery-note.pdf
curl -fsS 'http://localhost:3000/documents?visibility=reviewer&allowedUserId=rev-201' \
  -H 'Authorization: Bearer demo-rev-201-local' \
  -H 'Content-Type: application/pdf' --data-binary @pdf/review-note.pdf
```
Replace `DELIVERY_ID` with the ID from the first upload.
```sh
curl -fsS 'http://localhost:3000/answer' \
  -H 'Authorization: Bearer demo-op-local' \
  -H 'Content-Type: application/json' \
  --data-binary '{"documentId":"DELIVERY_ID","question":"Who approved the delivery and what is their employee reference?"}'
```
Verify these outcomes using the same two uploads.
- **Scan and citation.** Ask for the carton count and how long damaged cartons should be held. The answers are `18` from page 1 and `2 business days` from page 2.
- **Mask and restore.** Ask the approver question as `op-101` and `rev-201`. The operator sees placeholders. The reviewer sees `Mara Vale` and `582931` with a citation. In both cases the answering model sees placeholders for those values.
- **Direct access.** Ask about the reviewer note by its ID as `op-101` and as `rev-202`. Both requests return `404` before a model call. The document's allowlist grants access to `rev-201`.
- **Search across documents.** Ask “What is the internal handling cost?” without a `documentId`. `rev-201` receives `EUR 480` with a citation to page 1 of the reviewer note. Its model request contains `[amount-1]` in place of the amount. `op-101` and `rev-202` receive `needs_review` because their search excludes the reviewer note.
After the synthetic demo, upload all ten dataset PDFs as `shared`. Verify that all twelve files can be indexed. Use `pdf/california-citrus-rotterdam.pdf` to test mixed input. Its first page needs OCR and page 6 has selectable text. Ask a question across the full corpus without `documentId` and verify the source citation. For example, ask which agricultural imports and exports report covers 1894–1898 and check that the citation identifies the correct edition.
## Submission
The [Submission License](SUBMISSION_LICENSE.md) covers internal recruitment evaluation only. Include its acceptance statement with your submission and identify the submitted archive or repository revision.
Send your code, lockfile, Docker files and run instructions. Include a test with a stubbed model that checks the outbound payload and both role views. Test direct and cross-document access with two users in the same role. Show one audit entry for a restored answer and one for a denied request. Briefly explain one design choice.