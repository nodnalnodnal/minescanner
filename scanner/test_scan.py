#!/usr/bin/env python3
"""Protocol tests for scanner/scan.py.

Starts throwaway mock Minecraft servers on loopback and checks the parts that
are easy to break: status framing, compressed login frames, online/offline
detection, kicks, chat-component flattening, target parsing, and the guard that
keeps a zero-result scan from blanking data/servers.json.

Run from the repository root:

    python3 -m unittest discover -s scanner
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import socket
import sys
import tempfile
import threading
import unittest
import zlib
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import scan  # noqa: E402

OFFLINE_STATUS = {
    "version": {"name": "Paper 1.21.4", "protocol": 767},
    "players": {
        "online": 5,
        "max": 20,
        "sample": [
            {"id": "uuid", "name": "Alice"},
            {"name": "Bob"},
            {"name": "Alice"},
            {"name": "   "},
            "Carol",
        ],
    },
    "description": {
        "text": "Hello",
        "color": "#33ff66",
        "extra": [{"text": " world", "bold": True, "color": "gold"}],
    },
    "favicon": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
}

ONLINE_STATUS = {
    "version": {"name": "1.21.4", "protocol": 767},
    "players": {"online": 0, "max": 100},
    "description": "plain online motd",
}

KICK_STATUS = {
    "version": {"name": "1.21.4", "protocol": 767},
    "players": {"online": 0, "max": 100},
    "description": "kick test",
}


# ---------------------------------------------------------------------------
# Mock server
# ---------------------------------------------------------------------------


def frame(packet_id, payload=b"", threshold=None):
    body = scan.encode_varint(packet_id) + payload
    if threshold is None:
        return scan.encode_varint(len(body)) + body
    if len(body) >= threshold:
        data = scan.encode_varint(len(body)) + zlib.compress(body)
    else:
        data = scan.encode_varint(0) + body
    return scan.encode_varint(len(data)) + data


def read_exact(conn, size):
    buf = b""
    while len(buf) < size:
        chunk = conn.recv(size - len(buf))
        if not chunk:
            raise EOFError("connection closed")
        buf += chunk
    return buf


def read_varint(conn):
    value = 0
    for i in range(5):
        byte = read_exact(conn, 1)[0]
        value |= (byte & 0x7F) << (7 * i)
        if not byte & 0x80:
            return value
    raise ValueError("malformed varint")


def read_packet(conn):
    length = read_varint(conn)
    data = read_exact(conn, length)
    packet_id, pos = scan.read_varint_from(data, 0)
    return packet_id, data[pos:]


def parse_handshake(payload):
    _protocol, pos = scan.read_varint_from(payload, 0)
    name_length, pos = scan.read_varint_from(payload, pos)
    host = payload[pos : pos + name_length].decode("utf-8")
    pos += name_length + 2  # host string + uint16 port
    state, pos = scan.read_varint_from(payload, pos)
    return host, state


class MockMinecraftServer:
    """A single-purpose Server List Ping / login endpoint on 127.0.0.1."""

    def __init__(self, mode):
        self.mode = mode
        self.status = {
            "offline": OFFLINE_STATUS,
            "online": ONLINE_STATUS,
            "kick": KICK_STATUS,
        }[mode]
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.sock.settimeout(0.2)
        self.port = self.sock.getsockname()[1]
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        self.close()

    def close(self):
        self._stop.set()
        self._thread.join(timeout=2)
        try:
            self.sock.close()
        except OSError:
            pass

    def _serve(self):
        while not self._stop.is_set():
            try:
                conn, _addr = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn):
        try:
            with conn:
                conn.settimeout(5)
                packet_id, payload = read_packet(conn)
                if packet_id != 0x00:
                    return
                _host, state = parse_handshake(payload)
                if state == 1:
                    read_packet(conn)  # status request
                    body = scan.encode_string(json.dumps(self.status))
                    conn.sendall(frame(0x00, body))
                elif state == 2:
                    read_packet(conn)  # login start
                    if self.mode == "offline":
                        conn.sendall(frame(0x03, scan.encode_varint(8)))
                        conn.sendall(
                            frame(
                                0x02,
                                b"\x00" * 16 + scan.encode_string("MineScanProbe"),
                                threshold=8,
                            )
                        )
                    elif self.mode == "online":
                        conn.sendall(
                            frame(
                                0x01,
                                scan.encode_string("")
                                + scan.encode_varint(0)
                                + scan.encode_varint(4)
                                + b"tokn",
                            )
                        )
                    else:
                        reason = json.dumps({"text": "You are not whitelisted"})
                        conn.sendall(frame(0x00, scan.encode_string(reason)))
        except (OSError, EOFError, ValueError):
            pass


def closed_port():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def quiet_main(argv):
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(
        io.StringIO()
    ):
        return scan.main(argv)


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


class StatusAndModeTests(unittest.TestCase):
    def scan_args(self, *extra):
        return scan.build_parser().parse_args(
            ["--seed", "127.0.0.1:1", "--timeout", "3", *extra]
        )

    def test_offline_server(self):
        with MockMinecraftServer("offline") as mock:
            record, error = scan.scan_target(
                "127.0.0.1", mock.port, self.scan_args(), scan.utc_now()
            )

        self.assertIsNone(error)
        self.assertIsNotNone(record)
        self.assertEqual(record["ip"], "127.0.0.1")
        self.assertEqual(record["port"], mock.port)
        self.assertEqual(record["version"], "Paper 1.21.4")
        self.assertEqual(record["players_online"], 5)
        self.assertEqual(record["players_max"], 20)
        self.assertEqual(record["players_sample"], ["Alice", "Bob", "Carol"])
        self.assertIs(record["cracked"], True)
        self.assertEqual(record["software"], "Paper")
        self.assertTrue(record["favicon"].startswith("data:image/png;base64,"))
        self.assertTrue(record["last_seen"].endswith("Z"))
        motd = record["motd"]
        self.assertIn("\u00a7x\u00a73\u00a73\u00a7f\u00a7f\u00a76\u00a76", motd)
        self.assertIn("Hello", motd)
        self.assertIn("\u00a7l world", motd)

    def test_online_server(self):
        with MockMinecraftServer("online") as mock:
            record, error = scan.scan_target(
                "127.0.0.1", mock.port, self.scan_args(), scan.utc_now()
            )

        self.assertIsNone(error)
        self.assertIs(record["cracked"], False)
        self.assertNotIn("software", record)
        self.assertEqual(record["motd"], "plain online motd")

    def test_kicked_login_leaves_mode_unknown(self):
        with MockMinecraftServer("kick") as mock:
            record, error = scan.scan_target(
                "127.0.0.1", mock.port, self.scan_args(), scan.utc_now()
            )

        self.assertIsNone(error)
        self.assertNotIn("cracked", record)
        self.assertEqual(record["motd"], "kick test")

    def test_mode_detection_can_be_disabled(self):
        with MockMinecraftServer("offline") as mock:
            record, _error = scan.scan_target(
                "127.0.0.1",
                mock.port,
                self.scan_args("--no-mode-detection"),
                scan.utc_now(),
            )

        self.assertNotIn("cracked", record)

    def test_unresponsive_server(self):
        record, error = scan.scan_target(
            "127.0.0.1", closed_port(), self.scan_args(), scan.utc_now()
        )

        self.assertIsNone(record)
        self.assertIn("127.0.0.1", error)

    def test_discovery_hints_fill_country_and_software(self):
        with MockMinecraftServer("online") as mock_server:
            record, _error = scan.scan_target(
                "127.0.0.1",
                mock_server.port,
                self.scan_args(),
                scan.utc_now(),
                {"country": "US", "software": "Fabric"},
            )

        self.assertEqual(record["country"], "US")
        self.assertEqual(record["software"], "Fabric")

    def test_ping_software_beats_hint(self):
        with MockMinecraftServer("offline") as mock_server:
            record, _error = scan.scan_target(
                "127.0.0.1",
                mock_server.port,
                self.scan_args(),
                scan.utc_now(),
                {"software": "Fabric"},
            )

        self.assertEqual(record["software"], "Paper")


class ChatAndTargetTests(unittest.TestCase):
    def test_chat_component_flattening(self):
        text = scan.flatten_chat(
            {
                "text": "A",
                "color": "red",
                "extra": [{"text": "B", "bold": True}],
            }
        )
        self.assertIn("\u00a7cA", text)
        self.assertIn("\u00a7lB", text)

    def test_hex_colour_flattening(self):
        text = scan.flatten_chat({"text": "hi", "color": "#0A1B2C"})
        self.assertIn("\u00a7x\u00a70\u00a7a\u00a71\u00a7b\u00a72\u00a7c", text)

    def test_plain_description_is_kept(self):
        self.assertEqual(scan.flatten_motd("plain"), "plain")
        self.assertEqual(scan.flatten_motd(None), "")

    def test_parse_target_forms(self):
        self.assertEqual(scan.parse_target("play.example.com"), ("play.example.com", 25565))
        self.assertEqual(
            scan.parse_target("play.example.com:25566"), ("play.example.com", 25566)
        )
        self.assertEqual(
            scan.parse_target("[2001:db8::1]:25570"), ("2001:db8::1", 25570)
        )
        self.assertEqual(scan.parse_target("2001:db8::1"), ("2001:db8::1", 25565))
        self.assertEqual(scan.parse_target("  host:25565  # note"), ("host", 25565))
        self.assertIsNone(scan.parse_target("# comment"))
        self.assertIsNone(scan.parse_target("   "))

    def test_parse_target_rejects_bad_port(self):
        with self.assertRaises(ValueError):
            scan.parse_target("host:notaport")
        with self.assertRaises(ValueError):
            scan.parse_target("host:70000")


class EmptyScanGuardTests(unittest.TestCase):
    def test_zero_results_leave_existing_snapshot_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = os.path.join(tmp, "servers.json")
            original = '{\n  "servers": [\n    {"ip": "keep.me"}\n  ]\n}\n'
            with open(output, "w", encoding="utf-8") as handle:
                handle.write(original)

            code = quiet_main(
                [
                    "--seed",
                    "127.0.0.1:%d" % closed_port(),
                    "--output",
                    output,
                    "--timeout",
                    "1",
                    "--no-mode-detection",
                    "--quiet",
                ]
            )

            self.assertEqual(code, 1)
            with open(output, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), original)

    def test_allow_empty_writes_empty_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = os.path.join(tmp, "servers.json")

            code = quiet_main(
                [
                    "--seed",
                    "127.0.0.1:%d" % closed_port(),
                    "--output",
                    output,
                    "--timeout",
                    "1",
                    "--no-mode-detection",
                    "--allow-empty",
                    "--quiet",
                ]
            )

            self.assertEqual(code, 1)
            self.assertTrue(os.path.exists(output))
            with open(output, encoding="utf-8") as handle:
                payload = json.load(handle)
            self.assertEqual(payload["servers"], [])
            self.assertTrue(payload["generated_at"].endswith("Z"))
            self.assertNotIn("example", payload)

    def test_successful_scan_writes_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp, MockMinecraftServer("offline") as mock:
            output = os.path.join(tmp, "servers.json")
            code = quiet_main(
                [
                    "--seed",
                    "127.0.0.1:%d" % mock.port,
                    "--output",
                    output,
                    "--timeout",
                    "3",
                    "--quiet",
                ]
            )

            self.assertEqual(code, 0)
            with open(output, encoding="utf-8") as handle:
                payload = json.load(handle)
            self.assertEqual(len(payload["servers"]), 1)
            self.assertIs(payload["servers"][0]["cracked"], True)


class DiscoveryMergeTests(unittest.TestCase):
    def test_dedupes_and_keeps_hints(self):
        args = scan.build_parser().parse_args(
            [
                "--seed",
                "a.example.com:25565",
                "--discover",
                "fake",
                "--discover-limit",
                "5",
                "--quiet",
            ]
        )
        fake = [
            scan.discover.Address("a.example.com", 25565, "US", "Paper"),
            scan.discover.Address("b.example.com", 25566, "DE", "Fabric"),
        ]
        with mock.patch.object(scan.discover, "discover", return_value=fake):
            targets, errors = scan.collect_targets(args)

        self.assertEqual(errors, [])
        self.assertEqual(len(targets), 2)
        merged = {(host, port): hints for host, port, hints in targets}
        self.assertEqual(merged[("a.example.com", 25565)]["country"], "US")
        self.assertEqual(merged[("a.example.com", 25565)]["software"], "Paper")
        self.assertEqual(merged[("b.example.com", 25566)]["software"], "Fabric")


class _TtyStringIO(io.StringIO):
    def isatty(self):
        return True


class AuditTests(unittest.TestCase):
    def run_audit(self, *argv):
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = scan.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_offline_server_reports_weak_settings(self):
        with MockMinecraftServer("offline") as server:
            code, text, _err = self.run_audit(
                "--audit",
                "127.0.0.1:%d" % server.port,
                "--confirm-ownership",
                "--timeout",
                "3",
            )

        self.assertEqual(code, 1)
        self.assertIn("mode: offline", text)
        self.assertIn("whitelist: not enforced", text)
        self.assertIn("offline-mode", text)
        self.assertIn("no-whitelist", text)
        self.assertIn("Paper", text)

    def test_whitelist_refusal_is_not_flagged(self):
        with MockMinecraftServer("kick") as server:
            code, text, _err = self.run_audit(
                "--audit",
                "127.0.0.1:%d" % server.port,
                "--confirm-ownership",
                "--timeout",
                "3",
            )

        self.assertEqual(code, 0)
        self.assertIn("whitelist: enabled", text)
        self.assertNotIn("no-whitelist", text)
        self.assertIn("no weak settings detected", text)

    def test_online_mode_is_not_flagged_as_offline(self):
        with MockMinecraftServer("online") as server:
            code, text, _err = self.run_audit(
                "--audit",
                "127.0.0.1:%d" % server.port,
                "--confirm-ownership",
                "--timeout",
                "3",
            )

        self.assertEqual(code, 0)
        self.assertIn("mode: online", text)
        self.assertIn("undetermined", text)

    def test_old_version_warns(self):
        with MockMinecraftServer("kick") as server:
            code, text, _err = self.run_audit(
                "--audit",
                "127.0.0.1:%d" % server.port,
                "--confirm-ownership",
                "--timeout",
                "3",
                "--min-protocol",
                "800",
            )

        self.assertEqual(code, 1)
        self.assertIn("old-version", text)

    def test_requires_confirmation(self):
        with mock.patch("sys.stdin", io.StringIO()):
            code, _text, err = self.run_audit("--audit", "127.0.0.1:1", "--timeout", "1")

        self.assertEqual(code, 2)
        self.assertIn("ownership confirmation", err)

    def test_confirmation_prompt(self):
        sink = io.StringIO()
        self.assertTrue(scan.confirm_ownership(1, False, _TtyStringIO("yes\n"), sink))
        self.assertFalse(scan.confirm_ownership(1, False, _TtyStringIO("no\n"), sink))
        self.assertFalse(scan.confirm_ownership(1, False, io.StringIO("yes\n"), sink))
        self.assertTrue(scan.confirm_ownership(1, True, io.StringIO(""), sink))

    def test_rejects_discovery_together(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                scan.main(
                    [
                        "--audit",
                        "127.0.0.1:1",
                        "--confirm-ownership",
                        "--discover",
                        "minecraft-java-servers",
                    ]
                )
        self.assertEqual(caught.exception.code, 2)

    def test_unreachable_target_fails_audit(self):
        code, text, _err = self.run_audit(
            "--audit",
            "127.0.0.1:%d" % closed_port(),
            "--confirm-ownership",
            "--timeout",
            "1",
        )

        self.assertEqual(code, 1)
        self.assertIn("ERROR: no response", text)

    def test_audit_never_writes_a_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp, MockMinecraftServer("offline") as server:
            output = os.path.join(tmp, "servers.json")
            code, _text, _err = self.run_audit(
                "--audit",
                "127.0.0.1:%d" % server.port,
                "--confirm-ownership",
                "--timeout",
                "3",
                "--output",
                output,
            )

            self.assertEqual(code, 1)
            self.assertFalse(os.path.exists(output))


if __name__ == "__main__":
    unittest.main()
