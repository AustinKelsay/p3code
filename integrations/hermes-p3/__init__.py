"""Outbound Hermes platform. User replies travel over the existing P3 ACP provider."""

import asyncio
import json
import os
from pathlib import Path
import tempfile
import time
import uuid

from gateway.config import Platform
from gateway.platforms.base import BasePlatformAdapter, SendResult


def _binding():
    root = Path(os.environ["P3_HOME_DIR"])
    if not root.is_absolute():
        raise ValueError("P3_HOME_DIR must be absolute")
    binding = json.loads((root / "binding.json").read_text(encoding="utf-8"))
    if not binding["enabled"] or binding["threadId"] != os.environ["P3_HOME_CHANNEL"]:
        raise ValueError("Inactive P3 Home")
    return root / str(uuid.UUID(binding["id"])), binding


def _config():
    try:
        directory, binding = _binding()
        if directory.is_dir():
            return {"home_channel": {"chat_id": binding["threadId"], "name": binding["name"]}}
    except (OSError, KeyError, ValueError, TypeError):
        pass
    return None


def _queue(chat_id, text):
    directory, binding = _binding()
    if chat_id != binding["threadId"] or not text.strip():
        raise ValueError("Expected nonempty text for the configured Home")
    # Publish complete files only. The P3 host acknowledges by removing the file
    # after both the message and its idempotency receipt have committed.
    key = f"{time.time_ns()}-{uuid.uuid4().hex}"
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
        try:
            tmp.write(json.dumps({"text": text.strip()}, ensure_ascii=False).encode())
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, directory / f"{key}.json")
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    return key


async def standalone_send(pconfig, chat_id, message, *, media_files=None, **kwargs):
    if media_files:
        return {"error": "P3 Home supports text reports only"}
    try:
        key = await asyncio.to_thread(_queue, chat_id, message)
        return {"success": True, "message_id": key, "queued": True}
    except (OSError, KeyError, ValueError, TypeError):
        return {"error": "Could not queue text for the configured P3 Home"}


class P3Adapter(BasePlatformAdapter):
    def __init__(self, config):
        super().__init__(config=config, platform=Platform("p3"))

    async def connect(self, *, is_reconnect=False):
        if not _config():
            return False
        self._mark_connected()
        return True

    async def disconnect(self):
        self._mark_disconnected()

    async def send(self, chat_id, content, reply_to=None, metadata=None, **kwargs):
        result = await standalone_send(self.config, chat_id, content, **kwargs)
        return SendResult(success=bool(result.get("success")),
                          message_id=result.get("message_id"), error=result.get("error"))

    async def get_chat_info(self, chat_id):
        return {"chat_id": chat_id, "type": "dm", "name": "P3 Home"}


def register(ctx):
    ctx.register_platform(
        name="p3", label="P3 Code", adapter_factory=P3Adapter,
        check_fn=lambda: True, validate_config=lambda config: bool(_config()),
        is_connected=lambda config: bool(_config()),
        required_env=["P3_HOME_DIR", "P3_HOME_CHANNEL"],
        env_enablement_fn=_config, cron_deliver_env_var="P3_HOME_CHANNEL",
        standalone_sender_fn=standalone_send,
    )
