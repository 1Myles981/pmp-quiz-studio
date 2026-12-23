import base64
import json
import os
from pathlib import Path

import requests


class AIConfigError(Exception):
    pass


class AIServiceError(Exception):
    pass


def get_ai_models():
    return [
        {"id": "deepseek-flash", "label": "DeepSeek Flash (极速)", "thinking": False, "default": True},
        {"id": "deepseek-flash", "label": "DeepSeek Flash (深度思考)", "thinking": True, "reasoning_effort": "low"},
        {"id": "deepseek-v4-pro", "label": "DeepSeek V4 Pro (强推理)", "thinking": True, "reasoning_effort": "high"},
    ]


def default_model():
    return os.environ.get("DEEPSEEK_MODEL", "").strip() or "deepseek-flash"


def configured():
    return bool(os.environ.get("DEEPSEEK_API_KEY", "").strip())


def _chat(messages, model, thinking=False, reasoning_effort=None, json_output=False):
    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if not key:
        raise AIConfigError("未配置 DEEPSEEK_API_KEY，请设置环境变量后重启应用。")
    base = os.environ.get("DEEPSEEK_BASE_URL", "").strip() or "https://api.deepseek.com"
    payload = {"model": model, "messages": messages, "thinking": {"type": "enabled" if thinking else "disabled"}}
    if thinking:
        payload["reasoning_effort"] = reasoning_effort or ("high" if model == "deepseek-v4-pro" else "low")
    else:
        payload["temperature"] = 0.3
    if json_output:
        payload["response_format"] = {"type": "json_object"}
    try:
        response = requests.post(
            base.rstrip("/") + "/chat/completions",
            headers={"Authorization": f"Bearer {key}"}, json=payload, timeout=(10, 120),
        )
    except requests.RequestException as exc:
        raise AIServiceError("无法连接 DeepSeek，请检查网络与服务地址后重试。") from exc
    if response.status_code >= 400:
        reason = f"DeepSeek 请求失败（HTTP {response.status_code}）"
        if response.status_code == 400:
            try:
                detail = response.json().get("error", {}).get("message", "")
            except (ValueError, AttributeError):
                detail = ""
            if isinstance(detail, str) and detail:
                reason += "，" + detail.replace(key, "[已隐藏]")[:300]
            else:
                reason += "，请检查模型是否支持 thinking、reasoning_effort 或图像输入。"
        raise AIServiceError(reason)
    try:
        message = response.json()["choices"][0]["message"]
        content = (message.get("content") or "").strip()
        reasoning = (message.get("reasoning_content") or "").strip()
    except (ValueError, KeyError, IndexError, TypeError, AttributeError) as exc:
        raise AIServiceError("DeepSeek 响应格式无效。") from exc
    if not content:
        raise AIServiceError("DeepSeek 未返回有效的回答内容。")
    return content, reasoning


def explain_question(question, model=None, thinking=False, reasoning_effort=None):
    model = model or default_model()
    messages = [
        {"role": "system", "content": (
            "你是 PMP 备考讲师。用简洁中文 Markdown 讲解试题，结合题干逐项分析，"
            "严格按以下四个标题输出，不增加其他标题。\n"
            "### 考点定位\n### 正确选项解析\n### 干扰项排除\n### PMP 备考口诀"
        )},
        {"role": "user", "content": (
            f"题干：{question['stem']}\n选项：{json.dumps(question['options'], ensure_ascii=False)}\n"
            f"参考答案：{','.join(question['answer'])}\n官方解析：{question['official_explanation']}\n"
            "请说明最优行动及理由。如参考答案与题意矛盾，请指出。"
        )},
    ]
    content, reasoning = _chat(messages, model, thinking, reasoning_effort)
    return {"ai_explanation": content, "ai_reasoning": reasoning, "ai_model": model}


def extract_answers_with_vision(image_paths):
    if not configured():
        raise AIConfigError("视觉识别需要配置 DEEPSEEK_API_KEY。")
    content = [{"type": "text", "text": (
        '请识别图片中的题号、答案与解析，仅返回严格 JSON，格式为 '
        '{"items":[{"q_no":1,"answer":["C"],"explanation":"..."}]}。'
        '每个选项为一个 A 至 F 的大写字母，缺少解析时使用空字符串，不要猜测。'
    )}]
    for path in map(Path, image_paths):
        ext = path.suffix.lower().lstrip(".")
        mime = "jpeg" if ext == "jpg" else ext
        data = base64.b64encode(path.read_bytes()).decode("ascii")
        content.append({"type": "image_url", "image_url": {"url": f"data:image/{mime};base64,{data}"}})
    text, _ = _chat([{"role": "user", "content": content}], "deepseek-flash", json_output=True)
    try:
        items = json.loads(text)["items"]
        if not isinstance(items, list):
            raise ValueError
        for item in items:
            item["q_no"] = int(item["q_no"])
            answer = item["answer"]
            if item["q_no"] <= 0 or not isinstance(answer, list) or not answer:
                raise ValueError
            item["answer"] = sorted({letter.upper() for letter in answer})
            if set(item["answer"]) - set("ABCDEF") or not isinstance(item.get("explanation", ""), str):
                raise ValueError
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise AIServiceError("视觉识别返回的 JSON 不符合答案格式，请重试或使用本地识别。") from exc
    return {"items": items}
