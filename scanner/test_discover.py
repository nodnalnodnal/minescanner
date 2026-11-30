#!/usr/bin/env python3
"""Tests for scanner/discover.py against a local fake catalogue.

Run from the repository root:

    python3 -m unittest discover -s scanner
"""

from __future__ import annotations

import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import discover  # noqa: E402


class _Handler(BaseHTTPRequestHandler):
    pages = {}
    status_override = None
    raw_body = None
    retry_once = False
    requests = []

    def do_GET(self):
        type(self).requests.append(self.path)

        if type(self).retry_once:
            type(self).retry_once = False
            self.send_response(429)
            self.send_header("Retry-After", "0")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if type(self).status_override is not None:
            self.send_response(type(self).status_override)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        if type(self).raw_body is not None:
            body = type(self).raw_body
        else:
            query = parse_qs(urlparse(self.path).query)
            page = int(query.get("page", ["1"])[0])
            body = json.dumps(
                type(self).pages.get(
                    page, {"data": [], "meta": {"total_pages": 1}}
                )
            ).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


PAGE_ONE = {
    "data": [
        {"host": "a.example.com", "port": 25565, "country": "us", "software": None},
        {"host": "b.example.com", "port": 25566, "country": None, "software": "Paper"},
    ],
    "meta": {"page": 1, "total_pages": 2},
}

PAGE_TWO = {
    "data": [
        {"host": "a.example.com", "port": 25565},
        {"host": "   ", "port": 25565},
        {"host": "c.example.com", "port": "25567", "software": "unknown"},
        {"host": "d.example.com", "port": 70000},
    ],
    "meta": {"page": 2, "total_pages": 2},
}


class DiscoveryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.base_url = "http://127.0.0.1:%d/api/v1/servers" % cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def setUp(self):
        _Handler.pages = {1: PAGE_ONE, 2: PAGE_TWO}
        _Handler.status_override = None
        _Handler.raw_body = None
        _Handler.retry_once = False
        _Handler.requests = []

    def test_pages_and_parses_rows(self):
        addresses = discover.minecraft_java_servers(
            10, timeout=3, base_url=self.base_url
        )
        self.assertEqual(
            [(a.host, a.port) for a in addresses],
            [
                ("a.example.com", 25565),
                ("b.example.com", 25566),
                ("c.example.com", 25567),
            ],
        )
        self.assertEqual(addresses[0].country, "US")
        self.assertEqual(addresses[1].software, "Paper")
        self.assertEqual(addresses[2].software, "")
        self.assertEqual(len(_Handler.requests), 2)

    def test_limit_stops_after_first_page(self):
        addresses = discover.minecraft_java_servers(
            2, timeout=3, base_url=self.base_url
        )
        self.assertEqual(len(addresses), 2)
        self.assertEqual(len(_Handler.requests), 1)
        query = parse_qs(urlparse(_Handler.requests[0]).query)
        self.assertEqual(query["per_page"], ["2"])

    def test_retries_rate_limit(self):
        _Handler.retry_once = True
        addresses = discover.minecraft_java_servers(
            2, timeout=3, base_url=self.base_url
        )
        self.assertEqual(len(addresses), 2)

    def test_invalid_json(self):
        _Handler.raw_body = b"not json"
        with self.assertRaises(discover.DiscoveryError):
            discover.minecraft_java_servers(2, timeout=3, base_url=self.base_url)

    def test_http_error(self):
        _Handler.status_override = 500
        with self.assertRaises(discover.DiscoveryError):
            discover.minecraft_java_servers(2, timeout=3, base_url=self.base_url)

    def test_unexpected_shape(self):
        _Handler.raw_body = json.dumps({"data": "nope"}).encode("utf-8")
        with self.assertRaises(discover.DiscoveryError):
            discover.minecraft_java_servers(2, timeout=3, base_url=self.base_url)

    def test_unknown_source(self):
        with self.assertRaises(discover.DiscoveryError):
            discover.discover("nope", 5)

    def test_zero_limit(self):
        self.assertEqual(discover.discover("minecraft-java-servers", 0), [])

    def test_row_rules(self):
        self.assertIsNone(discover._parse_row({"host": "bad host"}))
        self.assertIsNone(discover._parse_row({"host": "x", "port": 0}))
        self.assertIsNone(discover._parse_row("nope"))
        self.assertEqual(discover._parse_row({"host": "x"}).port, 25565)


if __name__ == "__main__":
    unittest.main()
