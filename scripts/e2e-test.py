#!/usr/bin/env python3
"""End-to-end verification of provenance API.

Run with the API listening on :4000 and the three v1 fixtures seeded.
"""
import json
import sys
import time
import urllib.error
import urllib.request

BASE = "http://localhost:4000"
INVOICE_V2 = "fixtures/documents/invoice-001.v2.pdf"

failures = []


def check(label, condition, detail=""):
    status = "PASS" if condition else "FAIL"
    print(f"[{status}] {label}" + (f" — {detail}" if detail else ""))
    if not condition:
        failures.append(label)


def get(path):
    return json.load(urllib.request.urlopen(BASE + path))


def post_json(path, body):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    return json.load(urllib.request.urlopen(req))


def post_file(path, filepath):
    boundary = "----provenance-test-boundary"
    with open(filepath, "rb") as fh:
        data = fh.read()
    body = b"".join(
        [
            f"--{boundary}\r\n".encode(),
            b'Content-Disposition: form-data; name="file"; filename="invoice-001.v2.pdf"\r\n',
            b"Content-Type: application/pdf\r\n\r\n",
            data,
            f"\r\n--{boundary}--\r\n".encode(),
        ]
    )
    req = urllib.request.Request(
        BASE + path,
        data=body,
        headers={"content-type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    return json.load(urllib.request.urlopen(req))


def wait_for(path, predicate, timeout=120, interval=2.0):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = get(path)
        if predicate(last):
            return last
        time.sleep(interval)
    return last


def main():
    docs = get("/api/documents")["documents"]
    invoice = next((d for d in docs if d["type"] == "invoice"), None)
    check("invoice document exists", invoice is not None)
    if not invoice:
        return 1

    doc_id = invoice["id"]
    detail = wait_for(
        f"/api/documents/{doc_id}",
        lambda d: d["activeVersion"]["status"] == "extracted",
    )
    check(
        "invoice v1 extracted",
        detail["activeVersion"]["status"] == "extracted",
        detail["activeVersion"]["status"],
    )
    values = {v["fieldKey"]: v for v in detail["values"]}
    check("invoice has 9 extracted values", len(values) == 9, str(len(values)))
    check("all evidence starts inside source text", all(
        v["evidence"] is None or 0 <= v["evidence"]["start"] < len(detail["sourceText"])
        for v in detail["values"]
    ))

    # ---- Review approve/correct ----
    post_json(f"/api/values/{values['invoice_number']['id']}/review", {"action": "approve", "reviewer": "Akshat"})
    post_json(f"/api/values/{values['currency']['id']}/review", {"action": "approve"})
    post_json(
        f"/api/values/{values['vendor_name']['id']}/review",
        {"action": "correct", "value": "Northwind Cloud Solutions Limited", "note": "Legal name"},
    )
    post_json(
        f"/api/values/{values['total_amount']['id']}/review",
        {"action": "correct", "value": "12,480.00 USD", "note": "Currency suffix"},
    )
    progress = get(f"/api/documents/{doc_id}/progress")
    check("2 approved, 2 corrected, 5 pending", (
        progress["approved"] == 2 and progress["corrected"] == 2 and progress["pending"] == 5
    ), str(progress))

    # ---- Upload v2 ----
    upload = post_file(f"/api/documents/{doc_id}/versions", INVOICE_V2)
    check("v2 upload returns 2xx with versionId", bool(upload.get("versionId")), str(upload.get("versionNumber")))

    v2 = wait_for(
        f"/api/documents/{doc_id}",
        lambda d: d["activeVersion"]["number"] == 2 and d["activeVersion"]["status"] == "extracted",
    )
    check("v2 extracted", v2["activeVersion"]["number"] == 2 and v2["activeVersion"]["status"] == "extracted")

    by_key = {v["fieldKey"]: v for v in v2["values"]}
    carried = {k: v for k, v in by_key.items() if v["carriedOver"]}
    changed = {k: v for k, v in by_key.items() if v["evidenceChanged"] and not v["carriedOver"]}

    # vendor_name is unchanged in v2 (same extracted text, same evidence hash),
    # so its correction legitimately carries forward. Only po_number and
    # total_amount actually changed in the document.
    check("3 unchanged fields carried over (invoice_number, currency, vendor_name)",
          set(carried) == {"invoice_number", "currency", "vendor_name"}, str(sorted(carried)))
    check("carried fields keep their review status",
          carried.get("invoice_number", {}).get("reviewStatus") == "approved"
          and carried.get("currency", {}).get("reviewStatus") == "approved"
          and carried.get("vendor_name", {}).get("reviewStatus") == "corrected")
    check("carried corrections keep corrected_value",
          carried.get("vendor_name", {}).get("review", {}).get("correctedValue")
          == "Northwind Cloud Solutions Limited")
    check("changed fields returned to pending",
          all(v["reviewStatus"] == "pending" for v in changed.values()),
          str(sorted(changed)))
    check("po_number + total_amount flagged as changed",
          set(changed) == {"po_number", "total_amount"}, str(sorted(changed)))
    check("changed fields show previous value",
          all(v["previous"] for v in changed.values()))
    check("changed fields expose the old effective value",
          changed.get("po_number", {}).get("previous", {}).get("effectiveValue") == "PO-7781"
          and changed.get("total_amount", {}).get("previous", {}).get("review", {}).get("correctedValue")
          == "12,480.00 USD")
    check("v2 pending count is 6", v2["progress"]["pending"] == 6, str(v2["progress"]))
    check("v2 carriedOver count is 3", v2["progress"]["carriedOver"] == 3, str(v2["progress"]))

    # ---- Reviews on a historical version stay readable ----
    v1_id = next(v["id"] for v in v2["versions"] if v["number"] == 1)
    old = get(f"/api/documents/{doc_id}?version={v1_id}")
    old_by_key = {v["fieldKey"]: v for v in old["values"]}
    check("v1 historical version is queryable", old["activeVersion"]["number"] == 1)
    check("v1 still has its original reviews",
          old_by_key["invoice_number"]["reviewStatus"] == "approved"
          and old_by_key["vendor_name"]["reviewStatus"] == "corrected")
    check("v1 reviews are not marked carried (they are the origin)",
          old_by_key["invoice_number"]["carriedOver"] is False)
    check("v1 source text is the v1 text",
          old["sourceText"] is not None and "PO-7781" in old["sourceText"]
          and "PO-7794" not in old["sourceText"])
    check("v2 source text is the v2 text",
          "PO-7794" in v2["sourceText"] and "PO-7781" not in v2["sourceText"])

    # ---- Prompt/raw response are persisted per run ----
    runs = get(f"/api/documents/{doc_id}/runs")["runs"]
    succeeded = [r for r in runs if r["status"] == "succeeded"]
    check("at least 2 succeeded runs recorded (v1, v2)", len(succeeded) >= 2, str(len(succeeded)))
    check("each succeeded run stored a prompt", all(r["prompt"] for r in succeeded))
    check("each succeeded run stored the raw LLM response", all(r["rawResponse"] for r in succeeded))
    check("prompt is the real extraction prompt",
          "po_number" in (succeeded[0]["prompt"] or ""))
    check("raw response is the full provider response with model content",
          isinstance(succeeded[0]["rawResponse"], dict)
          and "choices" in succeeded[0]["rawResponse"]
          and "po_number" in succeeded[0]["rawResponse"]["choices"][0]["message"]["content"])

    print()
    if failures:
        print(f"{len(failures)} check(s) failed:")
        for f in failures:
            print("  -", f)
        return 1
    print("All checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
