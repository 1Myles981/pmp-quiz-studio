import json
import sys
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path, PureWindowsPath
from uuid import uuid4

import pymupdf
import pytest
import requests
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app as app_module
from app import create_app
from backend import db


SAMPLES = Path(r"D:\Project\PMP学习\课后习题\第一次课题目")


@pytest.fixture
def app(tmp_path, monkeypatch):
    for name in ("DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "DEEPSEEK_MODEL"):
        monkeypatch.delenv(name, raising=False)

    def no_external_request(*args, **kwargs):
        pytest.fail("Unexpected external request")

    monkeypatch.setattr(requests, "post", no_external_request)
    return create_app({
        "TESTING": True, "DB_PATH": tmp_path / "quiz.db", "MEDIA_DIR": tmp_path / "media",
        "DEFAULT_SCAN_DIR": tmp_path, "PORT": 5050,
    })


@pytest.fixture
def client(app):
    return app.test_client()


@pytest.fixture
def files(tmp_path):
    pdf = tmp_path / "模拟卷.PDF"
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_text((50, 60), "Sample PMP")
        page.insert_text((50, 130), "1. First?\nA. one   B. two   C. three   D. four\n2. Second?\nA. yes\nB. no")
        doc.save(pdf)
    png = tmp_path / "样例.png"
    Image.new("RGB", (80, 60), "white").save(png)
    return pdf, png


@pytest.fixture
def paper(client, files):
    pdf, _ = files
    response = client.post("/api/import/preview", json={
        "pdf_path": str(pdf), "answer_mode": "text", "answer_text": "1. AC 2. B",
    })
    assert response.status_code == 200
    preview = response.json
    assert preview["questions"][0]["question_type"] == "multi"
    assert preview["validation"]["ok_count"] == 2
    response = client.post("/api/import/commit", json=preview)
    assert response.status_code == 200 and response.json["question_count"] == 2
    return client.get(f"/api/papers/{response.json['paper']['id']}").json


def test_health_and_scan(app, client, files, tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "ROOT", tmp_path)
    assert client.get("/").json["ok"]
    response = client.get("/api/health").json
    assert response["ok"] and not response["deepseek_configured"]
    assert response["default_model"] == "deepseek-flash"
    assert [m["thinking"] for m in response["models"]] == [False, True, True]
    assert response["ocr_engine"] == "RapidOCR"
    assert response["default_scan_dir"] == str(tmp_path)
    assert isinstance(response["lan_urls"], list)
    with app.app_context(), db.connection() as conn:
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"

    pdf, png = files
    data = client.post("/api/import/scan-folder").json
    assert data["folder"] == str(tmp_path)
    for key, path in (("pdfs", pdf), ("images", png)):
        assert data[key] == [{"name": path.name, "path": str(path), "size": path.stat().st_size,
                              "ext": path.suffix.lower()}]
    assert client.post("/api/import/scan-folder", json={"folder": str(pdf)}).status_code == 400
    assert client.post("/api/import/scan-folder", json={"folder": str(tmp_path / "none")}).status_code == 400


def test_real_preview_commit_and_cleanup(app, client):
    pdf = SAMPLES / "第01次课后模拟题（30题）（题目）.pdf"
    png = SAMPLES / "答案.png"
    response = client.post("/api/import/preview", json={
        "pdf_path": str(pdf), "answer_paths": [str(png)], "answer_mode": "grid",
    })
    assert response.status_code == 200
    preview = response.json
    assert preview["source_pdf_name"] == pdf.name
    assert preview["validation"]["ok_count"] == len(preview["questions"]) == 30
    assert preview["answers"]["1"] == ["C"] and preview["answers"]["30"] == ["D"]
    assert preview["questions"][0]["answer_image"] == preview["answer_images"][0]
    assert preview["source_pdf_path"].startswith("/media/staging_")
    with client.get(preview["source_pdf_path"]) as source:
        assert source.data == pdf.read_bytes()
    preview["title"] = "练习一"
    response = client.post("/api/import/commit", json=preview)
    assert response.status_code == 200
    paper = response.json["paper"]
    assert paper["source_pdf_path"] == "/media/paper_1/source.pdf"
    assert paper["title"] == "练习一"
    assert client.get(preview["source_pdf_path"]).status_code == 404
    assert client.post("/api/import/commit", json=preview).status_code == 400
    detail = client.get("/api/papers/1").json
    assert detail["paper"] == paper
    assert len(detail["questions"]) == 30
    q = detail["questions"][0]
    assert q["answer_image"] == paper["answer_images"][0]
    with client.get(q["answer_image"]) as image:
        assert image.data == png.read_bytes()
    assert client.get("/api/papers").json["summary"]["total_questions"] == 30
    assert client.delete("/api/papers/1").json == {"ok": True}
    assert not list(app.config["MEDIA_DIR"].iterdir())
    assert client.get("/api/papers/1").status_code == 404
    assert client.delete("/api/papers/1").status_code == 404


def test_multipart_preview_and_commit_rollback(client, files):
    pdf, png = files
    with pdf.open("rb") as source, png.open("rb") as image:
        r = client.post("/api/import/preview", data={
            "pdf_file": (source, pdf.name), "answer_files": (image, png.name), "answer_mode": "text",
            "title": "Test", "answer_text": "CA",
        })
    assert r.status_code == 200
    preview = r.json
    assert preview["answers"] == {"1": ["C"], "2": ["A"]} and len(preview["answer_images"]) == 1
    q = preview["questions"][0]
    assert client.post("/api/import/commit", json={**preview, "questions": [q, q]}).status_code == 400
    assert client.get("/api/papers").json["papers"] == []
    q["stem_images"] = ["/media/../app.py"]
    assert client.post("/api/import/commit", json=preview).status_code == 400
    q["stem_images"] = preview["answer_images"]
    del preview["source_pdf_path"], preview["answer_images"]
    assert client.post("/api/import/commit", json=preview).status_code == 200
    paper = client.get("/api/papers/1").json
    assert paper["questions"][0]["stem_images"] == paper["paper"]["answer_images"] == ["/media/paper_1/answer_1.png"]


@pytest.mark.parametrize("prefix", ["//", "\\\\", "/\\", "\\/"])
def test_scan_rejects_network_paths_before_resolution(client, monkeypatch, prefix):
    def unexpected_resolve(path):
        pytest.fail("Network path reached filesystem resolution")

    monkeypatch.setattr(Path, "resolve", unexpected_resolve)
    response = client.post("/api/import/scan-folder", json={"folder": prefix + "host/share"})
    assert response.status_code == 400


def test_scan_rejects_resolved_network_drive(client, monkeypatch):
    monkeypatch.setattr(Path, "resolve", lambda path: PureWindowsPath("//host/share/folder"))
    assert client.post("/api/import/scan-folder", json={"folder": "local"}).status_code == 400


def test_invalid_sources_and_media_paths(app, client, files, tmp_path):
    pdf, png = files
    for path in ("../app.py", "%2e%2e/app.py", "..%5capp.py", "C:/app.py", "../quiz.db"):
        assert client.get("/media/" + path).status_code == 404
    for body in ({"pdf_path": str(png)}, {"pdf_path": str(tmp_path / "absent.pdf")},
                 {"pdf_path": str(pdf), "answer_paths": [str(pdf)]},
                 {"pdf_path": str(pdf), "answer_paths": ["missing.png"]},
                 {"pdf_path": str(pdf), "answer_mode": "other"}):
        assert client.post("/api/import/preview", json=body).status_code == 400
    r = client.post("/api/import/preview", data={"pdf_file": (BytesIO(b"bad"), "quiz.pdf")})
    assert r.status_code == 400
    r = client.post("/api/import/commit", json={"title": "bad", "questions": [{}], "staging_id": ".."})
    assert r.status_code == 400
    assert not list(app.config["MEDIA_DIR"].iterdir())


def test_question_patch_and_images(client, paper, files):
    _, png = files
    q = paper["questions"][0]
    assert q["stats"]["last_is_correct"] is None and q["stats"]["last_selected"] == []
    url = f"/api/questions/{q['id']}"
    changes = {"stem": "新题干", "options": {"A": "是", "B": "否"}, "answer": ["b"],
               "official_explanation": "解析", "user_note": "笔记", "question_type": "single",
               "is_starred": True, "is_flagged": True, "in_wrongbook": True}
    updated = client.patch(url, json=changes).json["question"]
    assert updated["stats"]["in_wrongbook"] is True
    assert updated["answer"] == ["B"]
    for key in changes.keys() - {"answer", "in_wrongbook"}:
        assert updated[key] == changes[key]
    assert not client.patch(url, json={"in_wrongbook": False}).json["question"]["stats"]["in_wrongbook"]
    assert client.patch(url, json={"answer": ["Z"]}).status_code == 400
    assert client.patch("/api/questions/999", json={"is_starred": True}).status_code == 404
    assert client.get("/api/papers").json["summary"]["starred_count"] == 1

    with png.open("rb") as image:
        result = client.post(url + "/image", data={"image": (image, "../../x.png")}).json
    image_url = result["image_url"]
    assert image_url.startswith("/media/paper_1/upload_") and result["question"]["stem_images"] == [image_url]
    with client.get(image_url) as image:
        assert image.data == png.read_bytes()
    assert client.delete(url + "/image", json={"image_url": "/media/../app.py"}).status_code == 404
    response = client.delete(url + "/image", json={"image_url": image_url})
    assert response.json["question"]["stem_images"] == [] and client.get(image_url).status_code == 404
    assert client.post(url + "/image", data={"image": (BytesIO(b"bad"), "x.png")}).status_code == 400


def test_growth_defaults_and_round_trip(client):
    empty = {
        "daily_log": {}, "best_combo": 0, "boss_clears": 0, "sprints": [], "reviews": {},
        "goals": {"daily_questions": 20, "daily_cleared": 5}, "celebrated_day": "",
    }
    assert client.get("/api/growth").json == {"growth": empty}
    growth = {
        "daily_log": {"2028-02-29": {"answered": 30, "correct": 23, "wrong_cleared": 3}},
        "best_combo": 5, "boss_clears": 1,
        "sprints": [{"id": 1, "mode": "review", "total": 3, "correct": 2, "accuracy": 66.67,
                     "elapsed_sec": 61, "max_combo": 2, "finished_at": "2028-02-29T10:00:00.000Z"}],
        "reviews": {"12": {"stage": 2, "next_review_at": "2028-03-03", "blindspot_count": 1}},
        "goals": {"daily_questions": 30, "daily_cleared": 7}, "celebrated_day": "2028-02-29",
    }
    assert client.put("/api/growth", json=growth).json == {"growth": growth}
    assert client.get("/api/growth").json == {"growth": growth}
    growth["best_combo"] = 8
    assert client.put("/api/growth", json={"growth": growth}).json == {"growth": growth}
    for invalid in ([], 5, "bad", {"growth": None}, {"growth": []}):
        assert client.put("/api/growth", json=invalid).status_code == 400
    assert client.get("/api/growth").json == {"growth": growth}


def test_growth_normalization(client):
    raw = {
        "daily_log": {"2026-02-29": {}, "2026-12-1": {}, "2026-01-01": [],
                      "2026-12-28": {"answered": -2, "correct": True, "wrong_cleared": 3}},
        "best_combo": -1, "boss_clears": "bad", "celebrated_day": "2026-04-31",
        "sprints": [{"id": i, "mode": "sprint", "accuracy": 150} for i in range(32)]
                   + [None, {"mode": "invalid"}],
        "reviews": {"abc": {}, "-1": {}, "8": [], "12": {"stage": 8, "next_review_at": "bad",
                                                         "blindspot_count": -1}},
        "goals": {"daily_questions": 15, "daily_cleared": 101}, "pmp_pace_sec": 60,
    }
    result = client.put("/api/growth", json={"growth": raw}).json["growth"]
    assert result == client.get("/api/growth").json["growth"]
    assert result["daily_log"] == {"2026-12-28": {"answered": 0, "correct": 0, "wrong_cleared": 3}}
    assert result["best_combo"] == result["boss_clears"] == 0
    assert result["celebrated_day"] == "" and "pmp_pace_sec" not in result
    assert result["goals"] == {"daily_questions": 20, "daily_cleared": 5}
    assert result["reviews"] == {"12": {"stage": 4, "next_review_at": "", "blindspot_count": 0}}
    assert [item["id"] for item in result["sprints"]] == list(range(2, 32))
    assert result["sprints"][0]["accuracy"] == 0


def test_challenge_practice_modes(app, client, paper):
    modes = ["sprint", "boss", "review"]
    for mode in modes:
        result = client.post("/api/practice/submit", json={"question_id": 2, "mode": mode, "selected": ["B"]})
        assert result.status_code == 200 and result.json["is_correct"]
    with app.app_context(), db.connection() as conn:
        assert [row["mode"] for row in conn.execute("SELECT mode FROM attempts ORDER BY id")] == modes


def test_practice_and_mastery(client, paper):
    def submit(letters, mode="practice"):
        return client.post("/api/practice/submit", json={"question_id": 1, "mode": mode, "selected": letters}).json

    result = submit(["b"])
    assert not result["is_correct"] and result["correct_answer"] == ["A", "C"]
    assert result["stats"]["wrong_count"] == 1 and result["stats"]["in_wrongbook"]
    assert client.get("/api/wrongbook?paper_id=1&q=First").json["total"] == 1
    assert client.get("/api/wrongbook?starred_only=true").json["total"] == 0
    assert client.get("/api/wrongbook?paper_id=2").json["total"] == 0
    assert client.get("/api/wrongbook?q=Second").json["total"] == 0
    client.patch("/api/questions/1", json={"is_starred": True})
    assert client.get("/api/wrongbook?starred_only=1").json["total"] == 1

    result = submit(["c", "A", "a"], "wrongbook")
    assert result["is_correct"] and result["selected"] == ["A", "C"]
    assert result["stats"]["consecutive_correct"] == 1 and result["stats"]["in_wrongbook"]
    result = submit(["C", "A"], "wrongbook")
    assert result["stats"]["consecutive_correct"] == 2 and not result["stats"]["in_wrongbook"]
    assert client.get("/api/wrongbook").json["total"] == 0
    assert client.get("/api/wrongbook?include_mastered=true").json["total"] == 1
    assert client.get("/api/papers").json["summary"] == {
        "total_papers": 1, "total_questions": 2, "practiced_questions": 1, "total_attempts": 3,
        "accuracy": 66.67, "wrongbook_count": 0, "starred_count": 1,
    }
    assert submit(["D"])["stats"]["consecutive_correct"] == 0
    assert submit(["A", "C"])["stats"]["in_wrongbook"]


def test_exam_lifecycle_and_cascade(app, client, paper):
    start = client.post("/api/exams/start", json={"paper_id": 1}).json
    assert start["session"]["duration_sec"] == 154 and start["questions"] == paper["questions"]
    url = f"/api/exams/{start['session']['id']}"
    assert client.get("/api/exams?paper_id=1").json["sessions"] == [start["session"]]
    assert client.get("/api/exams?paper_id=2").json["sessions"] == []
    assert client.patch(url, json={"answers_draft": {"99": ["A"]}}).status_code == 400
    assert client.patch(url, json={"elapsed_sec": -1}).status_code == 400
    saved = client.patch(url, json={"answers_draft": {"1": ["c", "a", "A"]}, "flagged": [2], "elapsed_sec": 90})
    assert saved.json["session"]["answers_draft"] == {"1": ["A", "C"]}
    assert client.get(url).json["session"]["flagged"] == [2]
    result = client.post(url + "/submit", json={"elapsed_sec": 110}).json
    assert result["session"]["status"] == "submitted" and result["session"]["submitted_at"]
    assert result["session"]["flagged"] == [2]
    assert result["summary"] == {
        "total_questions": 2, "answered_count": 1, "correct_count": 1, "wrong_count": 1, "unanswered_count": 1,
        "accuracy": 50, "elapsed_sec": 110,
    }
    assert [item["is_correct"] for item in result["items"]] == [True, False]
    assert client.patch(url, json={"elapsed_sec": 0}).status_code == 409
    assert client.post(url + "/submit").status_code == 409
    attempts = client.get(url).json["attempts"]
    assert len(attempts) == 2 and all(a["mode"] == "exam" and a["session_id"] == 1 for a in attempts)
    assert [a["selected"] for a in attempts] == [["A", "C"], []]
    assert client.get("/api/wrongbook").json["items"][0]["id"] == 2

    for streak in (1, 2):
        session = client.post("/api/exams/start", json={"paper_id": 1, "duration_sec": 60}).json["session"]
        assert session["duration_sec"] == 60
        result = client.post(f"/api/exams/{session['id']}/submit", json={
            "answers_draft": {"1": ["A", "C"], "2": ["B"]}, "flagged": [1],
        }).json
        assert result["summary"]["accuracy"] == 100
        stats = result["items"][1]["question"]["stats"]
        assert stats["consecutive_correct"] == streak and stats["in_wrongbook"] == (streak < 2)
    assert client.delete("/api/papers/1").json["ok"]
    assert client.get(url).status_code == 404
    with app.app_context(), db.connection() as conn:
        for table in ("papers", "questions", "attempts", "exam_sessions", "question_stats"):
            assert conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0


def test_concurrent_submission_grades_once(app, client, paper):
    session = client.post("/api/exams/start", json={"paper_id": 1}).json["session"]
    url = f"/api/exams/{session['id']}/submit"

    def submit(_):
        with app.test_client() as worker:
            return worker.post(url, json={"answers_draft": {"1": ["A"]}}).status_code

    with ThreadPoolExecutor(2) as workers:
        assert sorted(workers.map(submit, range(2))) == [200, 409]
    assert client.get("/api/papers").json["summary"]["total_attempts"] == 2


def _response(content, reasoning="", status=200):
    response = requests.Response()
    response.status_code = status
    if status >= 400:
        data = {"error": {"message": content}}
    else:
        data = {"choices": [{"message": {"content": content, "reasoning_content": reasoning}}]}
    response._content = json.dumps(data).encode()
    return response


def test_ai_missing_key_cache_refresh_and_thinking(client, paper, monkeypatch):
    url = "/api/questions/1/ai-explain"
    missing = client.post(url, json={})
    assert missing.status_code == 400 and missing.json["code"] == "missing_api_key"
    calls = []

    def respond(url, **kwargs):
        calls.append((url, kwargs["json"]))
        return _response("解析结果", "思考内容")

    monkeypatch.setattr(requests, "post", respond)
    monkeypatch.setenv("DEEPSEEK_API_KEY", uuid4().hex)
    monkeypatch.setenv("DEEPSEEK_BASE_URL", "https://example.invalid/v1/")
    monkeypatch.setenv("DEEPSEEK_MODEL", "custom-model")
    assert client.get("/api/health").json["deepseek_configured"]
    result = client.post(url, json={}).json
    assert not result["cached"] and result["ai_explanation"] == "解析结果"
    assert result["question"]["ai_reasoning"] == "思考内容" and result["ai_model"] == "custom-model"
    assert calls[0][0] == "https://example.invalid/v1/chat/completions"
    payload = calls[0][1]
    assert payload["thinking"]["type"] == "disabled" and payload["temperature"] == 0.3
    assert "reasoning_effort" not in payload
    for heading in ("考点定位", "正确选项解析", "干扰项排除", "PMP 备考口诀"):
        assert "### " + heading in payload["messages"][0]["content"]
    assert client.post(url, json={}).json["cached"] and len(calls) == 1
    assert client.get("/api/papers").json["papers"][0]["ai_explained_count"] == 1
    monkeypatch.delenv("DEEPSEEK_BASE_URL")
    result = client.post(url, json={
        "model": "deepseek-v4-pro", "thinking": True, "reasoning_effort": "high", "force_refresh": True,
    }).json
    assert not result["cached"] and result["ai_model"] == "deepseek-v4-pro"
    assert len(calls) == 2 and calls[1][0] == "https://api.deepseek.com/chat/completions"
    payload = calls[1][1]
    assert payload["thinking"]["type"] == "enabled" and payload["reasoning_effort"] == "high"
    assert "temperature" not in payload
    assert client.patch("/api/questions/1", json={"user_note": "备注"}).json["question"]["ai_explanation"]
    assert not client.patch("/api/questions/1", json={"stem": "changed"}).json["question"]["ai_explanation"]


def test_ai_error_and_batch(client, paper, monkeypatch):
    url = "/api/papers/1/ai-explain-batch"
    monkeypatch.setenv("DEEPSEEK_API_KEY", uuid4().hex)
    monkeypatch.setattr(requests, "post", lambda *a, **kw: _response("thinking is unsupported", status=400))
    error = client.post("/api/questions/1/ai-explain", json={"thinking": True})
    assert error.status_code == 502 and "thinking" in error.json["error"] and "400" in error.json["error"]
    batch = client.post(url, json={"question_ids": [1, 3]}).json
    assert batch["failed"] == 1 and batch["errors"][0]["question_id"] == 1
    client.post("/api/practice/submit", json={"question_id": 1, "selected": ["D"]})
    monkeypatch.setattr(requests, "post", lambda *a, **kw: _response("解析"))
    batch = client.post(url, json={"only_wrong": True}).json
    assert [r["question_id"] for r in batch["results"]] == [1]
    batch = client.post(url, json={}).json
    assert batch["succeeded"] == batch["skipped"] == 1 and batch["failed"] == 0
    assert client.post(url, json={"force_refresh": True}).json["succeeded"] == 2


def test_vision_preview(client, files, monkeypatch):
    pdf, png = files
    body = {"pdf_path": str(pdf), "answer_paths": [str(png)], "answer_mode": "vision"}
    result = client.post("/api/import/preview", json=body)
    assert result.status_code == 400 and result.json["code"] == "missing_api_key"

    def vision(url, **kwargs):
        payload = kwargs["json"]
        assert payload["model"] == "deepseek-flash" and payload["response_format"] == {"type": "json_object"}
        assert payload["messages"][0]["content"][1]["image_url"]["url"].startswith("data:image/png;base64,")
        return _response(json.dumps({"items": [{"q_no": 1, "answer": ["c", "a"], "explanation": "示例"}]}))

    monkeypatch.setenv("DEEPSEEK_API_KEY", uuid4().hex)
    monkeypatch.setattr(requests, "post", vision)
    result = client.post("/api/import/preview", json=body).json
    question = result["questions"][0]
    assert question["answer"] == ["A", "C"] and question["question_type"] == "multi"
    assert question["official_explanation"] == "示例" and question["answer_image"] == result["answer_images"][0]
    assert result["validation"]["missing_answers"] == [2]


def test_media_lock_keeps_paper_and_allows_retry(client, paper, monkeypatch):
    def locked(*args):
        raise PermissionError

    with monkeypatch.context() as patch:
        patch.setattr(Path, "rename", locked)
        assert client.delete("/api/papers/1").status_code == 409
    assert client.get("/api/papers/1").json == paper
    with client.get(paper["paper"]["source_pdf_path"]) as pdf:
        assert pdf.status_code == 200
    assert client.delete("/api/papers/1").status_code == 200


def test_batch_limit_and_service_failure(client, monkeypatch):
    questions = [{"q_no": n, "stem": f"Question {n}", "options": {"A": "Y", "B": "N"}, "answer": ["A"]}
                 for n in range(1, 32)]
    assert client.post("/api/import/commit", json={"title": "Batch", "questions": questions}).status_code == 200
    monkeypatch.setenv("DEEPSEEK_API_KEY", uuid4().hex)
    calls = []

    def respond(url, **kwargs):
        calls.append(kwargs["json"]["messages"][1]["content"])
        if len(calls) == 1:
            raise requests.Timeout
        return _response("解析")

    monkeypatch.setattr(requests, "post", respond)
    result = client.post("/api/papers/1/ai-explain-batch", json={}).json
    assert len(calls) == 30 and result["succeeded"] == 29 and result["failed"] == 1 and result["skipped"] == 1
    assert result["errors"][0]["question_id"] == 1
    assert all(f"Question {n}\n" in call for n, call in enumerate(calls, 1))


def test_notes_and_free_notes_lifecycle(client, paper):
    # Initially empty
    empty = client.get("/api/notes").json
    assert empty == {"question_notes": [], "free_notes": []}

    # Question notes appear in /api/notes and support search + paper filter
    client.patch("/api/questions/1", json={"user_note": "注意干系人参与度评估矩阵"})
    res = client.get("/api/notes").json
    assert [q["id"] for q in res["question_notes"]] == [1]
    assert res["question_notes"][0]["user_note"] == "注意干系人参与度评估矩阵"
    assert [q["id"] for q in client.get("/api/notes?q=参与度").json["question_notes"]] == [1]
    assert client.get("/api/notes?q=不存在的关键词").json["question_notes"] == []
    assert [q["id"] for q in client.get("/api/notes?paper_id=1").json["question_notes"]] == [1]
    assert client.get("/api/notes?paper_id=999").json["question_notes"] == []

    # Free notes validation
    assert client.post("/api/free-notes", json={"title": "  ", "content": ""}).status_code == 400

    # Create, list, filter, update, delete free notes
    created = client.post("/api/free-notes", json={"title": "变更控制", "content": "先分析影响再提 CR"}).json["note"]
    assert created["id"] == 1 and created["title"] == "变更控制"
    assert [n["id"] for n in client.get("/api/notes").json["free_notes"]] == [1]
    assert [n["id"] for n in client.get("/api/notes?q=CR").json["free_notes"]] == [1]
    assert client.get("/api/notes?q=其他").json["free_notes"] == []

    assert client.patch("/api/free-notes/1", json={"title": "", "content": ""}).status_code == 400
    updated = client.patch("/api/free-notes/1", json={"content": "更新：先评估影响，再提交变更请求"}).json["note"]
    assert updated["title"] == "变更控制" and "更新：" in updated["content"]

    assert client.delete("/api/free-notes/1").json["ok"] is True
    assert client.delete("/api/free-notes/1").status_code == 404
    assert client.get("/api/notes").json["free_notes"] == []


def test_wrongbook_wrong_count_accumulation_and_sorting(client, paper):
    # Answer Q1 wrongly 3 times across repeated practice/wrongbook sessions, Q2 wrongly 1 time.
    for mode in ("practice", "wrongbook", "practice"):
        res = client.post("/api/practice/submit", json={"question_id": 1, "selected": ["D"], "mode": mode}).json
    assert res["stats"]["wrong_count"] == 3
    res2 = client.post("/api/practice/submit", json={"question_id": 2, "selected": ["A"], "mode": "practice"}).json
    assert res2["stats"]["wrong_count"] == 1

    # Default sort is descending by wrong_count (Q1: 3 -> Q2: 1)
    desc_items = client.get("/api/wrongbook").json["items"]
    assert [(q["id"], q["stats"]["wrong_count"]) for q in desc_items] == [(1, 3), (2, 1)]

    # Explicit descending and ascending sorts
    desc2 = client.get("/api/wrongbook?sort=wrong_desc").json["items"]
    assert [q["id"] for q in desc2] == [1, 2]
    asc_items = client.get("/api/wrongbook?sort=wrong_asc").json["items"]
    assert [(q["id"], q["stats"]["wrong_count"]) for q in asc_items] == [(2, 1), (1, 3)]

    # Invalid sort rejected
    assert client.get("/api/wrongbook?sort=invalid").status_code == 400
