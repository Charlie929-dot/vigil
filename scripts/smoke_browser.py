"""Shared browser lookup for the Python smoke scripts.

Prefer VIGIL_CHROMIUM, then a Chromium on PATH, then an installed Chrome/Edge.
Returns None when nothing is found so Playwright can fall back to its own
managed browser (if installed).
"""
import os
import shutil
import sys
from pathlib import Path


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
