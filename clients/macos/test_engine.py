"""Exercise the shipped helper with two isolated profiles on the local network."""
import asyncio
import base64
import json
from pathlib import Path
import secrets
import tempfile

BINARY = Path(__file__).parent / "build/Offline Suite.app/Contents/Resources/Engine/SuiteEngine"


class Peer:
    def __init__(self, path):
        self.root = str(path)
        self.key = base64.b64encode(secrets.token_bytes(32)).decode()
        self.process = None
        self.serial = 0

    async def start(self):
        self.process = await asyncio.create_subprocess_exec(
            BINARY, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            limit=16 * 1024 * 1024,
        )
        await self.write(dict(root=self.root, key=self.key))
        status = await self.call("status")
        self.address = status["address"]
        assert status["lan"] and self.address and not status["bluetooth"]

    async def write(self, obj):
        self.process.stdin.write(json.dumps(obj).encode() + b"\n")
        await self.process.stdin.drain()

    async def call(self, method, *args):
        self.serial += 1
        await self.write(dict(id=self.serial, method=method, args=args))
        while True:
            line = await asyncio.wait_for(self.process.stdout.readline(), 20)
            if not line:
                raise RuntimeError("Helper exited")
            msg = json.loads(line)
            if msg.get("id") == self.serial:
                if "error" in msg:
                    raise RuntimeError(method + " failed with " + msg["error"])
                return msg["result"]

    async def until(self, method, expected, *args):
        for _ in range(120):
            if expected(await self.call(method, *args)):
                return
            await asyncio.sleep(.2)
        raise RuntimeError("Timed out on " + method)

    async def stop(self):
        if self.process and self.process.returncode is None:
            self.process.stdin.close()
            try:
                assert await asyncio.wait_for(self.process.wait(), 10) == 0
            except TimeoutError:
                self.process.kill()
                await self.process.wait()
                raise


async def test():
    with tempfile.TemporaryDirectory() as home:
        a, b = Peer(Path(home) / "a"), Peer(Path(home) / "b")
        try:
            await asyncio.gather(a.start(), b.start())
            await a.until("status", lambda s: b.address in s["nearby"])
            print("PASS Bonjour discovery and TCP connection", flush=True)
            await b.call("join", await a.call("issue", 120))
            space = await a.call("personalSpaceId")
            assert space
            await b.until("personalSpaceId", lambda s: s == space)
            await a.until("listLinkedDevices", lambda members: b.address in members)
            print("PASS device linking", flush=True)
            doc = (space, "workspace.pad.v1")
            await a.call("textInsert", *doc, "body", 0, "Hello 🗺")
            await a.call("flush", *doc)
            await b.until("listDocs", lambda docs: doc[1] in docs, space)
            assert await b.call("textValue", *doc, "body") == "Hello 🗺"
            await b.call("textInsert", *doc, "body", 7, " back")
            await b.call("flush", *doc)
            await a.until("textValue", lambda v: v == "Hello 🗺 back", *doc, "body")
            print("PASS two-way replicated text", flush=True)
            old_address = b.address
            await b.stop()
            await a.call("textInsert", *doc, "body", 0, "New ")
            await a.call("flush", *doc)
            await b.start()
            assert b.address == old_address and await b.call("personalSpaceId") == space
            await b.until("textValue", lambda v: v == "New Hello 🗺 back", *doc, "body")
            print("PASS identity, membership, automatic reconnect and catch-up", flush=True)
            value = {"kind": "text", "value": "value"}
            await a.call("mapSet", *doc, "fields", "title", value)
            assert await a.call("mapGet", *doc, "fields", "title") == value
            await a.call("listPush", *doc, "items", value)
            assert await a.call("listLength", *doc, "items") == 1
            await a.call("counterIncrement", *doc, "count", 1)
            assert await a.call("counterValue", *doc, "count") == 1
            await a.call("flushAll")
            data = base64.b64encode(secrets.token_bytes(131072)).decode()
            key = space[6:] + "-" + await a.call("hash", data)
            await a.call("write", key, data)
            assert await a.call("read", key) == data
            await a.call("unlink", b.address)
            await b.until("personalSpaceId", lambda s: s is None)
            print("PASS maps, lists, counters, local assets and unlink", flush=True)
        finally:
            await asyncio.gather(a.stop(), b.stop())


if __name__ == "__main__":
    asyncio.run(test())
