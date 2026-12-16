"""TeamChat error reporting for Python (Flask, FastAPI, Django, scripts). Standard library only.

Copy into your project as teamchat_errors.py and set TEAMCHAT_WEBHOOK_URL (a webhook URL from
TeamChat: channel ⚙ → Incoming webhooks). Keep that URL secret: anyone with it can post alerts.

    import teamchat_errors
    teamchat_errors.install()                    # uncaught exceptions (and in threads)
    teamchat_errors.report_error(exc, {"route": "/checkout"})   # anywhere you catch one

FastAPI:  @app.exception_handler(Exception) -> report_error(exc, {"route": request.url.path}), then re-raise
Flask:    @app.errorhandler(Exception)      -> report_error(e, {"route": request.path}), then return a 500
Django:   call report_error in a middleware's process_exception

The same error reported again folds into the open incident (same key), and this sends at most one
report per error per minute and 20 a minute in total.
"""

import hashlib
import json
import os
import re
import sys
import threading
import time
import traceback
import urllib.request

_WEBHOOK = os.environ.get("TEAMCHAT_WEBHOOK_URL")
_SERVICE = os.environ.get("TEAMCHAT_SERVICE", "python app")
_sent = {}
_window = [0.0, 0]
_lock = threading.Lock()


def error_key(exc: BaseException) -> str:
    """The error's identity: its type, its message without numbers and ids, and where it was raised."""
    tb = traceback.extract_tb(exc.__traceback__)
    where = f"{tb[-1].filename}:{tb[-1].name}" if tb else ""
    message = re.sub(r"\b[0-9a-f]{8,}\b|\d+", "#", str(exc), flags=re.I)
    return "err:" + hashlib.sha256(f"{type(exc).__name__}|{message}|{where}".encode()).hexdigest()[:16]


def report_error(exc: BaseException, context: dict | None = None, severity: str = "critical") -> bool:
    """Reports one exception. severity is "critical" (pages you), "warning" or "info". Never raises."""
    if not _WEBHOOK:
        return False
    try:
        key = error_key(exc)
        now = time.time()
        with _lock:
            if now - _sent.get(key, 0) < 60:
                return False
            if now - _window[0] > 60:
                _window[0], _window[1] = now, 0
            _window[1] += 1
            if _window[1] > 20:
                return False
            _sent[key] = now
        stack = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__)[-25:])
        ctx = "\n".join(f"{k}: {v}" for k, v in (context or {}).items())
        body = json.dumps({
            "title": f"{_SERVICE}: {type(exc).__name__}: {exc}"[:200],
            "text": "\n\n".join(p for p in (ctx, stack) if p),
            "severity": severity,
            "key": key,
            "source": "teamchat-snippet",
            "runtime": f"python {sys.version.split()[0]}",
            "error": {"name": type(exc).__name__, "message": str(exc), "stack": stack},
            "context": context or {},
        }, default=str).encode()
        req = urllib.request.Request(_WEBHOOK, data=body, headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=5) as res:
            return 200 <= res.status < 300
    except Exception:
        return False


def install() -> None:
    """Reports uncaught exceptions, in the main thread and in other threads, then lets Python handle them."""
    previous = sys.excepthook

    def hook(exc_type, exc, tb):
        if not issubclass(exc_type, KeyboardInterrupt):
            report_error(exc)
        previous(exc_type, exc, tb)

    sys.excepthook = hook
    previous_thread = threading.excepthook

    def thread_hook(args):
        if args.exc_value is not None and not issubclass(args.exc_type, KeyboardInterrupt):
            report_error(args.exc_value, {"thread": getattr(args.thread, "name", "?")})
        previous_thread(args)

    threading.excepthook = thread_hook
