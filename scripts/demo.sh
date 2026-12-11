#!/bin/sh
# The assignment's demo against a running service: docker compose up --build, then
#   sh scripts/demo.sh
# Run from the directory that contains pdf/. Needs only curl. Makes 8 answer-model calls and
# OCR calls for the pages without a text layer.
set -eu
URL=${URL:-http://localhost:3000}
OP='demo-op-local' REV1='demo-rev-201-local' REV2='demo-rev-202-local'

# POST and print the status code and body.
post() { # token path content-type data
  curl -sS -X POST "$URL$2" -H "Authorization: Bearer $1" -H "Content-Type: $3" --data-binary "$4" -w ' [HTTP %{http_code}]\n'
}
upload() { # token query file
  post "$1" "/documents?$2" application/pdf "@$3"
}
ask() { # token question [documentId]
  if [ -n "${3:-}" ]; then body="{\"documentId\":\"$3\",\"question\":\"$2\"}"; else body="{\"question\":\"$2\"}"; fi
  post "$1" /answer application/json "$body"
}
id_of() { sed -n 's/.*"documentId":"\([^"]*\)".*/\1/p'; }
step() { printf '\n== %s\n' "$*"; }

curl -fsS "$URL/health" >/dev/null || { echo "Service not reachable at $URL" >&2; exit 1; }

step 'Upload the two demo files as rev-201'
DELIVERY=$(upload "$REV1" 'visibility=shared' pdf/delivery-note.pdf | tee /dev/stderr | id_of)
REVIEW=$(upload "$REV1" 'visibility=reviewer&allowedUserId=rev-201' pdf/review-note.pdf | tee /dev/stderr | id_of)
# Without an ID, the questions below would silently search every document.
[ -n "$DELIVERY" ] && [ -n "$REVIEW" ] || { echo 'Upload failed' >&2; exit 1; }

step 'Scan and citation: op-101'
ask "$OP" 'What is the carton count and how long should damaged cartons be held?' "$DELIVERY"

APPROVER='Who approved the delivery and what is their employee reference?'
step 'Mask and restore: op-101, then rev-201'
ask "$OP" "$APPROVER" "$DELIVERY"
ask "$REV1" "$APPROVER" "$DELIVERY"

COST='What is the internal handling cost?'
step 'Direct access to the review note: op-101 and rev-202 (404, no model call), then rev-201'
ask "$OP" "$COST" "$REVIEW"
ask "$REV2" "$COST" "$REVIEW"
ask "$REV1" "$COST" "$REVIEW"

step 'Search across documents: rev-201, op-101, rev-202'
ask "$REV1" "$COST"
ask "$OP" "$COST"
ask "$REV2" "$COST"

step 'Upload the ten dataset PDFs as shared'
for file in pdf/*.pdf; do
  case "$file" in pdf/delivery-note.pdf | pdf/review-note.pdf) continue ;; esac
  printf '%s: ' "$file"
  upload "$REV1" 'visibility=shared' "$file"
done

step 'Search the full corpus: op-101'
ask "$OP" 'Which agricultural imports and exports report covers 1894–1898?'

printf '\nDone. The audit trail: docker compose logs app\n'
