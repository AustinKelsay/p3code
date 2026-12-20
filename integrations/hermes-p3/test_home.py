"""Run with the Hermes Python runtime. No live profile, model or network required."""

import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


async def verify(root):
    plugin = Path(__file__).resolve().parent
    home = root / "hermes"
    (home / "plugins").mkdir(parents=True)
    (home / "plugins" / "hermes-p3").symlink_to(plugin)
    (home / "config.yaml").write_text("plugins:\n  enabled:\n    - hermes-p3\n")
    (root / "statev2.sqlite").touch()
    bind = [sys.executable, str(plugin / "bind.py"), str(root)]
    subprocess.run(bind + ["--name", "Studio", "--thread", "studio",
                           "--instance", "bot", "--project", "reports"], check=True)
    directory = root / "hermes-home"
    os.environ.update(HERMES_HOME=str(home), P3_HOME_DIR=str(directory), P3_HOME_CHANNEL="studio")

    from gateway.config import Platform, load_gateway_config
    from gateway.platform_registry import platform_registry
    from hermes_cli.plugins import discover_plugins

    discover_plugins()
    config = load_gateway_config()
    platform = Platform("p3")
    assert config.get_home_channel(platform).chat_id == "studio"
    instance = config.platforms[platform]
    adapter = platform_registry.create_adapter("p3", instance)
    assert await adapter.connect()
    assert not (await adapter.send("another", "wrong destination")).success
    assert (await adapter.send("studio", "Build finished.")).success
    await adapter.disconnect()

    entry = platform_registry.get("p3")
    assert entry.cron_deliver_env_var == "P3_HOME_CHANNEL"
    send = entry.standalone_sender_fn
    assert (await send(instance, "studio", "Report ✓"))["queued"]
    subprocess.run(bind + ["--disable"], check=True)
    assert "error" in await send(instance, "studio", "disabled")
    files = sorted(directory.glob("*/*.json"))
    assert [json.loads(p.read_text())["text"] for p in files] == ["Build finished.", "Report ✓"]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        asyncio.run(verify(Path(directory)))
