import sys
from io import BytesIO
from pathlib import Path

import pymupdf
import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend import answer_parser
from backend.answer_parser import build_validation_report, parse_answer_text, parse_answers, parse_detailed_text
from backend.pdf_parser import detect_question_type, parse_pdf, render_pdf_page


SAMPLES = Path(r"D:\Project\PMP学习\课后习题\第一次课题目")
EXPECTED = {
    1: "C", 2: "B", 3: "D", 4: "B", 5: "B", 6: "B", 7: "D", 8: "B", 9: "A", 10: "C",
    11: "D", 12: "B", 13: "D", 14: "C", 15: "A", 16: "B", 17: "B", 18: "D", 19: "C", 20: "C",
    21: "D", 22: "C", 23: "C", 24: "D", 25: "C", 26: "D", 27: "C", 28: "B", 29: "C", 30: "D",
}


def test_real_pdf(tmp_path):
    result = parse_pdf(SAMPLES / "第01次课后模拟题（30题）（题目）.pdf", tmp_path)
    assert result["suggested_title"].startswith("第一次课后模拟题")
    questions = result["questions"]
    assert [q["q_no"] for q in questions] == list(range(1, 31))
    for q in questions:
        assert q["stem"] and not q["stem_images"]
        assert list(q["options"]) == list("ABCD") and all(q["options"].values())
    assert "职能经理分心" in questions[0]["stem"]
    assert questions[-1]["page_no"] == 6


@pytest.mark.parametrize("whole_image", [False, True], ids=["cells", "whole_image"])
def test_real_offline_ocr_30_of_30(monkeypatch, whole_image):
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    if whole_image:
        monkeypatch.setattr(answer_parser, "_cells", lambda image: [])
    result = parse_answers([SAMPLES / "答案.png"], mode="auto")
    assert result["mode_used"] == "grid" and result["ocr_engine"] == "RapidOCR"
    if not whole_image:
        assert len(result["raw_ocr_lines"]) == 30
    assert result["answers"] == {str(k): [v] for k, v in EXPECTED.items()}
    assert not result["warnings"]


@pytest.mark.parametrize("text", ["CBDBB", " C B D B B ", "1-5: CBDBB", "1-5 CBDBB", "1.c 2、B 3．D 4 B 5: b"])
def test_answer_formats(text):
    assert parse_answer_text(text) == {str(n): [EXPECTED[n]] for n in range(1, 6)}


def test_multi_answers():
    assert parse_answer_text("1. AC 2: B,D 3、Ａ，C 4. cI") == {
        "1": ["A", "C"], "2": ["B", "D"], "3": ["A", "C"], "4": ["C"],
    }
    assert parse_answer_text("1-3 AB") == {}


@pytest.mark.parametrize("stem", ["选择两项。", "请选择所有适用项。", "多项选择", "Choose two.", "SELECT Three", "select all"])
def test_multi_type(stem):
    assert detect_question_type(stem) == "multi"
    assert detect_question_type("What should be done first?") == "single"


def test_detailed_text():
    text = "第 1 题 题干\n答案：A，C\n解析：第一行\n第二行。\n2. 另一题\n正确答案: d\n解析: 做好沟通"
    assert parse_detailed_text(text) == {
        "answers": {"1": ["A", "C"], "2": ["D"]},
        "explanations": {"1": "第一行\n第二行。", "2": "做好沟通"},
    }


def test_multiple_images_and_ocr_unavailable(monkeypatch):
    samples = [["第1题", "答案：B", "解析：先沟通"], ["2.A"]]
    monkeypatch.setattr(answer_parser, "_ocr_image", lambda path, mode: samples.pop(0))
    result = parse_answers(["p/a.png", "p/b.png"])
    assert result["answers"] == {"1": ["B"], "2": ["A"]}
    assert result["answer_source_images"] == {"1": "/media/p/a.png", "2": "/media/p/b.png"}
    assert result["explanations"] == {"1": "先沟通"}

    def unavailable(*args):
        raise ImportError

    monkeypatch.setattr(answer_parser, "_ocr_image", unavailable)
    result = parse_answers(["image.png"])
    assert result["warnings"] and not result["answers"]


def test_validation():
    questions = [{"q_no": n, "options": {"A": "yes", "B": "no"}} for n in (1, 2, 4)]
    questions[-1]["options"].pop("B")
    assert build_validation_report(questions, {"1": ["A"], "2": ["C"], "3": ["D"]}) == {
        "total_questions": 3, "total_answers": 3, "ok_count": 1, "missing_answers": [4],
        "extra_answers": [3], "invalid_answers": [2], "incomplete_options": [4], "non_sequential": [4],
    }


def test_pdf_figures_wrapping_and_page_render(tmp_path):
    pdf = tmp_path / "test.pdf"
    png = BytesIO()
    Image.new("RGB", (80, 60), "blue").save(png, "PNG")
    with pymupdf.open() as doc:
        page = doc.new_page()
        page.insert_text((40, 30), "Repeated header")
        page.insert_text((40, 110), "1. Choose two project\nmanagers in 2020.\nA. one   B) two\nC. three\nmore")
        page.insert_image((40, 180, 120, 240), stream=png.getvalue())
        page.insert_text((40, 270), "2. Next question\n2.5 percent\nA. yes    B. no")
        page.draw_polyline([(40, 440), (100, 330), (160, 400), (215, 350)])
        page.draw_line((40, 600), (550, 600))
        page.draw_rect((2, 2, 590, 835))
        page.insert_text((50, 800), "Page 1 of 2")
        page = doc.new_page()
        page.insert_text((40, 30), "Repeated header")
        page.insert_text((40, 110), "3. End?\nA) yes  B. no")
        page.insert_text((50, 800), "- 2 -")
        doc.save(pdf)
    first, second, third = parse_pdf(pdf, tmp_path, "test")["questions"]
    assert first["stem"] == "Choose two project managers in 2020."
    assert first["question_type"] == "multi" and first["options"] == {"A": "one", "B": "two", "C": "three more"}
    assert first["stem_images"] == ["/media/test/fig_p1_1.png"]
    assert second["stem"] == "Next question 2.5 percent"
    assert second["stem_images"] == ["/media/test/fig_p1_2.png"]
    assert second["options"]["B"] == third["options"]["B"] == "no"
    for image in (tmp_path / "test").glob("*.png"):
        with Image.open(image) as opened:
            opened.verify()
    output = tmp_path / "page.png"
    render_pdf_page(pdf, 1, output)
    with Image.open(output) as rendered:
        assert rendered.width > 1000
    with pytest.raises(ValueError):
        render_pdf_page(pdf, 0, output)
