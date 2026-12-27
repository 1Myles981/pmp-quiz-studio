"""Export a sanitized static site for GitHub Pages (zero personal data or secrets)."""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _rel_media_url(url: str, media_root: Path, out_media: Path, copied: set[str]) -> str:
    if not url or not url.startswith("/media/"):
        return url
    rel = url[len("/media/") :]
    src = (media_root / rel).resolve()
    if not src.is_relative_to(media_root.resolve()) or not src.is_file():
        return ""
    if rel not in copied:
        dst = out_media / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        copied.add(rel)
    return f"./media/{rel}"


def export_static(
    db_path: Path,
    media_dir: Path,
    out_dir: Path,
    templates_dir: Path | None = None,
    static_dir: Path | None = None,
) -> dict:
    db_path = Path(db_path)
    media_dir = Path(media_dir).resolve()
    out_dir = Path(out_dir)
    templates_dir = Path(templates_dir) if templates_dir else ROOT / "templates"
    static_dir = Path(static_dir) if static_dir else ROOT / "static"

    if not db_path.is_file():
        raise FileNotFoundError(f"Database not found: {db_path}")

    out_data = out_dir / "data"
    out_media = out_dir / "media"
    resolved_media = out_media.resolve()
    if resolved_media.is_relative_to(media_dir) or media_dir.is_relative_to(resolved_media):
        raise ValueError("Output media directory overlaps source media directory")
    if out_media.exists():
        shutil.rmtree(out_media)
    out_data.mkdir(parents=True, exist_ok=True)
    out_media.mkdir(parents=True, exist_ok=True)

    copied: set[str] = set()
    conn = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        paper_rows = conn.execute(
            """
            SELECT id, title, source_pdf_name, answer_images_json, question_count, created_at
            FROM papers ORDER BY id DESC
            """
        ).fetchall()
        q_rows = conn.execute(
            """
            SELECT id, paper_id, q_no, question_type, stem, stem_images_json, options_json,
                   answer_json, official_explanation, ai_explanation, ai_reasoning, ai_model,
                   answer_image, page_no
            FROM questions ORDER BY paper_id, q_no
            """
        ).fetchall()
    finally:
        conn.close()

    papers = []
    for row in paper_rows:
        ans_imgs = [
            u
            for u in (
                _rel_media_url(raw, media_dir, out_media, copied)
                for raw in json.loads(row["answer_images_json"] or "[]")
            )
            if u
        ]
        papers.append(
            {
                "id": row["id"],
                "title": row["title"],
                "source_pdf_name": row["source_pdf_name"] or "",
                "answer_images": ans_imgs,
                "question_count": row["question_count"],
                "created_at": row["created_at"],
            }
        )

    questions = []
    for row in q_rows:
        stem_imgs = [
            u
            for u in (
                _rel_media_url(raw, media_dir, out_media, copied)
                for raw in json.loads(row["stem_images_json"] or "[]")
            )
            if u
        ]
        ans_img = _rel_media_url(row["answer_image"] or "", media_dir, out_media, copied)
        # Strictly exclude personal user_note, is_starred, is_flagged, stats, attempts, and exam_sessions.
        questions.append(
            {
                "id": row["id"],
                "paper_id": row["paper_id"],
                "q_no": row["q_no"],
                "question_type": row["question_type"],
                "stem": row["stem"],
                "stem_images": stem_imgs,
                "options": json.loads(row["options_json"] or "{}"),
                "answer": json.loads(row["answer_json"] or "[]"),
                "official_explanation": row["official_explanation"] or "",
                "ai_explanation": row["ai_explanation"] or "",
                "ai_reasoning": row["ai_reasoning"] or "",
                "ai_model": row["ai_model"] or "",
                "answer_image": ans_img,
                "page_no": row["page_no"],
            }
        )

    bank = {
        "schema_version": 1,
        "exported_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "papers": papers,
        "questions": questions,
    }
    (out_data / "bank.json").write_text(
        json.dumps(bank, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # Generate static index.html with relative paths and static-mode flag.
    js_version = hashlib.sha256((static_dir / "app.js").read_bytes()).hexdigest()[:8]
    css_version = hashlib.sha256((static_dir / "styles.css").read_bytes()).hexdigest()[:8]
    icon_files = ("icon.svg", "icon-192.png", "icon-512.png", "apple-touch-icon.png")
    icon_version = ""
    if (static_dir / "icon-192.png").is_file():
        icon_version = hashlib.sha256((static_dir / "icon-192.png").read_bytes()).hexdigest()[:8]
    html = (templates_dir / "index.html").read_text(encoding="utf-8")
    html = (
        html.replace('href="/static/manifest.json"', 'href="./manifest.json"')
        .replace('href="/static/icon.svg"', f'href="./icon.svg?v={icon_version or css_version}"')
        .replace('href="/static/icon-192.png"', f'href="./icon-192.png?v={icon_version or css_version}"')
        .replace('src="/static/icon-192.png"', f'src="./icon-192.png?v={icon_version or css_version}"')
        .replace('href="/static/apple-touch-icon.png"', f'href="./apple-touch-icon.png?v={icon_version or css_version}"')
        .replace('href="/static/styles.css"', f'href="./styles.css?v={css_version}"')
        .replace(
            '<script src="/static/app.js"></script>',
            f'<script>window.PMP_STATIC_MODE = true;</script>\n  <script src="./app.js?v={js_version}"></script>',
        )
    )
    (out_dir / "index.html").write_text(html, encoding="utf-8")

    shutil.copy2(static_dir / "styles.css", out_dir / "styles.css")
    shutil.copy2(static_dir / "app.js", out_dir / "app.js")
    for icon_name in icon_files:
        src_icon = static_dir / icon_name
        if src_icon.is_file():
            shutil.copy2(src_icon, out_dir / icon_name)
    cloud_cfg = static_dir / "cloud_sync.json"
    if cloud_cfg.is_file():
        shutil.copy2(cloud_cfg, out_dir / "cloud_sync.json")

    manifest = json.loads((static_dir / "manifest.json").read_text(encoding="utf-8"))
    manifest["start_url"] = "./"
    for item in manifest.get("icons", []):
        if isinstance(item.get("src"), str) and item["src"].startswith("/static/"):
            item["src"] = "./" + item["src"][len("/static/"):]
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")

    return {
        "papers": len(papers),
        "questions": len(questions),
        "media_files": len(copied),
        "out_dir": str(out_dir),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Export PMP Quiz Studio static bundle for GitHub Pages")
    parser.add_argument("--db", default=str(ROOT / "data" / "quiz.db"))
    parser.add_argument("--media", default=str(ROOT / "data" / "media"))
    parser.add_argument("--out", default=str(ROOT / "docs"))
    args = parser.parse_args()
    summary = export_static(Path(args.db), Path(args.media), Path(args.out))
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
