#!/usr/bin/env python3
"""Scan Minecraft servers and rewrite data/servers.json.

The scanner speaks the Minecraft Server List Ping protocol (1.7+), reads each
server's status response, optionally probes the login handshake to tell
online-mode from offline-mode ("cracked") servers, and writes the snapshot in
the schema documented in README.md. It uses only the Python 3 standard library.

Examples:
    python3 scanner/scan.py --discover minecraft-java-servers
    python3 scanner/scan.py --seeds scanner/seeds.txt
    python3 scanner/scan.py --seed play.example.com --seed 198.51.100.10:25566
    python3 scanner/scan.py --discover minecraft-java-servers --rescan data/servers.json --timeout 8
    python3 scanner/scan.py --audit play.example.com --confirm-ownership

Seed files hold one address per line: ``host``, ``host:port``, or
``[ipv6]:port``. Blank lines and ``#`` comments are ignored.

If no server responds, the snapshot is left untouched so a failed scan cannot
blank the published index; pass ``--allow-empty`` to write an empty snapshot.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import socket
import struct
import sys
import tempfile
import zlib
from datetime import datetime, timezone

import discover

DEFAULT_PORT = 25565
DEFAULT_PROTOCOL = 767  # 1.21; only used for the status handshake
DEFAULT_OUTPUT = os.path.join("data", "servers.json")
DEFAULT_OUTPUT_DIR = "data"
DEFAULT_HISTORY_DIR = os.path.join("data", "history")
DEFAULT_HISTORY_KEEP = 30
MAX_CONCURRENCY = 256
MAX_PACKET_BYTES = 2 * 1024 * 1024
MAX_FAVICON_BYTES = 1_000_000
MAX_PLAYER_SAMPLE = 50
# Audit warns below this protocol level (765 is Minecraft 1.20.4).
DEFAULT_MIN_AUDIT_PROTOCOL = 765
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

# Chat colour names -> legacy colour codes.
CHAT_COLORS = {
    "black": "0",
    "dark_blue": "1",
    "dark_green": "2",
    "dark_aqua": "3",
    "dark_red": "4",
    "dark_purple": "5",
    "gold": "6",
    "gray": "7",
    "dark_gray": "8",
    "blue": "9",
    "green": "a",
    "aqua": "b",
    "red": "c",
    "light_purple": "d",
    "yellow": "e",
    "white": "f",
}

# Canonical software names, checked against version.name. Order matters:
# more specific names must come before names they contain ("NeoForge" before
# "Forge", "CraftBukkit" before "Bukkit", "Waterfall" before "Bukkit"...).
SOFTWARE_HINTS = [
    ("NeoForge", ("neoforge",)),
    ("Purpur", ("purpur",)),
    ("Pufferfish", ("pufferfish",)),
    ("Folia", ("folia",)),
    ("Paper", ("paper",)),
    ("Leaf", ("leaf",)),
    ("Spigot", ("spigot",)),
    ("CraftBukkit", ("craftbukkit",)),
    ("Arclight", ("arclight",)),
    ("Mohist", ("mohist",)),
    ("Magma", ("magma",)),
    ("Fabric", ("fabric",)),
    ("Quilt", ("quilt",)),
    ("Velocity", ("velocity",)),
    ("Waterfall", ("waterfall",)),
    ("BungeeCord", ("bungeecord",)),
    ("Bukkit", ("bukkit",)),
    ("Vanilla", ("vanilla",)),
    ("Forge", ("forge",)),
]


class McError(Exception):
    """A protocol-level failure while talking to one server."""


# ---------------------------------------------------------------------------
# Protocol primitives
# ---------------------------------------------------------------------------


def encode_varint(value):
    value &= 0xFFFFFFFF
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def encode_string(text):
    data = text.encode("utf-8")
    return encode_varint(len(data)) + data


def read_varint_from(data, pos):
    value = 0
    for i in range(5):
        if pos >= len(data):
            raise McError("truncated varint")
        byte = data[pos]
        pos += 1
        value |= (byte & 0x7F) << (7 * i)
        if not byte & 0x80:
            return value, pos
    raise McError("malformed varint")


class Reader:
    """Reads framed data from a socket, buffering whatever it over-reads."""

    def __init__(self, sock=None, initial=b""):
        self.sock = sock
        self.buf = bytearray(initial)

    def _fill(self, size):
        while len(self.buf) < size:
            if self.sock is None:
                raise McError("packet truncated")
            chunk = self.sock.recv(max(4096, size - len(self.buf)))
            if not chunk:
                raise McError("connection closed by server")
            self.buf.extend(chunk)

    def read_exact(self, size):
        self._fill(size)
        out = bytes(self.buf[:size])
        del self.buf[:size]
        return out

    def read_varint(self):
        value = 0
        for i in range(5):
            byte = self.read_exact(1)[0]
            value |= (byte & 0x7F) << (7 * i)
            if not byte & 0x80:
                return value
        raise McError("malformed varint")


def send_packet(sock, packet_id, payload=b""):
    body = encode_varint(packet_id) + payload
    sock.sendall(encode_varint(len(body)) + body)


def recv_frame(reader, compressed=False):
    """Read one packet, returning (packet_id, payload_bytes)."""
    length = reader.read_varint()
    if length <= 0 or length > MAX_PACKET_BYTES:
        raise McError("invalid packet length %d" % length)
    raw = reader.read_exact(length)
    if compressed:
        data_length, pos = read_varint_from(raw, 0)
        if data_length < 0 or data_length > MAX_PACKET_BYTES:
            raise McError("invalid compressed length %d" % data_length)
        if data_length == 0:
            body = raw[pos:]
        else:
            try:
                body = zlib.decompress(raw[pos:])
            except zlib.error as exc:
                raise McError("bad compressed packet: %s" % exc) from None
    else:
        body = raw
    packet_id, pos = read_varint_from(body, 0)
    return packet_id, body[pos:]


def handshake_data(host, port, protocol, next_state):
    return (
        encode_varint(protocol)
        + encode_string(host)
        + struct.pack(">H", port)
        + encode_varint(next_state)
    )


def read_chat_string(payload):
    """Read the JSON chat string at the start of a packet payload."""
    length, pos = read_varint_from(payload, 0)
    if length < 0 or length > MAX_PACKET_BYTES or pos + length > len(payload):
        raise McError("truncated chat string")
    text = payload[pos : pos + length].decode("utf-8", "replace")
    try:
        data = json.loads(text)
    except ValueError:
        return text
    return flatten_chat(data)


def fetch_status(host, port, protocol, timeout):
    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        reader = Reader(sock)
        send_packet(sock, 0x00, handshake_data(host, port, protocol, 1))
        send_packet(sock, 0x00)
        packet_id, payload = recv_frame(reader)

    if packet_id != 0x00:
        raise McError("unexpected status packet 0x%02x" % packet_id)
    length, pos = read_varint_from(payload, 0)
    if length < 0 or length > MAX_PACKET_BYTES or pos + length > len(payload):
        raise McError("truncated status response")
    text = payload[pos : pos + length].decode("utf-8", "replace")
    try:
        data = json.loads(text)
    except ValueError:
        raise McError("status response was not valid JSON") from None
    if not isinstance(data, dict):
        raise McError("status response was not a JSON object")
    return data


def login_start_data(protocol, name):
    data = encode_string(name)
    if 759 <= protocol <= 760:  # 1.19 - 1.19.2: name + "has signature data" flag
        data += b"\x00"
    elif protocol >= 761:  # 1.19.3+: name + player UUID
        data += b"\x00" * 16
    return data


def probe_login_mode(host, port, protocol, timeout, name):
    """Return ("online" | "offline" | "unknown", kick_reason_or_None).

    Online-mode servers answer Login Start with an Encryption Request; offline-
    mode servers answer with Login Success. A Disconnect packet (for example a
    whitelist or ban message) leaves the mode undetermined.
    """
    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        reader = Reader(sock)
        send_packet(sock, 0x00, handshake_data(host, port, protocol, 2))
        send_packet(sock, 0x00, login_start_data(protocol, name))

        compressed = False
        packet_id, payload = recv_frame(reader)
        for _ in range(6):
            if packet_id == 0x03:  # Set Compression
                threshold, _ = read_varint_from(payload, 0)
                compressed = threshold >= 0
                packet_id, payload = recv_frame(reader, compressed=compressed)
                continue
            if packet_id == 0x02:  # Login Success
                return "offline", None
            if packet_id == 0x01:  # Encryption Request
                return "online", None
            if packet_id == 0x00:  # Disconnect
                try:
                    return "unknown", read_chat_string(payload)
                except McError:
                    return "unknown", None
            raise McError("unexpected login packet 0x%02x" % packet_id)
        return "unknown", None


# ---------------------------------------------------------------------------
# Status parsing
# ---------------------------------------------------------------------------


def flatten_chat(node, inherited=None):
    """Flatten a JSON chat component tree into a legacy '§' formatted string.

    Every component is emitted after a reset plus its own colour and style, so
    nested ``extra`` parts keep their formatting without leaking it.
    """
    if node is None:
        return ""
    if isinstance(node, str):
        return node
    if isinstance(node, list):
        return "".join(flatten_chat(part, inherited) for part in node)
    if not isinstance(node, dict):
        return str(node)

    style = dict(inherited or {})
    color = node.get("color")
    if isinstance(color, str):
        key = color.strip().lower()
        if key in CHAT_COLORS:
            style["color"] = key
        elif re.fullmatch(r"#[0-9a-f]{6}", key):
            style["color"] = key
        elif key in ("reset", "none"):
            style = {}

    for flag in ("bold", "italic", "underlined", "strikethrough", "obfuscated"):
        value = node.get(flag)
        if isinstance(value, bool):
            if value:
                style[flag] = True
            else:
                style.pop(flag, None)

    text = node.get("text")
    if not isinstance(text, str):
        translate = node.get("translate")
        text = translate if isinstance(translate, str) else ""

    parts = ["\u00a7r", style_prefix(style), text]
    extra = node.get("extra")
    if isinstance(extra, (str, list, dict)):
        parts.append(flatten_chat(extra, style))
    return "".join(parts)


def style_prefix(style):
    codes = []
    color = style.get("color")
    if color:
        if color.startswith("#"):
            codes.append("\u00a7x" + "".join("\u00a7" + c for c in color[1:]))
        else:
            codes.append("\u00a7" + CHAT_COLORS[color])
    for flag, code in (
        ("obfuscated", "k"),
        ("bold", "l"),
        ("strikethrough", "m"),
        ("underlined", "n"),
        ("italic", "o"),
    ):
        if style.get(flag):
            codes.append("\u00a7" + code)
    return "".join(codes)


def flatten_motd(description):
    if description is None:
        return ""
    if isinstance(description, str):
        return description.strip("\x00")
    text = flatten_chat(description)
    if text.startswith("\u00a7r"):
        text = text[2:]
    return text


def clean_player_names(sample):
    """Names the server itself advertised in its status response.

    Only a current snapshot is kept: no history and no cross-server identity.
    """
    names = []
    if not isinstance(sample, list):
        return names
    for entry in sample:
        name = entry.get("name") if isinstance(entry, dict) else entry
        if not isinstance(name, str):
            continue
        name = " ".join(name.split())
        if not name or len(name) > 32 or name in names:
            continue
        names.append(name)
        if len(names) >= MAX_PLAYER_SAMPLE:
            break
    return names


def as_int(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and re.fullmatch(r"-?\d+", value.strip()):
        return int(value.strip())
    return None


def detect_software(status, version_name):
    name = (version_name or "").lower()

    modinfo = status.get("modinfo")
    if isinstance(modinfo, dict):
        kind = str(modinfo.get("type", "")).strip().upper()
        if kind in ("FML", "FML2", "NEOFORGE"):
            return "NeoForge" if "neoforge" in name else "Forge"

    if isinstance(status.get("forgeData"), dict):
        return "NeoForge" if "neoforge" in name else "Forge"

    for canonical, needles in SOFTWARE_HINTS:
        for needle in needles:
            if needle in name:
                return canonical
    return ""


def split_software_version(version_name):
    """Split a server's advertised version name into (software, clean version).

    ``Paper 1.21.4`` becomes ``("Paper", "1.21.4)``; a bare ``1.21.4`` becomes
    ``("", "1.21.4")``. Only a leading software token is split off, so server
    slogans in the version string (for example ``1.20.4 [Roguelite]``) are
    preserved as the version.
    """
    name = (version_name or "").strip()
    if not name:
        return "", ""
    core = name.strip("[]() ").strip()
    for canonical, needles in SOFTWARE_HINTS:
        for needle in needles:
            match = re.match(r"(?i)^" + re.escape(needle) + r"[\s\-:_/]+", core)
            if match:
                rest = core[match.end():].strip()
                return canonical, rest or name
    return "", name


def sanitize_favicon(value):
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if not value.startswith("data:image/png;base64,"):
        return ""
    if len(value) > MAX_FAVICON_BYTES:
        return ""
    return value


# ---------------------------------------------------------------------------
# Targets
# ---------------------------------------------------------------------------


def parse_target(raw):
    """Parse 'host', 'host:port' or '[ipv6]:port'; return (host, port) or None."""
    text = raw.strip()
    if not text or text.startswith("#"):
        return None
    text = re.split(r"\s+#", text, maxsplit=1)[0].strip()
    if not text:
        return None

    host = text
    port = DEFAULT_PORT
    if text.startswith("["):
        end = text.find("]")
        if end == -1:
            raise ValueError("unterminated IPv6 bracket")
        host = text[1:end]
        rest = text[end + 1 :]
        if rest.startswith(":"):
            port_text = rest[1:]
            if not port_text.isdigit():
                raise ValueError("port must be a number")
            port = int(port_text)
        elif rest:
            raise ValueError("unexpected text after ']'")
    elif text.count(":") == 1:
        host_part, port_part = text.rsplit(":", 1)
        if port_part.isdigit():
            host = host_part
            port = int(port_part)
        else:
            raise ValueError("port must be a number")

    host = host.strip()
    if not host:
        raise ValueError("missing host")
    if not 1 <= port <= 65535:
        raise ValueError("port must be between 1 and 65535")
    return host, port


def format_target(host, port):
    if ":" in host:
        host = "[%s]" % host
    return "%s:%d" % (host, port) if port != DEFAULT_PORT else host


def collect_targets(args):
    collected = []
    errors = []

    seed_paths = list(args.seeds or [])
    if not seed_paths and not args.seed and not args.rescan and not args.discover:
        default = os.path.join(SCRIPT_DIR, "seeds.txt")
        if os.path.exists(default):
            seed_paths.append(default)

    for path in seed_paths:
        try:
            with open(path, encoding="utf-8") as handle:
                lines = handle.read().splitlines()
        except OSError as exc:
            errors.append("%s: %s" % (path, exc))
            continue
        for lineno, line in enumerate(lines, 1):
            try:
                target = parse_target(line)
            except ValueError as exc:
                errors.append("%s:%d: %s" % (path, lineno, exc))
                continue
            if target:
                collected.append((target[0], target[1], {}))

    for raw in args.seed or []:
        try:
            target = parse_target(raw)
        except ValueError as exc:
            errors.append("--seed %r: %s" % (raw, exc))
            continue
        if target:
            collected.append((target[0], target[1], {}))

    budget = max(0, args.discover_limit)
    for source in args.discover or []:
        if budget <= 0:
            break
        try:
            addresses = discover.discover(source, budget, args.discover_timeout)
        except discover.DiscoveryError as exc:
            errors.append("discovery via %s: %s" % (source, exc))
            continue
        for address in addresses:
            collected.append(
                (
                    address.host,
                    address.port,
                    {"country": address.country, "software": address.software},
                )
            )
        budget -= len(addresses)
        if not args.quiet and addresses:
            print(
                "discovered %d address(es) via %s" % (len(addresses), source),
                file=sys.stderr,
            )
        if not addresses:
            errors.append("discovery via %s returned no addresses" % source)

    if args.rescan:
        try:
            with open(args.rescan, encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError) as exc:
            errors.append("%s: %s" % (args.rescan, exc))
            data = None
        servers = data.get("servers") if isinstance(data, dict) else data
        if isinstance(servers, list):
            for entry in servers:
                if not isinstance(entry, dict):
                    continue
                host = entry.get("ip")
                if not isinstance(host, str) or not host.strip():
                    continue
                port = as_int(entry.get("port")) or DEFAULT_PORT
                if 1 <= port <= 65535:
                    collected.append((host.strip(), port, {}))
        elif data is not None:
            errors.append("%s: no servers array" % args.rescan)

    merged = {}
    order = []
    for host, port, hints in collected:
        key = (host.lower(), port)
        if key not in merged:
            merged[key] = {"country": "", "software": ""}
            order.append((key, host, port))
        for field in ("country", "software"):
            value = (hints or {}).get(field)
            if value and not merged[key][field]:
                merged[key][field] = value

    targets = [(host, port, merged[key]) for key, host, port in order]
    return targets, errors


# ---------------------------------------------------------------------------
# Scanning
# ---------------------------------------------------------------------------


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def scan_target(host, port, args, scanned_at, hints=None):
    """Return (record, None) for a responsive server, else (None, error).

    ``hints`` may carry ``country``/``software`` values from a discovery
    source; they are used only where the live ping cannot determine the value.
    """
    try:
        status = fetch_status(host, port, args.protocol, args.timeout)
    except (OSError, McError, ValueError) as exc:
        return None, "%s: %s" % (format_target(host, port), exc)

    version = status.get("version")
    if not isinstance(version, dict):
        version = {}
    version_name = version.get("name")
    version_name = " ".join(version_name.split()) if isinstance(version_name, str) else ""
    hinted_software, clean_version = split_software_version(version_name)

    players = status.get("players")
    if not isinstance(players, dict):
        players = {}

    record = {"ip": host}
    if port != DEFAULT_PORT:
        record["port"] = port
    if clean_version:
        record["version"] = clean_version
    elif version_name:
        record["version"] = version_name

    motd = flatten_motd(status.get("description"))
    if motd:
        record["motd"] = motd

    online = as_int(players.get("online"))
    maximum = as_int(players.get("max"))
    if online is not None:
        record["players_online"] = online
    if maximum is not None:
        record["players_max"] = maximum
    sample = clean_player_names(players.get("sample"))
    if sample:
        record["players_sample"] = sample

    if not args.no_mode_detection:
        protocol = as_int(version.get("protocol"))
        if protocol is None or not 1 <= protocol <= 10000:
            protocol = args.protocol
        try:
            mode, _reason = probe_login_mode(
                host, port, protocol, args.timeout, args.probe_name
            )
        except (OSError, McError) as exc:
            mode = "unknown"
            if args.verbose:
                print(
                    "  login probe failed for %s: %s"
                    % (format_target(host, port), exc),
                    file=sys.stderr,
                )
        if mode == "online":
            record["cracked"] = False
        elif mode == "offline":
            record["cracked"] = True

    software = detect_software(status, version_name)
    if not software and hinted_software:
        software = hinted_software
    if not software and hints:
        software = hints.get("software") or ""
    if software:
        record["software"] = software

    country = (hints or {}).get("country") or ""
    if country:
        record["country"] = country

    favicon = sanitize_favicon(status.get("favicon"))
    if favicon:
        record["favicon"] = favicon

    record["last_seen"] = scanned_at
    return record, None


def sort_results(records):
    def key(record):
        online = record.get("players_online")
        return (
            online is None,
            -(online if online is not None else 0),
            record.get("ip", ""),
            record.get("port", DEFAULT_PORT),
        )

    return sorted(records, key=key)


def write_json(path, payload):
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=".servers-", suffix=".json", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, ensure_ascii=False)
            handle.write("\n")
        os.chmod(temp_path, 0o644)
        os.replace(temp_path, path)
    except BaseException:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


def confirm_ownership(count, assume_yes, stream, out):
    """Confirm the operator owns the servers they asked to audit."""
    if assume_yes:
        return True
    if not getattr(stream, "isatty", lambda: False)():
        return False
    out.write(
        "Audit mode reports on servers you own and must not be pointed at "
        "anyone else's.\n"
    )
    out.write("Type 'yes' to confirm ownership of %d server(s): " % count)
    out.flush()
    answer = stream.readline().strip().lower()
    return answer in ("yes", "y")


def audit_target(host, port, args):
    """Collect status and weak-setting findings for one owned server."""
    result = {
        "target": format_target(host, port),
        "reachable": False,
        "error": "",
        "version": "",
        "protocol": None,
        "players_online": None,
        "players_max": None,
        "software": "",
        "mode": "unknown",
        "reason": "",
        "whitelist": None,
        "issues": [],
    }

    try:
        status = fetch_status(host, port, args.protocol, args.timeout)
    except (OSError, McError, ValueError) as exc:
        result["error"] = str(exc)
        return result

    result["reachable"] = True

    version = status.get("version")
    if not isinstance(version, dict):
        version = {}
    version_name = version.get("name")
    if isinstance(version_name, str):
        result["version"] = " ".join(version_name.split())
    protocol = as_int(version.get("protocol"))
    result["protocol"] = protocol

    players = status.get("players")
    if not isinstance(players, dict):
        players = {}
    result["players_online"] = as_int(players.get("online"))
    result["players_max"] = as_int(players.get("max"))
    result["software"] = detect_software(status, result["version"])

    probe_protocol = protocol if protocol and 1 <= protocol <= 10000 else args.protocol
    try:
        mode, reason = probe_login_mode(
            host, port, probe_protocol, args.timeout, args.probe_name
        )
    except (OSError, McError):
        mode, reason = "unknown", None
    result["mode"] = mode
    result["reason"] = reason or ""

    whitelist = None
    if mode == "offline":
        # The login probe reached the server, so no whitelist stopped it.
        whitelist = False
    elif mode == "unknown" and reason and re.search(
        r"white[\s-]?list", reason, re.IGNORECASE
    ):
        whitelist = True
    result["whitelist"] = whitelist

    if mode == "offline":
        result["issues"].append(
            (
                "offline-mode",
                "logins are accepted without Mojang authentication "
                "(offline/cracked mode); anyone can join under any name",
            )
        )
    if whitelist is False:
        result["issues"].append(
            ("no-whitelist", "the login probe reached the server without a whitelist check")
        )
    if protocol is not None and protocol < args.min_protocol:
        result["issues"].append(
            (
                "old-version",
                "protocol %d is older than the audit minimum of %d"
                % (protocol, args.min_protocol),
            )
        )
    return result


def format_audit_report(result):
    lines = ["Audit: %s" % result["target"]]
    if not result["reachable"]:
        lines.append("  ERROR: no response (%s)" % result["error"])
        return "\n".join(lines)

    protocol = result["protocol"]
    lines.append(
        "  version: %s (protocol %s)"
        % (result["version"] or "unknown", protocol if protocol is not None else "unknown")
    )
    if result["software"]:
        lines.append("  software: %s" % result["software"])
    if result["players_online"] is not None or result["players_max"] is not None:
        lines.append(
            "  players: %s / %s"
            % (
                "?" if result["players_online"] is None else result["players_online"],
                "?" if result["players_max"] is None else result["players_max"],
            )
        )

    mode_text = {
        "offline": "offline (no Mojang authentication)",
        "online": "online (Mojang authentication)",
        "unknown": "unknown (login probe was inconclusive)",
    }.get(result["mode"], "unknown")
    lines.append("  mode: %s" % mode_text)

    whitelist = result["whitelist"]
    if whitelist is True:
        lines.append("  whitelist: enabled (login was refused with a whitelist message)")
    elif whitelist is False:
        lines.append("  whitelist: not enforced (login probe reached the server)")
    else:
        lines.append(
            "  whitelist: undetermined before authentication; check server.properties"
        )

    if result["issues"]:
        lines.append("  warnings:")
        for code, detail in result["issues"]:
            lines.append("    - %s: %s" % (code, detail))
    else:
        lines.append("  no weak settings detected")
    return "\n".join(lines)


def run_audit(args):
    targets = []
    seen = set()
    for raw in args.audit or []:
        try:
            target = parse_target(raw)
        except ValueError as exc:
            print("error: --audit %r: %s" % (raw, exc), file=sys.stderr)
            return 2
        if not target:
            continue
        key = (target[0].lower(), target[1])
        if key in seen:
            continue
        seen.add(key)
        targets.append(target)

    if not targets:
        print("error: --audit needs at least one HOST[:PORT]", file=sys.stderr)
        return 2

    if not confirm_ownership(
        len(targets), args.confirm_ownership, sys.stdin, sys.stderr
    ):
        print(
            "error: audit mode requires ownership confirmation; pass "
            "--confirm-ownership (or answer the prompt in a terminal)",
            file=sys.stderr,
        )
        return 2

    results = [audit_target(host, port, args) for host, port in targets]
    for result in results:
        print(format_audit_report(result))
        print()

    issues = sum(len(result["issues"]) for result in results)
    unreachable = sum(1 for result in results if not result["reachable"])
    summary = "Audited %d server(s): %d warning(s)" % (len(results), issues)
    if unreachable:
        summary += ", %d unreachable" % unreachable
    print(summary)
    return 0 if issues == 0 and unreachable == 0 else 1


def build_parser():
    parser = argparse.ArgumentParser(
        prog="scan.py",
        description="Ping Minecraft servers and rewrite data/servers.json.",
        epilog=(
            "Seed files contain one address per line: host, host:port, or "
            "[ipv6]:port. Blank lines and # comments are ignored. Servers that "
            "do not answer a status ping are dropped from the snapshot."
        ),
    )
    parser.add_argument(
        "--seeds",
        action="append",
        metavar="PATH",
        help="seed file to read (repeatable; defaults to scanner/seeds.txt)",
    )
    parser.add_argument(
        "--seed",
        action="append",
        metavar="HOST[:PORT]",
        help="single address to scan (repeatable)",
    )
    parser.add_argument(
        "--rescan",
        metavar="PATH",
        help="read addresses from an existing JSON snapshot before scanning",
    )
    parser.add_argument(
        "--discover",
        action="append",
        metavar="SOURCE",
        help=(
            "discover addresses from a public source (available: %s; "
            "repeatable)" % ", ".join(discover.SOURCES)
        ),
    )
    parser.add_argument(
        "--discover-limit",
        type=int,
        default=500,
        metavar="N",
        help="maximum addresses to take from discovery (default: %(default)s)",
    )
    parser.add_argument(
        "--discover-timeout",
        type=float,
        default=20.0,
        metavar="SECONDS",
        help="timeout for discovery requests (default: %(default)s)",
    )
    parser.add_argument(
        "--output",
        default=DEFAULT_OUTPUT,
        metavar="PATH",
        help="snapshot to write (default: %(default)s)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=5.0,
        metavar="SECONDS",
        help="connect/read timeout per attempt (default: %(default)s)",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=32,
        metavar="N",
        help="parallel scans (default: %(default)s, max: " + str(MAX_CONCURRENCY) + ")",
    )
    parser.add_argument(
        "--protocol",
        type=int,
        default=DEFAULT_PROTOCOL,
        metavar="N",
        help="protocol version used for the status handshake (default: %(default)s)",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=0,
        metavar="N",
        help="stop after N addresses (default: no limit)",
    )
    parser.add_argument(
        "--allow-empty",
        action="store_true",
        help="write the snapshot even when no server responded",
    )
    parser.add_argument(
        "--history",
        metavar="DIR",
        default=None,
        help=(
            "also write a dated snapshot copy to DIR (default: %s) to keep a "
            "scan history; off by default" % DEFAULT_HISTORY_DIR
        ),
    )
    parser.add_argument(
        "--history-keep",
        type=int,
        default=DEFAULT_HISTORY_KEEP,
        metavar="N",
        help="maximum number of history snapshots to keep (default: %(default)s)",
    )
    parser.add_argument(
        "--audit",
        action="append",
        metavar="HOST[:PORT]",
        help=(
            "audit a server you own and report weak settings (repeatable; "
            "requires ownership confirmation)"
        ),
    )
    parser.add_argument(
        "--confirm-ownership",
        action="store_true",
        help="confirm you own the audited servers (non-interactive)",
    )
    parser.add_argument(
        "--min-protocol",
        type=int,
        default=DEFAULT_MIN_AUDIT_PROTOCOL,
        metavar="N",
        help="audit warns below this protocol level (default: %(default)s)",
    )
    parser.add_argument(
        "--no-mode-detection",
        action="store_true",
        help="skip the login probe, so cracked/online-mode is left unknown",
    )
    parser.add_argument(
        "--probe-name",
        default="MineScanProbe",
        metavar="NAME",
        help="username sent by the login probe (default: %(default)s)",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="print per-server probe failures",
    )
    parser.add_argument(
        "--quiet",
        action="store_true",
        help="only print the final summary",
    )
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)

    if not 1 <= args.concurrency <= MAX_CONCURRENCY:
        parser.error("--concurrency must be between 1 and %d" % MAX_CONCURRENCY)
    if args.timeout <= 0:
        parser.error("--timeout must be greater than zero")
    if args.limit < 0:
        parser.error("--limit cannot be negative")
    if args.discover_limit < 0:
        parser.error("--discover-limit cannot be negative")
    if args.discover_timeout <= 0:
        parser.error("--discover-timeout must be greater than zero")
    if not 1 <= args.protocol <= 10000:
        parser.error("--protocol is out of range")
    if not 1 <= args.min_protocol <= 10000:
        parser.error("--min-protocol is out of range")
    if args.audit and (
        args.discover or args.rescan or args.seed or args.seeds or args.allow_empty
    ):
        parser.error(
            "--audit cannot be combined with --discover, --rescan, --seed, "
            "--seeds or --allow-empty; name the servers you own"
        )
    if args.audit:
        return run_audit(args)

    targets, errors = collect_targets(args)
    for message in errors:
        print("warning: %s" % message, file=sys.stderr)

    if args.limit:
        targets = targets[: args.limit]

    if not targets:
        print(
            "error: no addresses to scan; pass --discover \n"
            "minecraft-java-servers, add addresses to scanner/seeds.txt, or use "
            "--seed HOST[:PORT]",
            file=sys.stderr,
        )
        return 2

    scanned_at = utc_now()
    total = len(targets)
    results = []
    failures = []
    completed = 0

    with concurrent.futures.ThreadPoolExecutor(
        max_workers=min(args.concurrency, MAX_CONCURRENCY)
    ) as pool:
        futures = [
            pool.submit(scan_target, host, port, args, scanned_at, hints)
            for host, port, hints in targets
        ]
        for future in concurrent.futures.as_completed(futures):
            record, error = future.result()
            completed += 1
            if record is not None:
                results.append(record)
            else:
                failures.append(error)
            if not args.quiet and (completed % 25 == 0 or completed == total):
                print(
                    "scanned %d/%d (%d up, %d down)"
                    % (completed, total, len(results), len(failures)),
                    file=sys.stderr,
                    flush=True,
                )

    payload = {"generated_at": scanned_at, "servers": sort_results(results)}

    if not args.quiet:
        shown = failures if args.verbose else failures[:10]
        for error in shown:
            print("down: %s" % error, file=sys.stderr)
        if not args.verbose and len(failures) > 10:
            print(
                "down: … %d more (use --verbose to list all)"
                % (len(failures) - 10),
                file=sys.stderr,
            )

    if not results and not args.allow_empty:
        print(
            "error: no servers responded; refusing to write an empty snapshot to %s "
            "(pass --allow-empty to write it anyway)" % args.output,
            file=sys.stderr,
        )
        return 1

    write_json(args.output, payload)

    if args.history:
        keep = max(0, args.history_keep)
        os.makedirs(args.history, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        history_path = os.path.join(args.history, "servers-%s.json" % stamp)
        write_json(history_path, payload)
        if keep > 0:
            snaps = sorted(
                (
                    os.path.join(args.history, name)
                    for name in os.listdir(args.history)
                    if name.startswith("servers-") and name.endswith(".json")
                ),
                key=os.path.getmtime,
            )
            for old in snaps[:-keep]:
                try:
                    os.unlink(old)
                except OSError:
                    pass

        # Rebuild the history index so the history page can list snapshots.
        try:
            snaps = sorted(
                (
                    os.path.join(args.history, name)
                    for name in os.listdir(args.history)
                    if name.startswith("servers-") and name.endswith(".json")
                ),
                key=os.path.getmtime,
            )
            index = []
            for path in snaps:
                try:
                    with open(path, encoding="utf-8") as handle:
                        snap = json.load(handle)
                except (OSError, ValueError):
                    continue
                servers = snap.get("servers") if isinstance(snap, dict) else snap
                servers = servers or []
                online = sum((server or {}).get("players_online") or 0 for server in servers)
                index.append(
                    {
                        "file": os.path.basename(path),
                        "generated_at": snap.get("generated_at") if isinstance(snap, dict) else None,
                        "servers": len(servers),
                        "players_online": online,
                    }
                )
            index.sort(
                key=lambda item: item.get("generated_at") or "", reverse=True
            )
            write_json(os.path.join(args.history, "index.json"), {"snapshots": index})
        except OSError:
            pass
        print("also wrote %s" % history_path)

    print(
        "%d of %d servers responded; wrote %s"
        % (len(results), total, args.output)
    )
    return 0 if results else 1


if __name__ == "__main__":
    sys.exit(main())
