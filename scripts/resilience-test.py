#!/usr/bin/env python3
"""Resilience tests for the provenance API.

Covers the failure modes the assignment calls out explicitly:
  1. A new version uploaded while the previous version is still extracting.
  2. Redis FLUSHALL while work is in flight (durable state must survive).
  3. A hard crash (SIGKILL) mid-extraction, then restart.
  4. A genuinely unparseable PDF failing visibly, then being retried.

This script owns the API process (start/stop/restart) so it must be run with
nothing else listening on :4000. Test documents it creates are deleted at the end.
"""
import json
import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
API_DIR = os.path.join(ROOT, "api")
FIXTURES = os.path.join(ROOT, "fixtures", "documents")
BASE = "http://localhost:4000"
LOG_PATH = "/private/var/folders/vz/hrg4wy8s26xcbx3vy7b0tgjc0000gn/T/opencode/provenance-resilience.log"
DATABASE_URL = None

failures = []
created_documents = []
api_process = None
log_handle = None


def load_database_url():
    global DATABASE_URL
    env_path = os.path.join(API_DIR, ".env")
    with open(env_path) as fh:
        for line in fh:
            if line.startswith("DATABASE_URL="):
                DATABASE_URL = line.split("=", 1)[1].strip()
                break
    if not DATABASE_URL:
        raise SystemExit("DATABASE_URL missing from api/.env")


def check(label, ok, detail=""):
    print(f"[{'PASS' if ok else 'FAIL'}] {label}" + (f" — {detail}" if detail else ""), flush=True)
    if not ok:
        failures.append(label)


def get(path, timeout=30):
    return json.load(urllib.request.urlopen(BASE + path, timeout=timeout))


def post_json(path, body):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(body).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    return json.load(urllib.request.urlopen(req, timeout=30))


def upload_pdf(path, filepath, extra=None):
    boundary = "----provenance-resilience-boundary"
    with open(filepath, "rb") as fh:
        data = fh.read()
    parts = []
    for key, value in (extra or {}).items():
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
        )
    parts.append(
        b"".join(
            [
                f"--{boundary}\r\n".encode(),
                f'Content-Disposition: form-data; name="file"; filename="{os.path.basename(filepath)}"\r\n'.encode(),
                b"Content-Type: application/pdf\r\n\r\n",
                data,
                b"\r\n",
            ]
        )
    )
    parts.append(f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(
        BASE + path,
        data=b"".join(parts),
        headers={"content-type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    return json.load(urllib.request.urlopen(req, timeout=60))


def wait_until(fn, timeout, interval=2.0, description=""):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = fn()
            if last:
                return last
        except (urllib.error.URLError, ConnectionError, TimeoutError):
            pass
        time.sleep(interval)
    print(f"  (timed out after {timeout}s waiting for {description})", flush=True)
    return last


def wait_health(timeout=60):
    return wait_until(lambda: get("/api/health") if _port_open() else None, timeout, 0.5, "health")


def _port_open():
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.3)
        return sock.connect_ex(("127.0.0.1", 4000)) == 0


def kill_existing():
    subprocess.run(["pkill", "-9", "-f", "tsx src/index.ts"], check=False)
    subprocess.run(["pkill", "-9", "-f", "tsx/dist/cli.mjs src/index.ts"], check=False)
    # Also free the port directly in case the process was started another way.
    subprocess.run(
        ["bash", "-lc", "lsof -ti tcp:4000 | xargs -r kill -9"],
        check=False,
        capture_output=True,
    )
    deadline = time.time() + 15
    while time.time() < deadline and _port_open():
        time.sleep(0.3)


def start_api():
    global api_process, log_handle
    log_handle = open(LOG_PATH, "a")
    log_handle.write(f"\n===== start {time.strftime('%H:%M:%S')} =====\n")
    log_handle.flush()
    api_process = subprocess.Popen(
        ["npx", "tsx", "src/index.ts"],
        cwd=API_DIR,
        stdout=log_handle,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    ok = wait_health(90)
    if not ok:
        raise SystemExit("API failed to become healthy; see " + LOG_PATH)


def stop_api(sig=signal.SIGTERM):
    global api_process
    if not api_process:
        return
    try:
        os.killpg(os.getpgid(api_process.pid), sig)
    except ProcessLookupError:
        pass
    try:
        api_process.wait(timeout=15)
    except subprocess.TimeoutExpired:
        os.killpg(os.getpgid(api_process.pid), signal.SIGKILL)
    api_process = None


def wait_version(doc_id, number, status="extracted", timeout=240):
    def probe():
        detail = get(f"/api/documents/{doc_id}")
        match = next((v for v in detail["versions"] if v["number"] == number), None)
        return detail if match and match["status"] == status else None

    return wait_until(probe, timeout, 2.0, f"v{number} {status}")


def cleanup():
    if not created_documents:
        return
    if not _port_open():
        start_api()
    # Documents cascade to versions -> values -> reviews.
    ids = ",".join(f"'{doc_id}'" for doc_id in created_documents)
    subprocess.run(
        [
            "psql",
            DATABASE_URL,
            "-c",
            f"set search_path to provenance,public; delete from documents where id in ({ids});",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    print(f"[cleanup] deleted {len(created_documents)} test document(s)", flush=True)


def scenario_queue_behind():
    print("\n--- 1. New version uploaded while v1 is still extracting ---", flush=True)
    result = upload_pdf(
        "/api/documents",
        os.path.join(FIXTURES, "invoice-001.pdf"),
        {"type": "invoice", "title": "Resilience: queue-behind invoice"},
    )
    doc_id = result["documentId"]
    created_documents.append(doc_id)

    # Upload v2 immediately, while v1 is almost certainly still queued/extracting.
    time.sleep(0.5)
    early = get(f"/api/documents/{doc_id}")
    early_v1 = next(v for v in early["versions"] if v["number"] == 1)
    upload_pdf(f"/api/documents/{doc_id}/versions", os.path.join(FIXTURES, "invoice-001.v2.pdf"))

    detail = wait_version(doc_id, 2, "extracted", timeout=240)
    check("both versions completed (v1 then v2)", detail is not None)
    if not detail:
        return
    v1 = next(v for v in detail["versions"] if v["number"] == 1)
    v2 = next(v for v in detail["versions"] if v["number"] == 2)
    check("v1 completed even though v2 arrived early", v1["status"] == "extracted", v1["status"])
    check("v1 was still in flight when v2 was uploaded", early_v1["status"] in ("queued", "extracting"), early_v1["status"])
    check("v2 extracted 9 values without duplicates", len(detail["values"]) == 9, str(len(detail["values"])))
    check("v2 is the current version", detail["document"]["currentVersionId"] == v2["id"])
    check("v2 links to v1 as its predecessor",
          all(v["previous"] is None or v["previous"]["versionNumber"] == 1 for v in detail["values"]))


def scenario_flush():
    print("\n--- 2. Redis FLUSHALL while extraction is in flight ---", flush=True)
    result = upload_pdf(
        "/api/documents",
        os.path.join(FIXTURES, "lease-excerpt-001.pdf"),
        {"type": "lease", "title": "Resilience: lease after flush"},
    )
    doc_id = result["documentId"]
    created_documents.append(doc_id)

    # Flush immediately so the just-enqueued job (or a running one) is destroyed.
    time.sleep(0.8)
    subprocess.run(["redis-cli", "FLUSHALL"], check=False, capture_output=True)
    print("  redis FLUSHALL issued", flush=True)

    detail = wait_version(doc_id, 1, "extracted", timeout=300)
    check("document recovers after Redis FLUSHALL", detail is not None)
    if detail:
        check("recovered document has all 13 lease values", len(detail["values"]) == 13, str(len(detail["values"])))
        gap_keys = {v["fieldKey"] for v in detail["values"] if v["isGap"]}
        check("the intentionally absent parking_spaces field is a gap",
              "parking_spaces" in gap_keys, str(sorted(gap_keys)))
        runs = get(f"/api/documents/{doc_id}/runs")["runs"]
        check("no run is left in flight after recovery",
              all(r["status"] in ("succeeded", "failed", "skipped") for r in runs),
              str([(r["attempt"], r["status"]) for r in runs]))
        check("exactly one attempt is the standing success",
              sum(1 for r in runs if r["status"] == "succeeded") == 1,
              str([(r["attempt"], r["status"]) for r in runs]))
        check("if a run was lost, its failure is recorded with an error",
              all(r["error"] for r in runs if r["status"] == "failed"),
              str([(r["attempt"], r["status"], r["error"]) for r in runs])[:200])


def scenario_crash():
    print("\n--- 3. SIGKILL mid-extraction, then restart ---", flush=True)
    result = upload_pdf(
        "/api/documents",
        os.path.join(FIXTURES, "market-report-excerpt-001.pdf"),
        {"type": "market_report", "title": "Resilience: crash mid-extraction"},
    )
    doc_id = result["documentId"]
    created_documents.append(doc_id)

    # Wait until a worker has actually started the version.
    started = wait_until(
        lambda: next(
            (v for v in get(f"/api/documents/{doc_id}")["versions"]
             if v["number"] == 1 and v["status"] == "extracting"),
            None,
        ),
        90,
        0.5,
        "version to start extracting",
    )
    check("extraction started before the crash", started is not None,
          started["status"] if started else "never started")

    global api_process
    stop_api(signal.SIGKILL)
    print("  API killed with SIGKILL", flush=True)
    time.sleep(1)

    start_api()
    print("  API restarted", flush=True)

    detail = wait_version(doc_id, 1, "extracted", timeout=300)
    check("document recovers after a hard crash", detail is not None)
    if detail:
        check("recovered document has all 11 report values", len(detail["values"]) == 11, str(len(detail["values"])))
        runs = get(f"/api/documents/{doc_id}/runs")["runs"]
        check("interrupted run is recorded as failed",
              any(r["status"] == "failed" and r["error"] for r in runs),
              str([(r["status"], r["error"]) for r in runs])[:180])
        check("a retry run succeeded afterward", any(r["status"] == "succeeded" for r in runs))
    check("no document is left queued/extracting",
          get(f"/api/documents/{doc_id}")["document"]["status"] == "extracted")


def scenario_failure_retry():
    print("\n--- 4. Unparseable PDF fails visibly, then retry succeeds ---", flush=True)
    # Register a document whose stored file is not a PDF at all. Upload validation
    # rejects that at the edge, so we insert the version row directly; this models a
    # file that passed the magic-byte check but is corrupt deeper in.
    corrupt = "/private/var/folders/vz/hrg4wy8s26xcbx3vy7b0tgjc0000gn/T/opencode/corrupt.pdf"
    with open(corrupt, "wb") as fh:
        fh.write(b"%PDF-1.4\nthis is not really a pdf\n")

    import uuid

    doc_id = str(uuid.uuid4())
    version_id = str(uuid.uuid4())
    run_id = str(uuid.uuid4())
    created_documents.append(doc_id)

    sql = f"""
    set search_path to provenance,public;
    insert into documents (id, type, title, status, current_version_id)
      values ('{doc_id}', 'invoice', 'Resilience: corrupt PDF', 'queued', null);
    insert into document_versions (id, document_id, version_number, filename, storage_path, status, file_size, sha256)
      values ('{version_id}', '{doc_id}', 1, 'corrupt.pdf', '{corrupt}', 'queued', 20,
              encode(sha256('corrupt'::bytea), 'hex'));
    update documents set current_version_id = '{version_id}' where id = '{doc_id}';
    insert into extraction_runs (id, version_id, attempt, status) values ('{run_id}', '{version_id}', 1, 'queued');
    """
    subprocess.run(["psql", DATABASE_URL, "-c", sql], check=True, capture_output=True)

    # Enqueue through the public retry endpoint so this uses the real path.
    post_json(f"/api/documents/{doc_id}/retry", {})

    failed = wait_version(doc_id, 1, "failed", timeout=180)
    check("corrupt PDF fails visibly", failed is not None)
    if failed:
        version = next(v for v in failed["versions"] if v["number"] == 1)
        check("failure carries a readable error",
              bool(version["error"]), (version["error"] or "")[:120])
        check("document status reflects the failure", failed["document"]["status"] == "failed")

    # Point the version at a real PDF, then retry: the same version must succeed.
    subprocess.run(
        [
            "psql",
            DATABASE_URL,
            "-c",
            f"set search_path to provenance,public; update document_versions set storage_path = "
            f"'{os.path.join(FIXTURES, 'invoice-001.pdf')}', parsed_text = null where id = '{version_id}';",
        ],
        check=True,
        capture_output=True,
    )
    post_json(f"/api/documents/{doc_id}/retry", {})
    recovered = wait_version(doc_id, 1, "extracted", timeout=240)
    check("retrying the same version succeeds once the file is valid", recovered is not None)
    if recovered:
        check("retried version has 9 values", len(recovered["values"]) == 9, str(len(recovered["values"])))
        runs = get(f"/api/documents/{doc_id}/runs")["runs"]
        check("attempt history keeps the failure and the success",
              any(r["status"] == "failed" for r in runs) and any(r["status"] == "succeeded" for r in runs),
              str([r["status"] for r in runs]))


def main():
    load_database_url()
    print("Stopping any existing API process…", flush=True)
    kill_existing()
    start_api()
    print("API healthy.", flush=True)

    failed_before = False
    try:
        scenario_queue_behind()
        scenario_flush()
        scenario_crash()
        scenario_failure_retry()
    except Exception as exc:  # keep the API running for cleanup, then report
        failed_before = True
        print(f"[ERROR] {exc}", flush=True)
        failures.append(f"exception: {exc}")

    # Leave the API running for the UI/manual checks.
    try:
        cleanup()
    except Exception as exc:
        print(f"[cleanup error] {exc}", flush=True)

    print("\nResilience summary:", flush=True)
    if failures:
        for f in failures:
            print("  -", f)
        return 1
    if failed_before:
        return 1
    print("All resilience checks passed.")
    return 0


if __name__ == "__main__":
    try:
        code = main()
    finally:
        if log_handle:
            log_handle.close()
    sys.exit(code)
