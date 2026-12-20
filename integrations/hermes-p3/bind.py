"""Bind this bot to an existing, dedicated P3 thread on the same host."""

import argparse
import json
import os
from pathlib import Path
import tempfile
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state_dir", type=Path, help="P3 directory containing statev2.sqlite")
    parser.add_argument("--name")
    parser.add_argument("--thread")
    parser.add_argument("--project")
    parser.add_argument("--instance")
    parser.add_argument("--disable", action="store_true")
    args = parser.parse_args()
    root = args.state_dir.resolve() / "hermes-home"
    if not (root.parent / "statev2.sqlite").is_file():
        parser.error("Expected the P3 state directory containing statev2.sqlite")
    root.mkdir(mode=0o700, exist_ok=True)
    target = root / "binding.json"
    if args.disable:
        binding = json.loads(target.read_text(encoding="utf-8"))
        binding["enabled"] = False
        with tempfile.NamedTemporaryFile(dir=root, mode="w", delete=False) as tmp:
            json.dump(binding, tmp)
        os.replace(tmp.name, target)
        print("Restart P3 to remove the Home shortcut. The transcript and outbox are retained.")
        return
    if not all(value and value.strip() for value in
               (args.name, args.thread, args.project, args.instance)):
        parser.error("Supply --name, --thread, --project and --instance")
    if target.exists():
        parser.error("Existing binding. Disable and retire it before creating another.")
    binding = dict(id=str(uuid.uuid4()), name=args.name.strip(), threadId=args.thread.strip(),
                   projectId=args.project.strip(), instanceId=args.instance.strip(), enabled=True)
    (root / binding["id"]).mkdir(mode=0o700)
    with target.open("x", encoding="utf-8") as file:
        json.dump(binding, file)
    print(f"P3_HOME_DIR={root}\nP3_HOME_CHANNEL={binding['threadId']}")


if __name__ == "__main__":
    main()
