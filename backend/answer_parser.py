import re
import unicodedata
from importlib.util import find_spec
from pathlib import Path
from threading import Lock


_engine = None
_ocr_lock = Lock()
_RANGE = re.compile(r"(?<!\d)(\d{1,3})\s*[-~—–至]\s*(\d{1,3})\s*[:.、]?\s*([A-F](?:[\s,、]*[A-F])*)")
_PAIR = re.compile(r"(?<!\d)(\d{1,3})\s*[.、:)]?\s*([A-F](?:[\s,、]*[A-F])*)")
_BLOCK = re.compile(r"^\s*(?:第\s*(\d{1,3})\s*题|(\d{1,3})\s*[.、．)])", re.M)
_ANSWER = re.compile(r"答案\s*[:：]?\s*([A-Fa-fＡ-Ｆａ-ｆ,，、\s]+)")
_EXPLANATION = re.compile(r"解析\s*[:：]\s*(.+)", re.S)


def get_ocr_engine_name():
    return "RapidOCR" if find_spec("rapidocr_onnxruntime") and find_spec("cv2") else "unavailable"


def _letters(text):
    return re.findall("[A-F]", unicodedata.normalize("NFKC", text).upper())


def parse_answer_text(text):
    text = unicodedata.normalize("NFKC", text).upper().strip()
    if re.fullmatch(r"[A-F\s,、]+", text):
        return {str(n): [letter] for n, letter in enumerate(_letters(text), 1)}

    answers = {}

    def expand(match):
        start, end = int(match[1]), int(match[2])
        letters = _letters(match[3])
        if start > 0 and end - start + 1 == len(letters):
            answers.update({str(i): [letter] for i, letter in enumerate(letters, start)})
        return "\n"

    text = _RANGE.sub(expand, text)
    for match in _PAIR.finditer(text):
        if int(match[1]) > 0:
            answers[str(int(match[1]))] = sorted(set(_letters(match[2])))
    return answers


def parse_detailed_text(text):
    answers, explanations = {}, {}
    markers = list(_BLOCK.finditer(text))
    for i, marker in enumerate(markers):
        number = str(int(marker[1] or marker[2]))
        block = text[marker.end():markers[i+1].start() if i+1 < len(markers) else len(text)]
        explanation = _EXPLANATION.search(block)
        if explanation:
            explanations[number] = explanation[1].strip()
            block = block[:explanation.start()]
        answer = _ANSWER.search(block)
        if answer and _letters(answer[1]):
            answers[number] = sorted(set(_letters(answer[1])))
    return {"answers": answers, "explanations": explanations}


def _rows(boxes):
    rows = []
    for x, y, w, h, value in sorted(boxes, key=lambda b: b[1] + b[3] / 2):
        if rows:
            _, top, _, height, _ = rows[-1][0]
            if abs(y + h / 2 - top - height / 2) <= max(4, .5 * min(h, height)):
                rows[-1].append((x, y, w, h, value))
                continue
        rows.append([(x, y, w, h, value)])
    return [sorted(row, key=lambda b: b[0]) for row in rows]


def _cells(image):
    import cv2

    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    binary = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)[1]
    contours, hierarchy = cv2.findContours(binary, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
    if hierarchy is None:
        return []
    cells = []
    for contour, info in zip(contours, hierarchy[0]):
        x, y, w, h = cv2.boundingRect(contour)
        if info[3] >= 0 and w >= 30 and h >= 18 and cv2.contourArea(contour) >= .85 * w * h:
            cells.append((x, y, w, h, None))
    rows = _rows(cells)
    if len(cells) < 3 or not any(len(row) >= 2 for row in rows):
        return []
    return [cell for row in rows for cell in row]


def _ocr_image(path, mode):
    import cv2
    import numpy as np
    from rapidocr_onnxruntime import RapidOCR

    global _engine
    image = cv2.imdecode(np.frombuffer(Path(path).read_bytes(), np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("无法读取答案图片")
    if _engine is None:
        _engine = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1)
    cells = _cells(image) if mode != "detailed" else []
    if cells:
        lines = []
        for x, y, w, h, _ in cells:
            crop = image[y+4:y+h-4, x+4:x+w-4]
            crop = cv2.copyMakeBorder(crop, 5, 5, 5, 5, cv2.BORDER_CONSTANT, value=(255, 255, 255))
            crop = cv2.resize(crop, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
            result, _ = _engine(crop, use_det=False, use_cls=False)
            if result:
                lines.append(result[0][0].strip())
        if len(parse_answer_text("\n".join(lines))) >= .8 * len(cells) and not any("解析" in line for line in lines):
            return lines

    if max(image.shape[:2]) < 1000:
        image = cv2.resize(image, None, fx=2, fy=2, interpolation=cv2.INTER_CUBIC)
    image = cv2.copyMakeBorder(image, 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=(255, 255, 255))
    result, _ = _engine(image)
    boxes = []
    for points, text, _ in result or []:
        boxes.append((*cv2.boundingRect(np.array(points, dtype=np.float32)), text.strip()))
    return [" ".join(box[4] for box in row) for row in _rows(boxes)]


def parse_answers(image_paths=None, mode="auto", answer_text="", image_urls=None):
    if mode not in {"auto", "grid", "detailed", "vision", "text"}:
        raise ValueError("不支持的答案识别模式")
    paths = image_paths or []
    if mode == "auto" and answer_text.strip():
        mode = "text"
    result = {
        "mode_used": mode, "ocr_engine": get_ocr_engine_name(), "answers": {},
        "explanations": {}, "answer_source_images": {}, "raw_ocr_lines": [], "warnings": [],
    }
    if mode == "text":
        result["answers"] = parse_answer_text(answer_text)
        return result

    used = set()
    for index, path in enumerate(paths):
        url = image_urls[index] if image_urls else f"/media/{Path(path).parent.name}/{Path(path).name}"
        answers, explanations = {}, {}
        if mode == "vision":
            from .ai_service import extract_answers_with_vision

            for item in extract_answers_with_vision([path])["items"]:
                key = str(item["q_no"])
                answers[key] = item["answer"]
                if item.get("explanation"):
                    explanations[key] = item["explanation"]
        else:
            try:
                with _ocr_lock:
                    lines = _ocr_image(path, mode)
            except (ImportError, OSError, RuntimeError):
                result["ocr_engine"] = "unavailable"
                result["warnings"].append("本地 OCR 不可用，请粘贴答案文本或手动校对。")
                break
            result["raw_ocr_lines"].extend(lines)
            text = "\n".join(lines)
            detailed = parse_detailed_text(text)
            grid = parse_answer_text(text)
            blocks = len(_BLOCK.findall(text))
            # A grid can have a title such as 答案速查 and many numbered pairs on one long line.
            long_blocks = blocks > 0 and (len(lines) > 2 * blocks or len(text) > 35 * blocks)
            is_detailed = mode == "detailed" or (
                mode == "auto" and len(grid) <= blocks
                and ("解析" in text or bool(detailed["answers"]) or long_blocks)
            )
            if is_detailed:
                used.add("detailed")
                answers, explanations = detailed["answers"], detailed["explanations"]
            else:
                used.add("grid")
                answers = grid
                if mode == "auto":
                    answers.update(detailed["answers"])
                    explanations = detailed["explanations"]
        if not answers:
            result["warnings"].append(f"第 {index + 1} 张图片未识别到答案，请手动校对。")
        for key in answers.keys() | explanations.keys():
            if key in result["answers"] and key in answers and result["answers"][key] != answers[key]:
                result["warnings"].append(f"第 {key} 题答案冲突，已采用后一张图片的答案。")
            result["answer_source_images"][key] = url
        result["answers"].update(answers)
        result["explanations"].update(explanations)
    if mode == "auto" and used:
        result["mode_used"] = "detailed" if "detailed" in used else "grid"
    return result


def build_validation_report(questions, answers_map):
    numbers = [q["q_no"] for q in questions]
    answers = {int(k): v for k, v in answers_map.items()}
    missing, incomplete, invalid = [], [], []
    for question in questions:
        n = question["q_no"]
        options = question["options"]
        if len(options) < 2 or set(options) != set("ABCDEF"[:len(options)]) or not all(options.values()):
            incomplete.append(n)
        if not answers.get(n):
            missing.append(n)
        elif not set(answers[n]).issubset(options):
            invalid.append(n)
    return {
        "ok_count": len(set(numbers) - set(missing + incomplete + invalid)),
        "total_questions": len(questions), "total_answers": len(answers),
        "missing_answers": missing, "extra_answers": sorted(answers.keys() - set(numbers)),
        "incomplete_options": incomplete, "invalid_answers": invalid,
        "non_sequential": [n for i, n in enumerate(numbers, 1) if i != n],
    }
