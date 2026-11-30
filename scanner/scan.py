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
MAX_CONCURRENCY = 256
MAX_PACKET_BYTES = 2 * 1024 * 1024
MAX_FAVICON_BYTES = 1_000_000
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

    players = status.get("players")
    if not isinstance(players, dict):
        players = {}

    record = {"ip": host}
    if port != DEFAULT_PORT:
        record["port"] = port
    if version_name:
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
    print(
        "%d of %d servers responded; wrote %s"
        % (len(results), total, args.output)
    )
    return 0 if results else 1


if __name__ == "__main__":
    sys.exit(main())
