import os
import socket
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path

from flask import Flask, abort, render_template, send_from_directory
from werkzeug.exceptions import HTTPException

from backend import ai_service, db
from backend.answer_parser import get_ocr_engine_name
from backend.api import api


ROOT = Path(__file__).resolve().parent
PRIVATE_NETWORKS = [IPv4Network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")]


def lan_urls(port):
    primary = None
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("223.5.5.5", 80))
            cand = IPv4Address(sock.getsockname()[0])
            if any(cand in net for net in PRIVATE_NETWORKS):
                primary = cand
    except OSError:
        pass
    try:
        addresses = socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
    except OSError:
        addresses = []
    ips = {IPv4Address(addr[4][0]) for addr in addresses if any(IPv4Address(addr[4][0]) in net for net in PRIVATE_NETWORKS)}
    if primary is not None:
        ips.add(primary)

    def sort_key(ip):
        if ip == primary:
            return (0, int(ip))
        if ip in PRIVATE_NETWORKS[2]:  # 192.168.0.0/16
            return (1, int(ip))
        if ip in PRIVATE_NETWORKS[0]:  # 10.0.0.0/8
            return (2, int(ip))
        return (3, int(ip))  # 172.16.0.0/12 (often WSL/Hyper-V virtual adapters)

    return [f"http://{ip}:{port}" for ip in sorted(ips, key=sort_key)]


def create_app(config=None):
    app = Flask(__name__)
    app.config.from_mapping(
        DB_PATH=ROOT / "data" / "quiz.db",
        MEDIA_DIR=ROOT / "data" / "media",
        DEFAULT_SCAN_DIR=r"D:\Project\PMP学习\课后习题",
        MAX_CONTENT_LENGTH=50 * 1024 * 1024,
        PORT=int(os.environ.get("PORT", "5050")),
    )
    app.config.update(config or {})
    app.json.ensure_ascii = False
    app.json.sort_keys = False
    Path(app.config["MEDIA_DIR"]).mkdir(parents=True, exist_ok=True)
    with app.app_context():
        db.init_db()
    app.register_blueprint(api)

    @app.get("/")
    def index():
        if (ROOT / "templates" / "index.html").is_file():
            return render_template("index.html")
        return {"ok": True, "message": "PMP Quiz backend is running."}

    @app.get("/media/<path:filename>")
    def media(filename):
        root = Path(app.config["MEDIA_DIR"]).resolve()
        if "\\" in filename or ":" in filename or ".." in Path(filename).parts:
            abort(404)
        path = (root / filename).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            abort(404)
        return send_from_directory(root, filename)

    @app.get("/api/health")
    def health():
        return {
            "ok": True, "deepseek_configured": ai_service.configured(), "default_model": ai_service.default_model(),
            "models": ai_service.get_ai_models(), "ocr_engine": get_ocr_engine_name(),
            "lan_urls": lan_urls(app.config["PORT"]), "default_scan_dir": str(app.config["DEFAULT_SCAN_DIR"]),
        }

    @app.errorhandler(HTTPException)
    def http_error(error):
        return {"error": error.description}, error.code

    @app.errorhandler(ValueError)
    def invalid_input(error):
        return {"error": str(error)}, 400

    @app.errorhandler(ai_service.AIConfigError)
    def missing_key(error):
        return {"error": str(error), "code": "missing_api_key"}, 400

    @app.errorhandler(ai_service.AIServiceError)
    def service_error(error):
        return {"error": str(error), "code": "ai_service_error"}, 502

    return app


if __name__ == "__main__":
    app = create_app()
    port = app.config["PORT"]
    print(f"\nPMP Quiz 本机访问   http://127.0.0.1:{port}")
    for url in lan_urls(port):
        print(f"局域网访问          {url}")
    print("DeepSeek 密钥       " + ("已配置" if ai_service.configured() else "未配置"))
    print(f"默认扫描目录        {app.config['DEFAULT_SCAN_DIR']}\n", flush=True)
    app.run(host="0.0.0.0", port=port, debug=False)
