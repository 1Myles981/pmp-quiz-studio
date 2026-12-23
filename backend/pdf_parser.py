import re
from collections import Counter
from pathlib import Path

import pymupdf


_PAGE = re.compile(r"(?:[-–—]?\s*\d+\s*[-–—]?|第\s*\d+\s*页|Page\s+\d+(?:\s+of\s+\d+)?)", re.I)
_QUESTION = re.compile(r"^\s*(\d{1,3})\s*(?:[.．](?!\d)|[、)])\s*(.+)")
_OPTION = re.compile(r"(?:^|(?<=[\s?？]))([A-F])\s*[.．、）)]\s*")
_MULTI = re.compile(
    r"选择[两三四]项|选择所有|多项选择|多选|选[两三]项|\b(?:choose|select)\s+(?:two|three|all)\b",
    re.I,
)


def detect_question_type(stem):
    return "multi" if _MULTI.search(stem) else "single"


def _join(left, right):
    left, right = left.rstrip(), right.strip()
    if not left or not right:
        return left or right
    space = (left[-1].isascii() and left[-1].isalnum() or right[0].isascii() and right[0].isalnum())
    if right[0] in "，。！？、；：）,.!?;:)" or left[-1] in "（(":
        space = False
    return left + (" " if space else "") + right


def _lines(page):
    lines = []
    blocks = page.get_text("dict", sort=True, flags=pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES)["blocks"]
    for block in blocks:
        for line in block.get("lines", []):
            x, y = line["bbox"][:2]
            text = "".join(s["text"] for s in sorted(line["spans"], key=lambda s: s["bbox"][0])).strip()
            if text and not _PAGE.fullmatch(text):
                lines.append((y, x, text))
    return sorted(lines, key=lambda line: (round(line[0]), line[1]))


def _add_line(question, text):
    options = question["options"]
    marks = list(_OPTION.finditer(text))
    if marks and marks[0].start() and len(marks) == 1 and not text[:marks[0].start()].rstrip().endswith(("?", "？")):
        marks = []
    prefix = text[:marks[0].start()] if marks else text
    if prefix.strip():
        if options:
            key = next(reversed(options))
            options[key] = _join(options[key], prefix)
        else:
            question["stem"] = _join(question["stem"], prefix)
    for i, mark in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        options[mark[1]] = text[mark.end():end].strip()


def _vector_rects(page):
    clusters = []
    for drawing in page.get_drawings():
        rect = drawing["rect"]
        if rect.width > page.rect.width * .9 and rect.height > page.rect.height * .9:
            continue
        if max(rect.width, rect.height) < 5 or min(rect.width, rect.height) < 1:
            continue
        items = list(drawing["items"])
        for other, parts in clusters.copy():
            if (rect + (-10, -10, 10, 10)).intersects(other):
                clusters.remove((other, parts))
                rect = rect | other
                items.extend(parts)
        clusters.append((rect, items))

    for rect, items in clusters:
        if rect.width <= 100 or rect.height <= 65 or len(items) < 3:
            continue
        if rect.width > page.rect.width * .9 and rect.height > page.rect.height * .9:
            continue
        # Ignore grids composed entirely of axis-aligned rules or equal cells.
        if all(i[0] == "l" and (i[1].x == i[2].x or i[1].y == i[2].y) for i in items):
            continue
        if all(i[0] == "re" for i in items) and len({(round(i[1].width), round(i[1].height)) for i in items}) == 1:
            continue
        yield (rect + (-3, -3, 3, 3)) & page.rect


def _save_figures(page, starts, directory, subdir):
    if not starts:
        return
    index = 0

    def save(y, pixmap):
        nonlocal index
        question = next((q for top, q in reversed(starts) if top <= y), None)
        if question is None:
            return
        index += 1
        directory.mkdir(parents=True, exist_ok=True)
        name = f"fig_p{page.number + 1}_{index}.png"
        (directory / name).write_bytes(pixmap.tobytes("png"))
        question["stem_images"].append(f"/media/{subdir}/{name}")

    seen = set()
    for xref, _, width, height, *_ in page.get_images(full=True):
        if xref in seen or min(width, height) < 40:
            continue
        seen.add(xref)
        for rect in page.get_image_rects(xref):
            if rect.is_empty or not rect.intersects(page.rect):
                continue
            pixmap = pymupdf.Pixmap(page.parent, xref)
            if pixmap.colorspace and pixmap.colorspace.n > 3:
                pixmap = pymupdf.Pixmap(pymupdf.csRGB, pixmap)
            if pixmap.colorspace:
                save(rect.y0, pixmap)
    for rect in _vector_rects(page):
        if not rect.is_empty:
            save(rect.y0, page.get_pixmap(clip=rect, dpi=180))


def parse_pdf(pdf_path, media_dir=None, subdir="figures"):
    questions = []
    title = ""
    # Failed file opens can keep a Windows handle alive until the exception is released.
    with pymupdf.open(stream=Path(pdf_path).read_bytes(), filetype="pdf") as doc:
        if not doc.is_pdf or doc.needs_pass:
            raise ValueError("请选择未加密的 PDF 文件")
        pages = [_lines(page) for page in doc]
        edges = Counter()
        for page, lines in zip(doc, pages):
            edges.update({text for y, _, text in lines if y < page.rect.height * .12 or y > page.rect.height * .88})

        for page, lines in zip(doc, pages):
            starts = []
            for y, _, text in lines:
                match = _QUESTION.match(text)
                if match and 1 <= int(match[1]) - (questions[-1]["q_no"] if questions else 0) <= 5:
                    question = {
                        "q_no": int(match[1]), "stem": "", "options": {},
                        "page_no": page.number + 1, "stem_images": [],
                    }
                    questions.append(question)
                    starts.append((y, question))
                    _add_line(question, match[2])
                    continue
                if edges[text] >= 2 and (y < page.rect.height * .12 or y > page.rect.height * .88) and not _OPTION.match(text):
                    continue
                if not questions:
                    if page.number == 0 and not title:
                        title = text
                    continue
                _add_line(questions[-1], text)
            if media_dir is not None:
                _save_figures(page, starts, Path(media_dir) / subdir, subdir)

    for question in questions:
        question["question_type"] = detect_question_type(question["stem"])
    return {"suggested_title": title, "questions": questions}


def render_pdf_page(pdf_path, page_no, out_path, dpi=150):
    with pymupdf.open(pdf_path) as doc:
        if not 1 <= page_no <= len(doc):
            raise ValueError("页码超出 PDF 范围")
        path = Path(out_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(doc[page_no - 1].get_pixmap(dpi=dpi).tobytes("png"))
        return str(path)
