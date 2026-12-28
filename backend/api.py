import re
import shutil
from datetime import date, datetime
from pathlib import Path
from uuid import uuid4

import pymupdf
from flask import Blueprint, abort, current_app, request
from PIL import Image

from . import ai_service, db
from .answer_parser import build_validation_report, parse_answers
from .pdf_parser import detect_question_type, parse_pdf


api = Blueprint("api", __name__, url_prefix="/api")
_IMAGES = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
_PDF = {".pdf"}


@api.errorhandler(PermissionError)
def file_in_use(error):
    return {"error": "文件正被占用或没有访问权限，请关闭文件并检查权限后重试。"}, 409


def _body():
    data = request.get_json() if request.get_data() else {}
    if not isinstance(data, dict):
        abort(400, "请提供 JSON 对象")
    return data


def _text(value):
    if not isinstance(value, str):
        abort(400, "文本字段格式错误")
    return value.strip()


def _number(value, minimum=1):
    if isinstance(value, str) and value.isascii() and value.isdigit() and len(value) <= 18:
        value = int(value)
    if type(value) is not int or not minimum <= value < 2**63:
        abort(400, "编号或时间格式错误")
    return value


def _list(value):
    if not isinstance(value, list):
        abort(400, "请提供数组")
    return value


def _letters(value):
    result = sorted({_text(v).upper() for v in _list(value)})
    if set(result) - set("ABCDEF"):
        abort(400, "选项必须为 A 至 F")
    return result


def _question_fields(data):
    fields = {}
    for key in ("stem", "official_explanation", "user_note"):
        if key in data:
            fields[key] = _text(data[key])
    if "stem" in fields and not fields["stem"]:
        abort(400, "题干不能为空")
    for key in ("is_starred", "is_flagged", "in_wrongbook"):
        if key in data:
            if type(data[key]) is not bool:
                abort(400, "标记必须为布尔值")
            fields[key] = data[key]
    if "options" in data:
        if not isinstance(data["options"], dict):
            abort(400, "选项格式错误")
        options = {_text(k).upper(): _text(v) for k, v in data["options"].items()}
        if set(options) - set("ABCDEF"):
            abort(400, "选项必须为 A 至 F")
        fields["options"] = options
    if "question_type" in data:
        if data["question_type"] not in ("single", "multi"):
            abort(400, "题型错误")
        fields["question_type"] = data["question_type"]
    if "answer" in data:
        fields["answer"] = _letters(data["answer"])
        if len(fields["answer"]) > 1:
            fields["question_type"] = "multi"
    return fields


def _media_root():
    return Path(current_app.config["MEDIA_DIR"]).resolve()


def _media_folder(name):
    root = _media_root()
    folder = root / name
    if folder.resolve() != folder or folder.is_symlink() or folder.is_junction():
        abort(400, "媒体目录无效")
    return folder


def _local_path(value):
    name = _text(value)
    if not name or "\0" in name or name.startswith(("\\\\", "//", "/\\", "\\/")):
        abort(400, "请选择有效的本地路径")
    path = Path(name).resolve()
    if path.drive.startswith("\\\\"):
        abort(400, "请选择有效的本地路径")
    return path


def _extension(name, allowed):
    ext = Path(name).suffix.lower()
    if ext not in allowed:
        abort(400, "文件扩展名不受支持")
    return ext


def _validate_image(path):
    try:
        with Image.open(path) as image:
            if image.format not in {"JPEG", "PNG", "WEBP", "BMP"}:
                abort(400, "不支持的图片类型")
            image.verify()
    except (OSError, SyntaxError, Image.DecompressionBombError):
        abort(400, "图片损坏或无法读取")


@api.post("/import/scan-folder")
def scan_folder():
    folder = _local_path(_body().get("folder") or str(current_app.config["DEFAULT_SCAN_DIR"]))
    if not folder.is_dir():
        abort(400, "扫描目录不存在或不是文件夹")
    pdfs, images = [], []
    try:
        candidates = sorted(folder.rglob("*"), key=lambda p: str(p.relative_to(folder)).lower())
        for path in candidates:
            rel = path.relative_to(folder)
            if any(part.startswith(".") for part in rel.parts):
                continue
            if path.is_symlink() or path.is_junction():
                continue
            ext = path.suffix.lower()
            if ext not in _IMAGES | _PDF or not path.is_file():
                continue
            files = pdfs if ext == ".pdf" else images
            files.append({"name": str(rel), "path": str(path), "size": path.stat().st_size, "ext": ext})
    except OSError:
        abort(400, "无法读取扫描目录")
    return {"folder": str(folder), "pdfs": pdfs, "images": images}


def _stage_file(source, folder, stem, allowed):
    if isinstance(source, str):
        path = _local_path(source)
        if not path.is_file():
            abort(400, "源文件不存在")
        ext = _extension(path.name, allowed)
        if path.stat().st_size > current_app.config["MAX_CONTENT_LENGTH"]:
            abort(413)
        target = folder / (stem + ext)
        shutil.copyfile(path, target)
        name = path.name
    else:
        if not source or not source.filename:
            abort(400, "请提供有效的上传文件")
        name = Path(source.filename).name
        target = folder / (stem + _extension(name, allowed))
        source.save(target)
    if allowed == _IMAGES:
        _validate_image(target)
    return name, target


@api.post("/import/preview")
def preview():
    if request.mimetype == "multipart/form-data":
        data = request.form
        pdf = request.files.get("pdf_file")
        images = [f for f in request.files.getlist("answer_files") if f.filename]
    else:
        data = _body()
        pdf = _text(data.get("pdf_path", ""))
        images = [_text(p) for p in _list(data.get("answer_paths", []))]
    mode = _text(data.get("answer_mode", "auto"))
    text = _text(data.get("answer_text", ""))
    if not pdf:
        abort(400, "请提供试题 PDF")
    if mode == "vision" and not ai_service.configured():
        raise ai_service.AIConfigError("视觉识别需要配置 DEEPSEEK_API_KEY。")

    staging = "staging_" + uuid4().hex
    folder = _media_folder(staging)
    folder.mkdir()
    try:
        name, source = _stage_file(pdf, folder, "source", _PDF)
        answer_paths = [_stage_file(image, folder, f"answer_{i}", _IMAGES)[1]
                        for i, image in enumerate(images, 1)]
        urls = [f"/media/{staging}/{path.name}" for path in answer_paths]
        try:
            parsed = parse_pdf(source, _media_root(), staging)
        except (pymupdf.FileDataError, RuntimeError):
            abort(400, "无法解析 PDF，请检查文件")
        questions = parsed["questions"]
        if not questions:
            abort(400, "未提取到题目，请使用带文本层的试题 PDF")
        result = parse_answers(answer_paths, mode, text, urls)
        for q in questions:
            number = str(q["q_no"])
            q["answer"] = result["answers"].get(number, [])
            q["official_explanation"] = result["explanations"].get(number, "")
            q["answer_image"] = result["answer_source_images"].get(number, "")
            if len(q["answer"]) >= 2:
                q["question_type"] = "multi"
        return {
            "staging_id": staging, "title": _text(data.get("title", "")) or parsed["suggested_title"] or Path(name).stem,
            "source_pdf_name": name, "source_pdf_path": f"/media/{staging}/{source.name}",
            "answer_images": urls, "questions": questions,
            "validation": build_validation_report(questions, result["answers"]), **result,
        }
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise


def _commit_files(data, paper_id, staging):
    def relocate(url, extensions):
        url = _text(url)
        if not staging or not url.startswith(f"/media/{staging.name}/"):
            abort(400, "媒体路径与预览不匹配")
        name = url.split("/")[-1]
        if url != f"/media/{staging.name}/{name}" or not re.fullmatch(r"[a-zA-Z0-9_]+\.[a-z]+", name):
            abort(400, "无效的媒体路径")
        _extension(name, extensions)
        path = staging / name
        if not path.is_file() or path.resolve().parent != staging:
            abort(400, "预览文件不存在")
        return f"/media/paper_{paper_id}/{name}"

    source = data.get("source_pdf_path")
    if not source and staging:
        source = f"/media/{staging.name}/source.pdf"
    source = relocate(source, _PDF) if source else ""
    images = data.get("answer_images")
    if images is None and staging:
        images = [f"/media/{staging.name}/{p.name}" for p in sorted(staging.glob("answer_*"), key=lambda p: int(p.stem[7:]))]
    images = [relocate(url, _IMAGES) for url in _list(images if images is not None else [])]
    questions = []
    numbers = set()
    for item in data["questions"]:
        if not isinstance(item, dict) or "stem" not in item:
            abort(400, "无效的试题")
        q = _question_fields(item)
        q["q_no"] = _number(item.get("q_no"))
        if q["q_no"] in numbers:
            abort(400, "题号重复")
        numbers.add(q["q_no"])
        q.setdefault("question_type", detect_question_type(q["stem"]))
        q.setdefault("options", {})
        q.setdefault("answer", [])
        q.setdefault("official_explanation", "")
        q.setdefault("user_note", "")
        q.setdefault("is_starred", False)
        q.setdefault("is_flagged", False)
        q["page_no"] = _number(item["page_no"]) if item.get("page_no") is not None else None
        q["stem_images"] = [relocate(url, _IMAGES) for url in _list(item.get("stem_images", []))]
        q["answer_image"] = relocate(item["answer_image"], _IMAGES) if item.get("answer_image") else ""
        questions.append(q)
    return source, images, questions


@api.post("/import/commit")
def commit():
    data = _body()
    title = _text(data.get("title", ""))
    if not title or not _list(data.get("questions", [])):
        abort(400, "试卷标题和题目不能为空")
    staging_id = _text(data.get("staging_id", ""))
    if not staging_id and data.get("source_pdf_path"):
        match = re.fullmatch(r"/media/(staging_[0-9a-f]{32})/source\.pdf", _text(data["source_pdf_path"]))
        if match:
            staging_id = match[1]
    if staging_id and not re.fullmatch(r"staging_[0-9a-f]{32}", staging_id):
        abort(400, "预览编号无效")
    staging = _media_folder(staging_id) if staging_id else None
    source_name = Path(_text(data.get("source_pdf_name") or "")).name
    moved = False
    try:
        with db.connection(write=True) as conn:
            if staging and not staging.is_dir():
                abort(400, "预览已提交或不存在")
            paper_id = db.create_paper(conn, title, source_name, len(data["questions"]))
            source, images, questions = _commit_files(data, paper_id, staging)
            paper = db.save_questions(conn, paper_id, source, images, questions)
            if staging:
                destination = _media_folder(f"paper_{paper_id}")
                if destination.exists():
                    abort(409, "试卷媒体目录已存在")
                staging.rename(destination)
                moved = True
    except Exception:
        if moved:
            destination.rename(staging)
        raise
    return {"ok": True, "paper": paper, "question_count": paper["question_count"]}


def _growth_date(value):
    if not isinstance(value, str) or len(value) != 10:
        return ""
    try:
        return value if date.fromisoformat(value).isoformat() == value else ""
    except ValueError:
        return ""


def _growth_timestamp(value):
    if not isinstance(value, str) or not _growth_date(value[:10]) or value[10:11] != "T":
        return ""
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return ""
    return value


def _normalize_growth(raw):
    def obj(value):
        return value if isinstance(value, dict) else {}

    def count(value):
        # Keep counts exactly representable by the browser's Number type.
        if type(value) in (int, float) and 0 <= value < 2**53 and int(value) == value:
            return int(value)
        return 0

    raw = obj(raw)
    goals = obj(raw.get("goals"))
    questions = count(goals.get("daily_questions"))
    cleared = count(goals.get("daily_cleared"))
    daily_log = {
        day: {key: count(log.get(key)) for key in ("answered", "correct", "wrong_cleared")}
        for day, log in obj(raw.get("daily_log")).items()
        if _growth_date(day) and isinstance(log, dict)
    }
    reviews = {}
    for key, entry in obj(raw.get("reviews")).items():
        if not isinstance(key, str) or not re.fullmatch(r"[1-9][0-9]{0,15}", key) or not count(int(key)):
            continue
        if isinstance(entry, dict):
            reviews[key] = {
                "stage": min(4, count(entry.get("stage"))),
                "next_review_at": _growth_date(entry.get("next_review_at")),
                "blindspot_count": count(entry.get("blindspot_count")),
            }

    sprints = []
    history = raw.get("sprints")
    for item in reversed(history) if isinstance(history, list) else []:
        if not isinstance(item, dict) or item.get("mode") not in ("sprint", "boss", "review"):
            continue
        session = {key: count(item.get(key)) for key in ("id", "total", "correct", "elapsed_sec", "max_combo")}
        accuracy = item.get("accuracy")
        session["mode"] = item["mode"]
        session["finished_at"] = _growth_timestamp(item.get("finished_at"))
        session["accuracy"] = accuracy if type(accuracy) in (int, float) and 0 <= accuracy <= 100 else 0
        sprints.append(session)
        if len(sprints) == 30:
            break

    return {
        "daily_log": daily_log,
        "best_combo": count(raw.get("best_combo")),
        "boss_clears": count(raw.get("boss_clears")),
        "sprints": sprints[::-1],
        "reviews": reviews,
        "goals": {
            "daily_questions": questions if questions in (10, 20, 30, 50) else 20,
            "daily_cleared": cleared if 1 <= cleared <= 100 else 5,
        },
        "celebrated_day": _growth_date(raw.get("celebrated_day")),
    }


@api.get("/growth")
def growth():
    return {"growth": _normalize_growth(db.get_kv("growth"))}


@api.put("/growth")
def save_growth():
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or not isinstance(data.get("growth", data), dict):
        abort(400, "请提供成长记录对象")
    normalized = _normalize_growth(data.get("growth", data))
    db.set_kv("growth", normalized)
    return {"growth": normalized}


@api.get("/papers")
def papers():
    with db.connection() as conn:
        return db.list_papers(conn)


@api.get("/papers/<int:paper_id>")
def paper_detail(paper_id):
    with db.connection() as conn:
        return {"paper": db.get_paper(conn, paper_id), "questions": db.get_questions(conn, paper_id)}


@api.delete("/papers/<int:paper_id>")
def delete_paper(paper_id):
    folder = _media_folder(f"paper_{paper_id}")
    moved = None
    try:
        with db.connection(write=True) as conn:
            db.delete_paper(conn, paper_id)
            if folder.is_dir():
                # Windows can refuse a rename while the browser is still reading a file.
                moved = folder.rename(_media_folder("deleting_" + uuid4().hex))
    except Exception:
        if moved:
            moved.rename(folder)
        raise
    if moved:
        shutil.rmtree(moved)
    return {"ok": True}


@api.patch("/questions/<int:question_id>")
def edit_question(question_id):
    changes = _question_fields(_body())
    with db.connection(write=True) as conn:
        question = db.get_question(conn, question_id)
        if any(k in changes and changes[k] != question[k] for k in ("stem", "options", "answer", "official_explanation")):
            changes.update(ai_explanation="", ai_reasoning="", ai_model="")
        return {"question": db.update_question(conn, question_id, changes)}


@api.post("/questions/<int:question_id>/image")
def add_image(question_id):
    image = request.files.get("image")
    if not image:
        abort(400, "请上传图片")
    ext = _extension(image.filename, _IMAGES)
    _validate_image(image.stream)
    image.stream.seek(0)
    with db.connection(write=True) as conn:
        q = db.get_question(conn, question_id)
        folder = _media_folder(f"paper_{q['paper_id']}")
        folder.mkdir(exist_ok=True)
        name = f"upload_{uuid4().hex}{ext}"
        image.save(folder / name)
        url = f"/media/{folder.name}/{name}"
        updated = db.update_question(conn, question_id, {"stem_images": [*q["stem_images"], url]})
        return {"question": updated, "image_url": url}


@api.delete("/questions/<int:question_id>/image")
def delete_image(question_id):
    url = _text(_body().get("image_url"))
    with db.connection(write=True) as conn:
        q = db.get_question(conn, question_id)
        if url not in q["stem_images"]:
            abort(404, "题目中没有该图片")
        q["stem_images"].remove(url)
        updated = db.update_question(conn, question_id, {"stem_images": q["stem_images"]})
        if re.fullmatch(rf"/media/paper_{q['paper_id']}/upload_[a-f0-9]{{32}}\.[a-z]+", url):
            (_media_folder(f"paper_{q['paper_id']}") / Path(url).name).unlink(missing_ok=True)
    return {"question": updated}


@api.post("/practice/submit")
def practice():
    data = _body()
    question_id = _number(data.get("question_id"))
    selected = _letters(data.get("selected"))
    mode = data.get("mode", "practice")
    if mode not in ("practice", "wrongbook", "sprint", "boss", "review"):
        abort(400, "练习模式无效")
    session_id = _number(data["session_id"]) if data.get("session_id") is not None else None
    with db.connection(write=True) as conn:
        q = db.get_question(conn, question_id)
        correct = db.record_attempt(conn, q, selected, mode, session_id)
        q = db.get_question(conn, question_id)
    return {"is_correct": correct, "correct_answer": q["answer"], "selected": selected,
            "question": q, "stats": q["stats"]}


def _paper_filter():
    value = request.args.get("paper_id")
    return _number(value) if value else None


@api.get("/wrongbook")
def wrongbook():
    sort = request.args.get("sort", "wrong_desc").strip()
    if sort not in ("wrong_desc", "wrong_asc"):
        abort(400, "排序参数无效")
    with db.connection() as conn:
        items = db.wrongbook(
            conn, paper_id=_paper_filter(), query=request.args.get("q", "").strip(),
            starred_only=request.args.get("starred_only", "").lower() in ("1", "true", "yes"),
            include_mastered=request.args.get("include_mastered", "").lower() in ("1", "true", "yes"),
            sort=sort,
        )
    return {"items": items, "total": len(items)}


@api.post("/exams/start")
def start_exam():
    data = _body()
    with db.connection(write=True) as conn:
        paper = db.get_paper(conn, _number(data.get("paper_id")))
        duration = _number(data.get("duration_sec", paper["question_count"] * 77 or 2400))
        session = db.start_exam(conn, paper, duration)
        return {"session": session, "questions": db.get_questions(conn, paper["id"])}


@api.get("/exams")
def exams():
    with db.connection() as conn:
        return {"sessions": db.list_sessions(conn, _paper_filter())}


@api.get("/exams/<int:session_id>")
def exam_detail(session_id):
    with db.connection() as conn:
        session = db.get_session(conn, session_id)
        return {
            "session": session, "paper": db.get_paper(conn, session["paper_id"]),
            "questions": db.get_questions(conn, session["paper_id"]),
            "attempts": db.exam_attempts(conn, session_id),
        }


def _exam_inputs(data, session, questions):
    ids = {q["id"] for q in questions}
    draft = data.get("answers_draft", session["answers_draft"])
    if not isinstance(draft, dict):
        abort(400, "考试草稿应为按题目 ID 索引的对象")
    draft = {str(_number(k)): _letters(v) for k, v in draft.items()}
    flagged = [_number(i) for i in _list(data.get("flagged", session["flagged"]))]
    if any(int(k) not in ids for k in draft) or set(flagged) - ids:
        abort(400, "草稿包含本试卷以外的题目")
    elapsed = _number(data.get("elapsed_sec", session["elapsed_sec"]), 0)
    return draft, flagged, elapsed


@api.patch("/exams/<int:session_id>")
@api.post("/exams/<int:session_id>/submit")
def update_exam(session_id):
    data = _body()
    with db.connection(write=True) as conn:
        session = db.get_session(conn, session_id)
        if session["status"] != "in_progress":
            abort(409, "考试已提交")
        questions = db.get_questions(conn, session["paper_id"])
        draft, flagged, elapsed = _exam_inputs(data, session, questions)
        if request.method == "PATCH":
            return {"session": db.save_session(conn, session_id, draft, flagged, elapsed)}

        items = []
        for q in questions:
            selected = draft.get(str(q["id"]), [])
            correct = db.record_attempt(conn, q, selected, "exam", session_id)
            items.append({"question_id": q["id"], "q_no": q["q_no"], "selected": selected,
                          "correct_answer": q["answer"], "is_correct": correct})
        count = sum(item["is_correct"] for item in items)
        answered = sum(bool(item["selected"]) for item in items)
        total = len(items)
        session = db.save_session(conn, session_id, draft, flagged, elapsed, count)
        for item, q in zip(items, db.get_questions(conn, session["paper_id"])):
            item["question"] = q
        summary = {
            "total_questions": total, "answered_count": answered, "correct_count": count,
            "wrong_count": total - count, "unanswered_count": total - answered,
            "accuracy": db.accuracy(count, total), "elapsed_sec": elapsed,
        }
        return {"session": session, "summary": summary, "items": items}


def _explain(question, data):
    cached = bool(question["ai_explanation"]) and not data.get("force_refresh", False)
    if not cached:
        model = _text(data.get("model") or "") or None
        thinking = data.get("thinking", False)
        effort = _text(data.get("reasoning_effort") or "") or None
        if type(thinking) is not bool:
            abort(400, "thinking 必须为布尔值")
        result = ai_service.explain_question(question, model, thinking, effort)
        # Network calls must not hold the SQLite write lock.
        with db.connection(write=True) as conn:
            current = db.get_question(conn, question["id"])
            if any(current[k] != question[k] for k in ("stem", "options", "answer", "official_explanation")):
                raise ai_service.AIServiceError("请求期间题目内容发生变化，请重新生成解析。")
            question = db.update_question(conn, question["id"], result)
    return {"question": question, "cached": cached, "ai_explanation": question["ai_explanation"],
            "ai_reasoning": question["ai_reasoning"], "ai_model": question["ai_model"]}


@api.post("/questions/<int:question_id>/ai-explain")
def ai_explain(question_id):
    with db.connection() as conn:
        question = db.get_question(conn, question_id)
    return _explain(question, _body())


@api.post("/papers/<int:paper_id>/ai-explain-batch")
def ai_batch(paper_id):
    data = _body()
    with db.connection() as conn:
        db.get_paper(conn, paper_id)
        questions = db.get_questions(conn, paper_id)
    if "question_ids" in data:
        ids = {_number(i) for i in _list(data["question_ids"])}
        questions = [q for q in questions if q["id"] in ids]
    if data.get("only_wrong"):
        questions = [q for q in questions if q["stats"]["in_wrongbook"]]
    results, errors = [], []
    succeeded = skipped = 0
    for q in questions:
        if succeeded + len(errors) >= 30:
            skipped += 1
            continue
        try:
            result = _explain(q, data)
            results.append({"question_id": q["id"], **result})
            if result["cached"]:
                skipped += 1
            else:
                succeeded += 1
        except ai_service.AIServiceError as exc:
            errors.append({"question_id": q["id"], "error": str(exc)})
    return {"results": results, "succeeded": succeeded, "failed": len(errors), "skipped": skipped, "errors": errors}


@api.get("/notes")
def list_notes():
    query = request.args.get("q", "").strip()
    with db.connection() as conn:
        return {
            "question_notes": db.noted_questions(conn, paper_id=_paper_filter(), query=query),
            "free_notes": db.list_free_notes(conn, query=query),
        }


@api.post("/free-notes")
def create_free_note():
    data = _body()
    title = _text(data.get("title", "")) if "title" in data else ""
    content = _text(data.get("content", "")) if "content" in data else ""
    if not title and not content:
        abort(400, "笔记标题和内容不能同时为空")
    with db.connection(write=True) as conn:
        return {"note": db.create_free_note(conn, title, content)}


@api.patch("/free-notes/<int:note_id>")
def update_free_note(note_id):
    data = _body()
    with db.connection(write=True) as conn:
        existing = db.get_free_note(conn, note_id)
        title = _text(data["title"]) if "title" in data else existing["title"]
        content = _text(data["content"]) if "content" in data else existing["content"]
        if not title and not content:
            abort(400, "笔记标题和内容不能同时为空")
        return {"note": db.update_free_note(conn, note_id, title, content)}


@api.delete("/free-notes/<int:note_id>")
def delete_free_note(note_id):
    with db.connection(write=True) as conn:
        db.delete_free_note(conn, note_id)
    return {"ok": True}
