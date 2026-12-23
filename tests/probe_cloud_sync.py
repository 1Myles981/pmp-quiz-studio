"""Opt-in live check. Only writes a fresh diagnostic profile, then empties it."""

import hashlib
import json
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "https://1myles981.github.io"


def main():
    cfg = json.loads((ROOT / "static/cloud_sync.json").read_text(encoding="utf-8"))
    uid = "__codex_diag_probe__" + uuid.uuid4().hex[:10]
    print("Probe", uid, flush=True)

    def request(method, path, pin="1234", payload=None):
        headers = {"Origin": ORIGIN}
        body = None
        if method == "OPTIONS":
            headers.update({"Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "apikey,content-type"})
        else:
            headers["apikey"] = cfg["anon_key"]
        if method == "POST":
            params = {"p_user_id": uid, "p_pin": pin}
            if payload is not None:
                params["p_payload"] = payload
            headers["Content-Type"] = "application/json"
            body = json.dumps(params).encode()
        req = Request(cfg["url"] + "/rest/v1/" + path, body, headers, method=method)
        try:
            response = urlopen(req, timeout=15)
        except HTTPError as error:
            response = error
        with response:
            cors = {k: v for k, v in response.headers.items() if k.lower().startswith("access-control-")}
            raw = response.read().decode()
            if method == "GET" and response.status == 200 and raw.strip() != "[]":
                raise RuntimeError("Unexpected direct table access")
            print(method, path, response.status, cors, repr(raw), flush=True)
            if method == "POST":
                return json.loads(raw)
            if method == "OPTIONS":
                assert 200 <= response.status < 300
                assert response.headers.get("Access-Control-Allow-Origin") in ("*", ORIGIN)
                allowed = response.headers.get("Access-Control-Allow-Headers", "").lower()
                assert allowed == "*" or all(header in allowed for header in ("apikey", "content-type"))
                assert "POST" in response.headers.get("Access-Control-Allow-Methods", "")
            else:
                assert response.status in (401, 403) or (response.status == 200 and raw.strip() == "[]")

    for fn in ("sync_load", "sync_save"):
        request("OPTIONS", "rpc/" + fn)
    before = request("POST", "rpc/sync_load")
    if not before.get("ok") or before.get("exists") is not False:
        raise RuntimeError("Could not verify fresh probe ID")
    sample = {"stats": {"1": {"total_attempts": 1}}, "client_updated_at": int(time.time() * 1000)}
    try:
        saved = request("POST", "rpc/sync_save", payload=sample)
        loaded = request("POST", "rpc/sync_load")
        rejected = request("POST", "rpc/sync_load", pin="4321")
        empty = {"stats": {}, "meta": {}, "exams": [], "next_exam_id": 1, "client_updated_at": int(time.time() * 1000)}
        reset = request("POST", "rpc/sync_save", payload=empty)
        cleared = request("POST", "rpc/sync_load")
        # Limit even an accidentally permitted table read to this test row.
        request("GET", "pmp_user_progress?select=*&user_id=eq." + uid)
        assert saved.get("ok") and loaded.get("payload") == sample
        assert rejected.get("ok") is False and not rejected.get("payload")
        assert reset.get("ok") and cleared.get("payload") == empty
    finally:
        for _ in range(3):
            try:
                request("POST", "rpc/sync_save", payload={})
                if request("POST", "rpc/sync_load").get("payload") == {}:
                    break
            except (OSError, ValueError) as error:
                print(error)
        else:
            raise RuntimeError(f"Could not verify cleanup for {uid}")


if __name__ == "__main__":
    main()
    for asset in ("", "app.js", "styles.css", "cloud_sync.json", "data/bank.json"):
        with urlopen(f"{ORIGIN}/pmp-quiz-studio/{asset}", timeout=20) as page:
            data = page.read().replace(b"\r\n", b"\n")
            print(asset or "/", page.status, page.headers.get("Cache-Control"), hashlib.sha256(data).hexdigest()[:12])
