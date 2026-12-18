"""Private, newline-framed RPC between the Mac host and its single SDK node."""
import asyncio
import base64
import contextlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from offline_protocol_sdk import (
    DataStore, OverflowPolicy, ProtocolConfig, ProtocolManager, SendMessageOptions,
)

DOCUMENTS = {
    "listDocs": "list_docs", "createDoc": "create_doc", "removeDoc": "remove_doc",
    "deleteDoc": "delete_doc", "listSpaces": "list_spaces",
    "mapSet": "map_set", "mapGet": "map_get_json", "mapDelete": "map_delete",
    "listPush": "list_push", "listDelete": "list_delete", "listLength": "list_len",
    "textValue": "text_value", "textInsert": "text_insert", "textDelete": "text_delete",
    "counterIncrement": "counter_increment", "counterValue": "counter_value",
    "docJson": "doc_json", "docSize": "doc_size", "flush": "flush", "flushAll": "flush_all",
    "fetchAttachment": "fetch_attachment", "fetchAttachmentFrom": "fetch_attachment_from",
    "declineAttachment": "decline_attachment", "provideAttachment": "provide_attachment",
    "hash": "attachment_hash",
}
LINKING = {
    "personalSpaceId": "personal_space_id", "listLinkedDevices": "list_linked_devices",
    "createPersonalSpace": "create_personal_space", "issue": "create_device_link_code",
    "join": "link_device_with_code", "unlink": "unlink_device",
}
GROUPS = {
    "createGroup": "create_group", "inviteToGroup": "invite_to_group",
    "removeFromGroup": "remove_from_group", "groupInfo": "get_group_info",
    "listGroups": "list_groups", "connect": "establish_secure_session",
}
MAX_BYTES = 8 * 1024 * 1024
ASSET = re.compile(r"[a-zA-Z0-9-]{1,128}-[0-9a-f]{64}")
GROUP = re.compile(r"group:[a-zA-Z0-9-]{1,100}")
PEER = re.compile(r"off1[0-9a-z]{8,100}")


def decode(value):
    if not isinstance(value, str) or len(value) > 4 * ((MAX_BYTES + 2) // 3):
        raise ValueError("Invalid asset")
    data = base64.b64decode(value, validate=True)
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("Invalid size")
    return data


class Engine:
    def __init__(self, root, key, emit):
        self.root = root
        self.emit = emit
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.assets = root / "Assets"
        self.assets.mkdir(exist_ok=True, mode=0o700)
        self.lan = False
        self.bluetooth = False
        loop = asyncio.get_running_loop()
        config = ProtocolConfig(
            app_label="offline-g-suite", profile="mac", ble_enabled=True,
            wifi_direct_enabled=True, internet_enabled=False, reticulum_enabled=False,
            nostr_enabled=False, prefer_online=False, initial_ttl=3, encryption_enabled=True,
            auto_key_exchange=True, store_pending=True, require_encryption=True,
            max_pending_per_peer=100, max_pending_global=1000,
            pending_ttl_ms=86_400_000, overflow_policy=OverflowPolicy.DROP_OLDEST,
        )
        self.manager = ProtocolManager(
            config, event_handler=lambda e: loop.call_soon_threadsafe(emit, {"event": e}),
            state_root=root / "State", mls_root=root / "Identity", store_key=key,
        )
        self.protocol = self.manager.protocol
        self.stream = self.manager.peer_stream

    async def start(self):
        await self.manager.start()
        self.data = DataStore(self.protocol)
        self.stream.configure(listen_port=0, advertise=True, discover=True)
        await self.discover()

    async def discover(self):
        # The local editor still works with no usable network interface.
        self.lan = False
        try:
            await self.stream.stop()
            await self.stream.start()
            self.lan = True
        except Exception:
            pass
        self.emit({"event": {"type": "mac_network", **self.status()}})
        return self.status()

    def status(self):
        return dict(address=self.manager.local_address, nearby=self.stream.connected_peers(),
                    lan=self.lan, bluetooth=self.bluetooth)

    async def set_bluetooth(self, enable):
        if enable == self.bluetooth:
            return self.status()
        roles = [self.manager.ble, self.manager.ble_peripheral]
        if enable:
            try:
                for role in roles:
                    await asyncio.wait_for(role.start(), timeout=15)
            except Exception:
                await asyncio.gather(*(r.stop() for r in roles), return_exceptions=True)
                raise
        else:
            await asyncio.gather(*(r.stop() for r in roles))
        self.bluetooth = enable
        self.emit({"event": {"type": "mac_network", **self.status()}})
        return self.status()

    def asset(self, name, args):
        filename = args[0]
        if not isinstance(filename, str) or not ASSET.fullmatch(filename):
            raise ValueError("Bad asset key")
        path = self.assets / filename
        if name == "has":
            # Existence only, never the bytes: a reader still verifies on read.
            return path.is_file() and not path.is_symlink()
        if name == "remove":
            with contextlib.suppress(FileNotFoundError):
                path.unlink()
            return None
        if name == "read":
            if not path.exists():
                return None
            if path.is_symlink() or path.stat().st_size > MAX_BYTES:
                raise ValueError("Bad asset")
            data = path.read_bytes()
        else:
            data = decode(args[1])
        if self.data.attachment_hash(data) != filename[-64:]:
            raise ValueError("Incorrect asset hash")
        if name == "read":
            return base64.b64encode(data).decode("ascii")
        with tempfile.NamedTemporaryFile(dir=self.assets, delete=False) as tmp:
            tmp.write(data)
        os.replace(tmp.name, path)

    async def call(self, name, args):
        if name == "status":
            return self.status()
        if name == "device":
            return await asyncio.to_thread(mac_model)
        if name == "discover":
            return await self.discover()
        if name == "bluetooth":
            return await self.set_bluetooth(args[0])
        if name in ("read", "write", "has", "remove"):
            return self.asset(name, args)
        if name in GROUPS:
            return self.group(name, args)
        if name == "send":
            peer, text, ephemeral = args
            return self.protocol.send_message_rich(peer, text, SendMessageOptions(ephemeral=ephemeral))
        if name in LINKING:
            return getattr(self.protocol, LINKING[name])(*args)
        if name in ("mapSet", "listPush"):
            args[-1] = json.dumps(args[-1], allow_nan=False)
        if name in ("provideAttachment", "hash"):
            args[-1] = decode(args[-1])
        result = getattr(self.data, DOCUMENTS[name])(*args)
        if name in ("mapGet", "docJson") and result is not None:
            return json.loads(result)
        return result

    def group(self, name, args):
        if name == "createGroup":
            label = args[0]
            if not isinstance(label, str) or not 0 < len(label.strip()) <= 100:
                raise ValueError("Bad name")
            return self.protocol.create_group(label).group_id
        if name == "listGroups":
            return [g for g in self.protocol.list_groups() if GROUP.fullmatch(g)]
        if name == "connect":
            if not isinstance(args[0], str) or not PEER.fullmatch(args[0]):
                raise ValueError("Bad peer")
            self.protocol.establish_secure_session(args[0])
            return None
        space = args[0]
        if not isinstance(space, str) or not GROUP.fullmatch(space):
            raise ValueError("Bad group")
        if name == "groupInfo":
            info = self.protocol.get_group_info(space)
            if info is None or info.is_session:
                return None
            return dict(id=info.group_id, name=info.name, members=list(info.members))
        peer = args[1]
        if not isinstance(peer, str) or not PEER.fullmatch(peer):
            raise ValueError("Bad peer")
        return getattr(self.protocol, GROUPS[name])(space, peer)

    async def close(self):
        if hasattr(self, "data"):
            with contextlib.suppress(Exception):
                self.data.flush_all()
        await self.manager.close()


def mac_model():
    """This Mac's marketing name ("MacBook Air") and chip, for the Devices list."""
    def run(*cmd):
        try:
            return subprocess.run(cmd, capture_output=True, text=True, timeout=10).stdout
        except (OSError, subprocess.SubprocessError):
            return ""
    model, chip = "", ""
    try:
        hw = json.loads(run("system_profiler", "-json", "SPHardwareDataType"))["SPHardwareDataType"][0]
        model, chip = hw.get("machine_name", ""), hw.get("chip_type", "")
    except (ValueError, KeyError, IndexError, TypeError):
        pass
    model = model or run("sysctl", "-n", "hw.model").strip() or "Mac"
    if chip.startswith("Apple "):
        model += " (" + chip[6:] + ")"
    return dict(brand="Apple", model=model, kind="computer")


def emit(message):
    print(json.dumps(message, separators=(",", ":"), allow_nan=False), flush=True)


async def main():
    os.umask(0o077)
    # The first frame is from the native host only. The web view never sees the key.
    line = await asyncio.to_thread(sys.stdin.buffer.readline)
    config = json.loads(line)
    engine = Engine(Path(config["root"]), base64.b64decode(config["key"], validate=True), emit)
    del config, line
    try:
        await engine.start()
        while line := await asyncio.to_thread(sys.stdin.buffer.readline):
            request = json.loads(line)
            try:
                result = await engine.call(request["method"], request["args"])
                emit({"id": request["id"], "result": result})
            except Exception as exc:
                # Never echo a request, link code, file contents or a raw SDK error.
                emit({"id": request["id"], "error": type(exc).__name__})
    finally:
        await engine.close()


if __name__ == "__main__":
    asyncio.run(main())
