import hashlib
import json
import sqlite3
from pathlib import Path

import pytest

from app import create_app
from scripts.export_static import export_static


@pytest.mark.parametrize("source, output", [
    ("media", "."),
    ("media/paper_1", "."),
    ("media", "media/site"),
])
def test_export_rejects_overlapping_media(tmp_path, source, output):
    db_path = tmp_path / "quiz.db"
    db_path.touch()
    media_dir = tmp_path / source
    media_dir.mkdir(parents=True)
    original = media_dir / "answer.png"
    original.write_bytes(b"original")

    with pytest.raises(ValueError, match="Output media directory overlaps source media directory"):
        export_static(db_path, media_dir, tmp_path / output)
    assert original.read_bytes() == b"original"


def test_export_static_strips_personal_data_and_rewrites_urls(tmp_path):
    db_path = tmp_path / "quiz.db"
    media_dir = tmp_path / "media"
    paper_dir = media_dir / "paper_1"
    paper_dir.mkdir(parents=True)
    (paper_dir / "answer_1.png").write_bytes(b"fake-png-answer")
    (paper_dir / "fig_p1_1.png").write_bytes(b"fake-png-fig")

    app = create_app({"DB_PATH": db_path, "MEDIA_DIR": media_dir, "TESTING": True})
    client = app.test_client()

    # Seed one paper with answer image, figure image, AI explanation, and personal records.
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute(
        "INSERT INTO papers(title, source_pdf_name, source_pdf_path, answer_images_json, question_count, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        ("测试卷", "test.pdf", "/media/paper_1/source.pdf", json.dumps(["/media/paper_1/answer_1.png"]), 1, "2026-01-01T00:00:00+00:00"),
    )
    conn.execute(
        "INSERT INTO questions(paper_id, q_no, question_type, stem, stem_images_json, options_json, answer_json, "
        "official_explanation, ai_explanation, ai_reasoning, ai_model, answer_image, page_no, user_note, is_starred, is_flagged) "
        "VALUES (1, 1, 'single', '题干测试', ?, ?, ?, '官方解析', 'AI解析', '思考链', 'deepseek-flash', ?, 1, '绝密个人笔记', 1, 1)",
        (
            json.dumps(["/media/paper_1/fig_p1_1.png"]),
            json.dumps({"A": "甲", "B": "乙"}, ensure_ascii=False),
            json.dumps(["A"]),
            "/media/paper_1/answer_1.png",
        ),
    )
    conn.commit()
    conn.close()

    resp = client.post("/api/practice/submit", json={"question_id": 1, "selected": ["B"], "mode": "practice"})
    assert resp.status_code == 200

    out_dir = tmp_path / "docs"
    summary = export_static(db_path, media_dir, out_dir)
    assert summary["papers"] == 1
    assert summary["questions"] == 1
    assert summary["media_files"] == 2

    bank_text = (out_dir / "data" / "bank.json").read_text(encoding="utf-8")
    assert "绝密个人笔记" not in bank_text
    assert "user_note" not in bank_text
    assert "is_starred" not in bank_text
    assert "is_flagged" not in bank_text
    assert "question_stats" not in bank_text

    bank = json.loads(bank_text)
    assert bank["papers"][0]["answer_images"] == ["./media/paper_1/answer_1.png"]
    q = bank["questions"][0]
    assert q["stem_images"] == ["./media/paper_1/fig_p1_1.png"]
    assert q["answer_image"] == "./media/paper_1/answer_1.png"
    assert q["ai_explanation"] == "AI解析"
    assert q["official_explanation"] == "官方解析"

    assert (out_dir / "media" / "paper_1" / "answer_1.png").is_file()
    assert (out_dir / "media" / "paper_1" / "fig_p1_1.png").is_file()
    assert (out_dir / ".nojekyll").is_file()
    index_html = (out_dir / "index.html").read_text(encoding="utf-8")
    assert "window.PMP_STATIC_MODE = true;" in index_html
    for name, attr in (("styles.css", "href"), ("app.js", "src")):
        digest = hashlib.sha256((out_dir / name).read_bytes()).hexdigest()[:8]
        assert f'{attr}="./{name}?v={digest}"' in index_html
    assert 'id="sync-build"' in index_html
    js = (out_dir / "app.js").read_text(encoding="utf-8")
    for path in ("data/bank.json", "cloud_sync.json"):
        assert f"fetch('./{path}', {{ cache: 'no-store' }})" in js
    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["start_url"] == "./"
