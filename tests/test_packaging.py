"""Test that the .mcpb package structure is correct."""

import json
from pathlib import Path

ROOT = Path(__file__).parent.parent


def test_manifest_exists():
    manifest_path = ROOT / "manifest.json"
    assert manifest_path.exists(), "manifest.json must exist at project root"


def test_manifest_valid_json():
    manifest_path = ROOT / "manifest.json"
    data = json.loads(manifest_path.read_text())
    assert data["manifest_version"] == "0.3"
    assert data["name"] == "kgmd"
    assert "version" in data


def test_manifest_server_config():
    manifest_path = ROOT / "manifest.json"
    data = json.loads(manifest_path.read_text())
    server = data["server"]
    assert server["type"] in ("python", "node", "binary")
    assert server["entry_point"] == "plugins/kgmd/server/main.py"
    assert "mcp_config" in server
    assert "command" in server["mcp_config"]
    assert "args" in server["mcp_config"]


def test_manifest_user_config():
    manifest_path = ROOT / "manifest.json"
    data = json.loads(manifest_path.read_text())
    configs = data["user_config"]
    assert isinstance(configs, dict)
    assert "documents_path" in configs


def test_entry_point_exists():
    entry = ROOT / "plugins" / "kgmd" / "server" / "main.py"
    assert entry.exists(), "server/main.py must exist"


def test_pyproject_exists():
    pyproject = ROOT / "pyproject.toml"
    assert pyproject.exists(), "pyproject.toml must exist"


def test_pyproject_dependencies():
    import tomllib

    pyproject = ROOT / "pyproject.toml"
    data = tomllib.loads(pyproject.read_text())
    deps = data["project"]["dependencies"]
    dep_names = [d.split(">=")[0].split(">")[0].split("==")[0] for d in deps]
    assert "mcp" in dep_names
    assert "sqlite-vec" in dep_names
    assert "fastembed" in dep_names
    assert "networkx" in dep_names
    assert "pydantic" in dep_names
    # litellm should NOT be a dependency
    assert "litellm" not in dep_names


def test_server_modules_exist():
    server_dir = ROOT / "plugins" / "kgmd" / "server"
    required = [
        "__init__.py",
        "main.py",
        "tools_query.py",
        "tools_build.py",
        "db.py",
        "schema.py",
        "query.py",
        "embed.py",
        "config.py",
        "ingest.py",
    ]
    for module in required:
        assert (server_dir / module).exists(), f"server/{module} must exist"


def test_no_litellm_imports():
    """Ensure no module imports litellm (plugin uses Claude directly)."""
    server_dir = ROOT / "plugins" / "kgmd" / "server"
    for py_file in server_dir.glob("*.py"):
        content = py_file.read_text()
        assert "import litellm" not in content, f"{py_file.name} must not import litellm"
        assert "from litellm" not in content, f"{py_file.name} must not import litellm"
