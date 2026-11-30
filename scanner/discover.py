#!/usr/bin/env python3
"""Discovery sources for candidate Minecraft server addresses.

Discovery only supplies ``host:port`` candidates (plus optional country and
software hints) from public catalogues. The scanner pings every address itself,
so nothing from a catalogue is trusted over the live server.

Current sources:
    minecraft-java-servers   Public catalogue at minecraft-java-servers.com/api
                             (no API key; 25 anonymous requests per hour, which
                             is enough for a full pull of a few pages).
"""

from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import namedtuple

DEFAULT_PORT = 25565
DEFAULT_USER_AGENT = (
    "MineScanner/1.0 (+https://github.com/nodnalnodnal/minescanner)"
)
MJS_BASE_URL = "https://minecraft-java-servers.com/api/v1/servers"
MAX_PAGES = 100
SOURCES = ("minecraft-java-servers",)

Address = namedtuple("Address", "host port country software")
Address.__new__.__defaults__ = ("", "")


class DiscoveryError(Exception):
    """A discovery source could not be read."""


def discover(source, limit, timeout=20.0, base_url=None):
    """Return up to ``limit`` Address candidates from ``source``."""
    if limit <= 0:
        return []
    if source == "minecraft-java-servers":
        return minecraft_java_servers(limit, timeout, base_url or MJS_BASE_URL)
    raise DiscoveryError(
        "unknown discovery source %r (available: %s)"
        % (source, ", ".join(SOURCES))
    )


def minecraft_java_servers(limit, timeout=20.0, base_url=MJS_BASE_URL):
    """Page through the catalogue, returning unique addresses."""
    per_page = max(1, min(500, limit))
    addresses = []
    seen = set()
    page = 1
    total_pages = 1

    while page <= total_pages and page <= MAX_PAGES and len(addresses) < limit:
        query = urllib.parse.urlencode(
            {"per_page": per_page, "page": page, "online": "true"}
        )
        payload = _get_json("%s?%s" % (base_url, query), timeout)
        rows = payload.get("data")
        if not isinstance(rows, list):
            raise DiscoveryError("unexpected response shape from %s" % base_url)

        for row in rows:
            address = _parse_row(row)
            if address is None:
                continue
            key = (address.host.lower(), address.port)
            if key in seen:
                continue
            seen.add(key)
            addresses.append(address)
            if len(addresses) >= limit:
                break

        meta = payload.get("meta")
        if not isinstance(meta, dict):
            meta = {}
        try:
            total_pages = int(meta.get("total_pages") or page)
        except (TypeError, ValueError):
            total_pages = page
        page += 1

    return addresses


def _parse_row(row):
    if not isinstance(row, dict):
        return None
    host = row.get("host")
    if not isinstance(host, str):
        return None
    host = host.strip()
    if not host or any(ch.isspace() for ch in host) or "/" in host:
        return None

    try:
        port = int(row.get("port", DEFAULT_PORT))
    except (TypeError, ValueError):
        port = DEFAULT_PORT
    if not 1 <= port <= 65535:
        return None

    return Address(
        host,
        port,
        _clean_country(row.get("country")),
        _clean_software(row.get("software")),
    )


def _clean_country(value):
    if not isinstance(value, str):
        return ""
    code = value.strip().upper()
    return code if len(code) == 2 and code.isalpha() else ""


def _clean_software(value):
    if not isinstance(value, str):
        return ""
    text = " ".join(value.split())
    if not text or text.lower() in ("unknown", "null", "none"):
        return ""
    return text[:40]


def _get_json(url, timeout, retries=2):
    request = urllib.request.Request(
        url,
        headers={
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "application/json",
        },
    )
    last_error = None
    for attempt in range(retries + 1):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read()
            try:
                return json.loads(raw.decode("utf-8", "replace"))
            except ValueError:
                raise DiscoveryError("invalid JSON from %s" % url) from None
        except urllib.error.HTTPError as exc:
            if exc.code == 429 and attempt < retries:
                _sleep_for_retry(exc.headers.get("Retry-After"))
                last_error = exc
                continue
            raise DiscoveryError("HTTP %d from %s" % (exc.code, url)) from None
        except (urllib.error.URLError, OSError, socket.timeout) as exc:
            last_error = exc
            if attempt < retries:
                time.sleep(1 + attempt)
                continue
            raise DiscoveryError("could not reach %s: %s" % (url, exc)) from None
    raise DiscoveryError("could not reach %s: %s" % (url, last_error))


def _sleep_for_retry(value, cap=30.0):
    try:
        wait = float(value)
    except (TypeError, ValueError):
        wait = 5.0
    time.sleep(max(0.0, min(wait, cap)))
