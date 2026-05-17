"""Test configuration — ensure server modules are importable."""

import sys
from pathlib import Path

# Add the server directory to sys.path so bare imports (from db import ...)
# resolve correctly, matching how main.py sets up the path at runtime.
_server_dir = str(Path(__file__).parent.parent / "plugins" / "kgmd" / "server")
if _server_dir not in sys.path:
    sys.path.insert(0, _server_dir)
