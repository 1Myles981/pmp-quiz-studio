import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from flask import abort, current_app


_SCHEMA = """
CREATE TABLE IF NOT EXISTS app_kv (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS papers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    source_pdf_name TEXT,
    source_pdf_path TEXT,
    answer_images_json TEXT NOT NULL DEFAULT '[]',
    question_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    q_no INTEGER NOT NULL,
    question_type TEXT NOT NULL DEFAULT 'single',
    stem TEXT NOT NULL,
    stem_images_json TEXT NOT NULL DEFAULT '[]',
    options_json TEXT NOT NULL DEFAULT '{}',
    answer_json TEXT NOT NULL DEFAULT '[]',
    official_explanation TEXT NOT NULL DEFAULT '',
    ai_explanation TEXT NOT NULL DEFAULT '',
    ai_reasoning TEXT NOT NULL DEFAULT '',
    ai_model TEXT NOT NULL DEFAULT '',
    answer_image TEXT NOT NULL DEFAULT '',
    page_no INTEGER,
    user_note TEXT NOT NULL DEFAULT '',
    is_starred INTEGER NOT NULL DEFAULT 0,
    is_flagged INTEGER NOT NULL DEFAULT 0,
    UNIQUE(paper_id, q_no)
);
CREATE TABLE IF NOT EXISTS attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    session_id INTEGER,
    mode TEXT NOT NULL DEFAULT 'practice',
    selected_json TEXT NOT NULL DEFAULT '[]',
    is_correct INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS question_stats (
    question_id INTEGER PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
    total_attempts INTEGER NOT NULL DEFAULT 0,
    correct_count INTEGER NOT NULL DEFAULT 0,
    wrong_count INTEGER NOT NULL DEFAULT 0,
    consecutive_correct INTEGER NOT NULL DEFAULT 0,
    in_wrongbook INTEGER NOT NULL DEFAULT 0,
    last_selected_json TEXT NOT NULL DEFAULT '[]',
    last_is_correct INTEGER,
    last_practiced_at TEXT
);
CREATE TABLE IF NOT EXISTS exam_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    duration_sec INTEGER NOT NULL DEFAULT 2400,
    elapsed_sec INTEGER NOT NULL DEFAULT 0,
    total_questions INTEGER NOT NULL DEFAULT 0,
    correct_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'in_progress',
    answers_draft_json TEXT NOT NULL DEFAULT '{}',
    flagged_json TEXT NOT NULL DEFAULT '[]',
    started_at TEXT NOT NULL,
    submitted_at TEXT
);
CREATE TABLE IF NOT EXISTS free_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_session ON attempts(session_id);
CREATE INDEX IF NOT EXISTS attempts_paper ON attempts(paper_id);
CREATE INDEX IF NOT EXISTS sessions_paper ON exam_sessions(paper_id);
"""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def encode(value):
    return json.dumps(value, ensure_ascii=False)


@contextmanager
def connection(*, write=False):
    conn = sqlite3.connect(current_app.config["DB_PATH"], timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        with conn:
            if write:
                # Serialize read-modify-write operations, including simultaneous exam submissions.
                conn.execute("BEGIN IMMEDIATE")
            yield conn
    finally:
        conn.close()


def init_db():
    Path(current_app.config["DB_PATH"]).parent.mkdir(parents=True, exist_ok=True)
    with connection() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(_SCHEMA)


def get_kv(key, default=None):
    with connection() as conn:
        row = conn.execute("SELECT value_json FROM app_kv WHERE key=?", (key,)).fetchone()
    if row is None:
        return default
    try:
        return json.loads(row["value_json"])
    except json.JSONDecodeError:
        return default


def set_kv(key, value):
    with connection(write=True) as conn:
        conn.execute("""
            INSERT INTO app_kv(key, value_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
        """, (key, encode(value), now()))


def _decode(row):
    result = dict(row)
    for key in row.keys():
        if key.endswith("_json"):
            result[key[:-5]] = json.loads(result.pop(key))
    return result


def get_paper(conn, paper_id):
    row = conn.execute("SELECT * FROM papers WHERE id=?", (paper_id,)).fetchone()
    if row is None:
        abort(404, "试卷不存在")
    return _decode(row)


def create_paper(conn, title, source_name, count):
    return conn.execute("""
        INSERT INTO papers(title, source_pdf_name, question_count, created_at) VALUES (?, ?, ?, ?)
    """, (title, source_name, count, now())).lastrowid


def save_questions(conn, paper_id, source_path, images, questions):
    conn.execute("UPDATE papers SET source_pdf_path=?, answer_images_json=? WHERE id=?",
                 (source_path, encode(images), paper_id))
    conn.executemany("""
        INSERT INTO questions(paper_id, q_no, question_type, stem, stem_images_json, options_json,
                              answer_json, official_explanation, answer_image, page_no, user_note, is_starred, is_flagged)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, [(paper_id, q["q_no"], q["question_type"], q["stem"], encode(q["stem_images"]),
           encode(q["options"]), encode(q["answer"]), q["official_explanation"], q["answer_image"],
           q["page_no"], q["user_note"], q["is_starred"], q["is_flagged"]) for q in questions])
    return get_paper(conn, paper_id)


def delete_paper(conn, paper_id):
    if not conn.execute("DELETE FROM papers WHERE id=?", (paper_id,)).rowcount:
        abort(404, "试卷不存在")


def accuracy(correct, total):
    return round(100 * correct / total, 2) if total else 0


def list_papers(conn):
    rows = conn.execute("""
        SELECT p.*, count(CASE WHEN s.total_attempts > 0 THEN 1 END) AS practiced_questions,
               coalesce(sum(s.total_attempts), 0) AS total_attempts, coalesce(sum(s.correct_count), 0) AS correct_count,
               coalesce(sum(s.in_wrongbook), 0) AS wrongbook_count, coalesce(sum(q.is_starred), 0) AS starred_count,
               coalesce(sum(CASE WHEN q.ai_explanation != '' THEN 1 ELSE 0 END), 0) AS ai_explained_count
        FROM papers p LEFT JOIN questions q ON q.paper_id=p.id
        LEFT JOIN question_stats s ON s.question_id=q.id
        GROUP BY p.id ORDER BY p.id DESC
    """)
    papers = [_decode(row) for row in rows]
    for paper in papers:
        paper["accuracy"] = accuracy(paper["correct_count"], paper["total_attempts"])
    summary = {k: sum(p[k] for p in papers)
               for k in ("practiced_questions", "total_attempts", "wrongbook_count", "starred_count")}
    summary.update(total_papers=len(papers), total_questions=sum(p["question_count"] for p in papers),
                   accuracy=accuracy(sum(p["correct_count"] for p in papers), summary["total_attempts"]))
    return {"papers": papers, "summary": summary}


_QUESTIONS = """
    SELECT q.*, coalesce(s.total_attempts,0) AS total_attempts, coalesce(s.correct_count,0) AS correct_count,
           coalesce(s.wrong_count,0) AS wrong_count, coalesce(s.consecutive_correct,0) AS consecutive_correct,
           coalesce(s.in_wrongbook,0) AS in_wrongbook, coalesce(s.last_selected_json,'[]') AS last_selected_json,
           s.last_is_correct, s.last_practiced_at
    FROM questions q LEFT JOIN question_stats s ON s.question_id=q.id
"""


def serialize_question(row):
    q = _decode(row)
    for key in ("is_starred", "is_flagged", "in_wrongbook"):
        q[key] = bool(q[key])
    if q["last_is_correct"] is not None:
        q["last_is_correct"] = bool(q["last_is_correct"])
    q["stats"] = {key: q.pop(key) for key in (
        "total_attempts", "correct_count", "wrong_count", "consecutive_correct", "in_wrongbook",
        "last_selected", "last_is_correct", "last_practiced_at",
    )}
    return q


def get_question(conn, question_id):
    row = conn.execute(_QUESTIONS + " WHERE q.id=?", (question_id,)).fetchone()
    if row is None:
        abort(404, "题目不存在")
    return serialize_question(row)


def get_questions(conn, paper_id):
    rows = conn.execute(_QUESTIONS + " WHERE q.paper_id=? ORDER BY q.q_no", (paper_id,))
    return [serialize_question(row) for row in rows]


def update_question(conn, question_id, changes):
    fields = {}
    for name in ("stem", "question_type", "official_explanation", "user_note", "is_starred", "is_flagged",
                 "ai_explanation", "ai_reasoning", "ai_model"):
        if name in changes:
            fields[name] = changes[name]
    for name in ("options", "answer", "stem_images"):
        if name in changes:
            fields[name + "_json"] = encode(changes[name])
    if fields:
        sets = ", ".join(f"{column}=?" for column in fields)
        conn.execute(f"UPDATE questions SET {sets} WHERE id=?", (*fields.values(), question_id))
    if "in_wrongbook" in changes:
        conn.execute("""
            INSERT INTO question_stats(question_id, in_wrongbook) VALUES (?, ?)
            ON CONFLICT(question_id) DO UPDATE SET in_wrongbook=excluded.in_wrongbook
        """, (question_id, changes["in_wrongbook"]))
    return get_question(conn, question_id)


def wrongbook(conn, paper_id=None, starred_only=False, query="", include_mastered=False, sort="wrong_desc"):
    filters = ["(s.in_wrongbook=1 OR s.wrong_count>0)" if include_mastered else "s.in_wrongbook=1"]
    args = []
    if paper_id is not None:
        filters.append("q.paper_id=?")
        args.append(paper_id)
    if starred_only:
        filters.append("q.is_starred=1")
    if query:
        filters.append("(q.stem LIKE ? OR q.user_note LIKE ? OR q.options_json LIKE ?)")
        args.extend([f"%{query}%"] * 3)
    direction = "ASC" if sort == "wrong_asc" else "DESC"
    sql = (
        _QUESTIONS
        + " WHERE "
        + " AND ".join(filters)
        + f" ORDER BY coalesce(s.wrong_count, 0) {direction}, s.last_practiced_at DESC, q.id ASC"
    )
    return [serialize_question(row) for row in conn.execute(sql, args)]


def record_attempt(conn, question, selected, mode, session_id=None):
    correct = sorted(set(selected)) == sorted(set(question["answer"]))
    timestamp = now()
    encoded = encode(selected)
    conn.execute("""
        INSERT INTO attempts(question_id, paper_id, session_id, mode, selected_json, is_correct, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    """, (question["id"], question["paper_id"], session_id, mode, encoded, correct, timestamp))
    conn.execute("""
        INSERT INTO question_stats(question_id, total_attempts, correct_count, wrong_count, consecutive_correct,
                                   in_wrongbook, last_selected_json, last_is_correct, last_practiced_at)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(question_id) DO UPDATE SET
            total_attempts=total_attempts+1, correct_count=correct_count+excluded.correct_count,
            wrong_count=wrong_count+excluded.wrong_count,
            consecutive_correct=CASE WHEN excluded.last_is_correct THEN consecutive_correct+1 ELSE 0 END,
            in_wrongbook=CASE WHEN NOT excluded.last_is_correct THEN 1
                              WHEN consecutive_correct+1 >= 2 THEN 0 ELSE in_wrongbook END,
            last_selected_json=excluded.last_selected_json, last_is_correct=excluded.last_is_correct,
            last_practiced_at=excluded.last_practiced_at
    """, (question["id"], correct, not correct, correct, not correct, encoded, correct, timestamp))
    return correct


def start_exam(conn, paper, duration):
    session_id = conn.execute("""
        INSERT INTO exam_sessions(paper_id, duration_sec, total_questions, started_at) VALUES (?, ?, ?, ?)
    """, (paper["id"], duration, paper["question_count"], now())).lastrowid
    return get_session(conn, session_id)


def get_session(conn, session_id):
    row = conn.execute("SELECT * FROM exam_sessions WHERE id=?", (session_id,)).fetchone()
    if row is None:
        abort(404, "考试记录不存在")
    return _decode(row)


def list_sessions(conn, paper_id=None):
    where, params = ("WHERE paper_id=?", (paper_id,)) if paper_id is not None else ("", ())
    rows = conn.execute(f"SELECT * FROM exam_sessions {where} ORDER BY id DESC LIMIT 100", params)
    return [_decode(row) for row in rows]


def save_session(conn, session_id, draft, flagged, elapsed, correct_count=None):
    submitted = correct_count is not None
    conn.execute("""
        UPDATE exam_sessions SET answers_draft_json=?, flagged_json=?, elapsed_sec=?, correct_count=?,
                                 status=?, submitted_at=? WHERE id=?
    """, (encode(draft), encode(flagged), elapsed, correct_count or 0, "submitted" if submitted else "in_progress",
          now() if submitted else None, session_id))
    return get_session(conn, session_id)


def exam_attempts(conn, session_id):
    rows = conn.execute("SELECT * FROM attempts WHERE session_id=? AND mode='exam' ORDER BY id", (session_id,))
    return [dict(_decode(row), is_correct=bool(row["is_correct"])) for row in rows]


def noted_questions(conn, paper_id=None, query=""):
    filters = ["trim(q.user_note) != ''"]
    args = []
    if paper_id is not None:
        filters.append("q.paper_id=?")
        args.append(paper_id)
    if query:
        filters.append(
            "(q.stem LIKE ? OR q.user_note LIKE ? OR q.options_json LIKE ? OR q.official_explanation LIKE ? OR q.ai_explanation LIKE ?)"
        )
        args.extend([f"%{query}%"] * 5)
    sql = _QUESTIONS + " WHERE " + " AND ".join(filters) + " ORDER BY q.paper_id DESC, q.q_no ASC"
    return [serialize_question(row) for row in conn.execute(sql, args)]


def list_free_notes(conn, query=""):
    if query:
        like = f"%{query}%"
        rows = conn.execute(
            "SELECT * FROM free_notes WHERE title LIKE ? OR content LIKE ? ORDER BY updated_at DESC, id DESC",
            (like, like),
        )
    else:
        rows = conn.execute("SELECT * FROM free_notes ORDER BY updated_at DESC, id DESC")
    return [dict(row) for row in rows]


def get_free_note(conn, note_id):
    row = conn.execute("SELECT * FROM free_notes WHERE id=?", (note_id,)).fetchone()
    if row is None:
        abort(404, "笔记不存在")
    return dict(row)


def create_free_note(conn, title, content):
    ts = now()
    note_id = conn.execute(
        "INSERT INTO free_notes(title, content, created_at, updated_at) VALUES (?, ?, ?, ?)",
        (title, content, ts, ts),
    ).lastrowid
    return get_free_note(conn, note_id)


def update_free_note(conn, note_id, title, content):
    conn.execute(
        "UPDATE free_notes SET title=?, content=?, updated_at=? WHERE id=?",
        (title, content, now(), note_id),
    )
    return get_free_note(conn, note_id)


def delete_free_note(conn, note_id):
    if not conn.execute("DELETE FROM free_notes WHERE id=?", (note_id,)).rowcount:
        abort(404, "笔记不存在")
