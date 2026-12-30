"""Shared browser lookup for the Python smoke scripts.

Prefer VIGIL_CHROMIUM, then a Chromium on PATH, then an installed Chrome/Edge.
Returns None when nothing is found so Playwright can fall back to its own
managed browser (if installed).
"""
import json
import os
import shutil
import sys
from pathlib import Path


def dev_url():
    port = os.getenv("VIGIL_DEV_PORT")
    if not port:
        address = Path(__file__).resolve().parents[1] / ".vigil-dev-server.json"
        try:
            port = json.loads(address.read_text(encoding="utf-8"))["port"]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise RuntimeError("Start npm run dev in this worktree or set VIGIL_DEV_PORT to its actual port.") from exc
    if isinstance(port, str) and port.isascii() and port.isdecimal() and len(port) <= 5:
        port = int(port)
    if type(port) is not int or not 1 <= port <= 65535:
        raise RuntimeError("Invalid preview port in VIGIL_DEV_PORT or .vigil-dev-server.json")
    return f"http://127.0.0.1:{port}/"


def chromium_executable():
    explicit = os.getenv('VIGIL_CHROMIUM')
    if explicit:
        return explicit
    for name in ('chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable'):
        found = shutil.which(name)
        if found:
            return found
    if sys.platform == 'win32':
        roots = [
            os.getenv('PROGRAMFILES'),
            os.getenv('PROGRAMFILES(X86)'),
            os.getenv('LOCALAPPDATA'),
        ]
        relative = [
            ('Google', 'Chrome', 'Application', 'chrome.exe'),
            ('Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
        for root in filter(None, roots):
            for parts in relative:
                candidate = Path(root, *parts)
                if candidate.is_file():
                    return str(candidate)
    elif sys.platform == 'darwin':
        candidates = [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
        for candidate in candidates:
            if Path(candidate).is_file():
                return candidate
    return None
