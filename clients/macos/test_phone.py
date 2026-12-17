"""Use an isolated simulator client. The only out-of-band payload replaces the QR scan."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from test_engine import Peer

phone = os.environ.get("SIMULATOR", "iPhone 17")
bundle = "com.offlineprotocol.offlinesuite.interoptest"


def sim(action, *args):
    return subprocess.check_output(["xcrun", "simctl", action, phone, *args], text=True).strip()


async def test():
    with tempfile.TemporaryDirectory() as d:
        mac = Peer(Path(d))
        folder = Path(sim("get_app_container", bundle, "data")) / "Documents"
        stage = folder / "stage"
        stage.unlink(missing_ok=True)
        pairing = folder / "pair.json"
        try:
            await mac.start()
            space = await mac.call("createPersonalSpace")
            doc = (space, "workspace.pad.v1")
            await mac.call("textInsert", *doc, "body", 0, "From Mac")
            await mac.call("flush", *doc)
            pairing.write_text(json.dumps(dict(profile="test-"+secrets.token_hex(5),
                                               code=await mac.call("issue", 120), peer=mac.address)))
            sim("launch", bundle)
            previous = None
            for _ in range(180):
                status = stage.read_text() if stage.exists() else "startup"
                if status != previous:
                    print("Simulator", status, flush=True)
                    previous = status
                if status.startswith("failed"):
                    break
                if await mac.call("textValue", *doc, "body") == "From Mac and iPhone":
                    print("PASS Mac Python → iOS React Native → Mac Python")
                    return
                await asyncio.sleep(.4)
            raise RuntimeError("Interop test did not finish")
        finally:
            pairing.unlink(missing_ok=True)
            await mac.stop()


if __name__ == "__main__":
    asyncio.run(test())
