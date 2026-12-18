"""Use an isolated phone client: an iPhone simulator, or an Android phone over adb
(PHONE=android). The only out-of-band payload replaces the QR scan."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from test_engine import Peer

bundle = "com.offlineprotocol.offlinesuite.interoptest"
android = os.environ.get("PHONE") == "android"


class Simulator:
    name = "iPhone"
    label = "Simulator"

    def __init__(self):
        self.phone = os.environ.get("SIMULATOR", "iPhone 17")

    def sim(self, action, *args):
        return subprocess.check_output(["xcrun", "simctl", action, self.phone, *args], text=True).strip()

    def prepare(self):
        self.folder = Path(self.sim("get_app_container", bundle, "data")) / "Documents"
        (self.folder / "stage").unlink(missing_ok=True)

    def stage(self):
        f = self.folder / "stage"
        return f.read_text() if f.exists() else "startup"

    def pair(self, payload):
        (self.folder / "pair.json").write_text(payload)

    def launch(self):
        self.sim("launch", bundle)

    def cleanup(self):
        (self.folder / "pair.json").unlink(missing_ok=True)


class Android:
    """The interop APK reads and writes its external files folder, which adb reaches without run-as."""
    name = "Android"
    label = "Android"

    def __init__(self):
        serial = os.environ.get("ANDROID_SERIAL")
        self.adb = ["adb", *(["-s", serial] if serial else [])]
        self.folder = f"/sdcard/Android/data/{bundle}/files"

    def shell(self, *args, check=True):
        run = subprocess.run([*self.adb, "shell", *args], capture_output=True, text=True)
        if check and run.returncode:
            raise RuntimeError(" ".join(args) + ": " + run.stderr.strip())
        return run.stdout.strip()

    def prepare(self):
        self.shell("am", "force-stop", bundle)
        self.shell("mkdir", "-p", self.folder)
        self.shell("rm", "-f", self.folder + "/stage", self.folder + "/pair.json")
        # Nearby devices (13+) gates LAN and Wi-Fi Direct; grant it so no dialog blocks the run.
        self.shell("pm", "grant", bundle, "android.permission.NEARBY_WIFI_DEVICES", check=False)

    def stage(self):
        return self.shell("cat", self.folder + "/stage", check=False) or "startup"

    def pair(self, payload):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            f.write(payload)
        try:
            subprocess.check_call([*self.adb, "push", f.name, self.folder + "/pair.json"],
                                  stdout=subprocess.DEVNULL)
        finally:
            os.unlink(f.name)

    def launch(self):
        self.shell("am", "start", "-W", "-n", bundle + "/com.offlineprotocol.offlinesuite.MainActivity")

    def cleanup(self):
        self.shell("rm", "-f", self.folder + "/pair.json", check=False)
        self.shell("am", "force-stop", bundle, check=False)


async def test():
    device = Android() if android else Simulator()
    expected = "From Mac and " + device.name
    with tempfile.TemporaryDirectory() as d:
        mac = Peer(Path(d))
        device.prepare()
        try:
            await mac.start()
            space = await mac.call("createPersonalSpace")
            doc = (space, "workspace.pad.v1")
            await mac.call("textInsert", *doc, "body", 0, "From Mac")
            await mac.call("flush", *doc)
            device.pair(json.dumps(dict(profile="test-"+secrets.token_hex(5),
                                        code=await mac.call("issue", 120), peer=mac.address)))
            device.launch()
            previous = None
            for _ in range(180):
                status = device.stage()
                if status != previous:
                    print(device.label, status, flush=True)
                    previous = status
                if status.startswith("failed"):
                    break
                if await mac.call("textValue", *doc, "body") == expected:
                    print(f"PASS Mac Python → {device.name} React Native → Mac Python")
                    return
                await asyncio.sleep(.4)
            raise RuntimeError("Interop test did not finish")
        finally:
            device.cleanup()
            await mac.stop()


if __name__ == "__main__":
    asyncio.run(test())
