(function () {
  "use strict";

  var DATA_URL = "data/servers.json";
  var PAGE_SIZE = 24;
  var SEARCH_DEBOUNCE_MS = 180;
  var TOAST_MS = 1800;

  var data = { all: [], players: {}, playerNames: [], generatedAt: null, example: false };

  var searchState = {
    query: "",
    cracked: "any",
    whitelisted: "any",
    software: "",
    version: "",
    category: "",
    griefability: "",
    country: "",
    onlineOnly: false,
    minPlayers: null,
    maxPlayers: null,
    sort: "players",
    order: "desc",
    page: 1,
  };

  var els = {};
  var toastTimer = null;
  var searchTimer = null;

  var MC_COLORS = {
    0: "#000000",
    1: "#0000aa",
    2: "#00aa00",
    3: "#00aaaa",
    4: "#aa0000",
    5: "#aa00aa",
    6: "#ffaa00",
    7: "#aaaaaa",
    8: "#555555",
    9: "#5555ff",
    a: "#55ff55",
    b: "#55ffff",
    c: "#ff5555",
    d: "#ff55ff",
    e: "#ffff55",
    f: "#ffffff",
  };

  /* Server categories guessed from a server's MOTD (mcscan-style categories).
   * First keyword match wins; offline-mode servers fall back to "cracked". */
  var CATEGORY_KEYWORDS = [
    { key: "skyblock", terms: ["skyblock", "sky block"] },
    { key: "prison", terms: ["prison"] },
    { key: "pvp", terms: ["pvp", "player vs player"] },
    { key: "bedwars", terms: ["bedwars", "bed wars", "bed-war"] },
    { key: "lifesteal", terms: ["lifesteal", "life steal"] },
    { key: "factions", terms: ["factions"] },
    { key: "anarchy", terms: ["anarchy"] },
    { key: "survival", terms: ["survival", "smp", "semi-vanilla"] },
    { key: "modded", terms: ["modded", "mods", "forge", "fabric", "neoforge", "quilt"] },
  ];

  var CATEGORY_LABELS = {
    skyblock: "Skyblock",
    prison: "Prison",
    pvp: "PvP",
    bedwars: "Bed Wars",
    lifesteal: "Lifesteal",
    factions: "Factions",
    anarchy: "Anarchy",
    survival: "Survival",
    modded: "Modded",
    cracked: "Offline-mode (cracked)",
  };

  var GRIEF_LABELS = {
    high: "High griefability",
    medium: "Medium griefability",
    low: "Low griefability",
  };

  function serverCategory(server) {
    var motd = stripMotd(server.motd || "").toLowerCase();
    for (var i = 0; i < CATEGORY_KEYWORDS.length; i++) {
      var cat = CATEGORY_KEYWORDS[i];
      for (var j = 0; j < cat.terms.length; j++) {
        if (cat.terms[j] && motd.indexOf(cat.terms[j]) !== -1) return cat.key;
      }
    }
    if (server.cracked === true) return "cracked";
    return "";
  }

  /* Griefability rating based on publicly advertised server settings.
   * Higher = easier to grief (offline-mode lets anyone join as any name;
   * no whitelist means no allow-list). Cracked + no-whitelist is highest. */
  function griefabilityScore(cracked, whitelisted) {
    var score = 0;
    if (cracked === true) score += 50;
    else if (cracked === false) score -= 10;
    if (whitelisted === false) score += 30;
    else if (whitelisted === true) score -= 20;
    if (score < 0) score = 0;
    if (score > 100) score = 100;
    return score;
  }

  function griefabilityLabel(score) {
    if (score >= 60) return "High";
    if (score >= 30) return "Medium";
    return "Low";
  }

  function griefabilityClass(score) {
    if (score >= 60) return "badge-cracked";
    if (score >= 30) return "badge-version";
    return "badge-open";
  }

  /* ------------------------------------------------------------------ */
  /* DOM helpers                                                         */
  /* ------------------------------------------------------------------ */

  function $(id) {
    return document.getElementById(id);
  }

  function elem(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function linkEl(href, className, text) {
    var node = elem("a", className, text);
    node.href = href;
    return node;
  }

  function setText(id, value) {
    var node = $(id);
    if (node) node.textContent = value;
  }

  /* ------------------------------------------------------------------ */
  /* Formatting                                                          */
  /* ------------------------------------------------------------------ */

  function formatNum(value) {
    return Number(value).toLocaleString();
  }

  function formatAbsolute(date) {
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date);
    } catch (error) {
      return date.toISOString();
    }
  }

  function formatRelative(date) {
    var diff = Date.now() - date.getTime();
    var future = diff < 0;
    var seconds = Math.round(Math.abs(diff) / 1000);
    var value;
    var unit;
    if (seconds < 60) {
      value = seconds;
      unit = "second";
    } else if (seconds < 3600) {
      value = Math.round(seconds / 60);
      unit = "minute";
    } else if (seconds < 86400) {
      value = Math.round(seconds / 3600);
      unit = "hour";
    } else if (seconds < 86400 * 30) {
      value = Math.round(seconds / 86400);
      unit = "day";
    } else if (seconds < 86400 * 365) {
      value = Math.round(seconds / (86400 * 30));
      unit = "month";
    } else {
      value = Math.round(seconds / (86400 * 365));
      unit = "year";
    }
    try {
      var relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
      return relative.format(future ? value : -value, unit);
    } catch (error) {
      return (future ? "in " : "") + value + " " + unit + (value === 1 ? "" : "s") + (future ? "" : " ago");
    }
  }

  function countryFlag(code) {
    var cc = String(code || "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) return "";
    return String.fromCodePoint(0x1f1e6 + cc.charCodeAt(0) - 65, 0x1f1e6 + cc.charCodeAt(1) - 65);
  }

  function countryName(code) {
    var cc = String(code || "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) return "";
    try {
      var names = new Intl.DisplayNames([document.documentElement.lang || "en"], { type: "region" });
      return names.of(cc) || cc;
    } catch (error) {
      return cc;
    }
  }

  function parseIpv4(ip) {
    if (!ip) return null;
    var match = String(ip).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!match) return null;
    var value = 0;
    for (var i = 1; i <= 4; i++) {
      var octet = Number(match[i]);
      if (octet > 255) return null;
      value = value * 256 + octet;
    }
    return value;
  }

  function compareIp(a, b) {
    var left = parseIpv4(a.ip);
    var right = parseIpv4(b.ip);
    if (left != null && right != null) {
      if (left !== right) return left - right;
      return (a.port || 0) - (b.port || 0);
    }
    if (left != null) return -1;
    if (right != null) return 1;
    return (a.ip || "").localeCompare(b.ip || "", undefined, { numeric: true });
  }

  function serverHref(server) {
    return "server.html?address=" + encodeURIComponent(server.address || server.ip || "");
  }

  function badge(className, text) {
    return elem("span", "badge " + className, text);
  }

  /* ------------------------------------------------------------------ */
  /* MOTD rendering (safe DOM nodes only)                                */
  /* ------------------------------------------------------------------ */

  function stripMotd(text) {
    if (!text) return "";
    return String(text)
      .replace(/§x(?:§[0-9a-fA-F]){6}/g, "")
      .replace(/[§&][0-9a-fk-orA-FK-OR]/g, "")
      .replace(/&#[0-9a-fA-F]{6}/g, "")
      .replace(/§/g, "");
  }

  function readLegacyHex(text, index) {
    if (index + 13 >= text.length) return null;
    var out = "";
    for (var n = 0; n < 6; n++) {
      if (text.charAt(index + 2 + n * 2) !== "§") return null;
      var hex = text.charAt(index + 3 + n * 2);
      if (!/[0-9a-fA-F]/.test(hex)) return null;
      out += hex;
    }
    return "#" + out;
  }

  function defaultStyle() {
    return {
      color: null,
      bold: false,
      italic: false,
      underline: false,
      strike: false,
      obfuscated: false,
    };
  }

  function applyStyle(node, style) {
    if (style.color) node.style.color = style.color;
    if (style.bold) node.style.fontWeight = "700";
    if (style.italic) node.style.fontStyle = "italic";
    var decoration = [];
    if (style.underline) decoration.push("underline");
    if (style.strike) decoration.push("line-through");
    if (decoration.length) node.style.textDecoration = decoration.join(" ");
    if (style.obfuscated) node.classList.add("mc-obfuscated");
  }

  function renderMotd(text, className) {
    var wrap = elem("p", className || "motd");
    if (!text) {
      wrap.textContent = "No MOTD";
      wrap.classList.add("is-empty");
      return wrap;
    }

    var current = defaultStyle();
    var buffer = "";

    function flush() {
      if (!buffer) return;
      var span = elem("span", "", buffer);
      applyStyle(span, current);
      wrap.appendChild(span);
      buffer = "";
    }

    var source = String(text);
    var index = 0;
    while (index < source.length) {
      var ch = source.charAt(index);
      if ((ch === "§" || ch === "&") && index + 1 < source.length) {
        var code = source.charAt(index + 1).toLowerCase();
        if (ch === "§" && code === "x") {
          var hex = readLegacyHex(source, index);
          if (hex) {
            flush();
            current = defaultStyle();
            current.color = hex;
            index += 14;
            continue;
          }
        }
        if (ch === "&" && source.charAt(index + 1) === "#" && /^[0-9a-fA-F]{6}/.test(source.slice(index + 2))) {
          flush();
          current = defaultStyle();
          current.color = "#" + source.slice(index + 2, index + 8);
          index += 8;
          continue;
        }
        if (MC_COLORS[code]) {
          flush();
          current = defaultStyle();
          current.color = MC_COLORS[code];
          index += 2;
          continue;
        }
        if (code === "r") {
          flush();
          current = defaultStyle();
          index += 2;
          continue;
        }
        if (code === "l") {
          flush();
          current.bold = true;
          index += 2;
          continue;
        }
        if (code === "o") {
          flush();
          current.italic = true;
          index += 2;
          continue;
        }
        if (code === "n") {
          flush();
          current.underline = true;
          index += 2;
          continue;
        }
        if (code === "m") {
          flush();
          current.strike = true;
          index += 2;
          continue;
        }
        if (code === "k") {
          flush();
          current.obfuscated = true;
          index += 2;
          continue;
        }
      }
      buffer += ch;
      index += 1;
    }
    flush();
    return wrap;
  }

  /* ------------------------------------------------------------------ */
  /* Data loading and normalisation                                      */
  /* ------------------------------------------------------------------ */

  function extractMotd(motd) {
    if (motd == null) return "";
    if (typeof motd === "string") return motd;
    if (typeof motd === "object") {
      if (typeof motd.text === "string") {
        var bits = [motd.text];
        if (Array.isArray(motd.extra)) {
          motd.extra.forEach(function (part) {
            bits.push(extractMotd(part));
          });
        }
        return bits.join("");
      }
      if (Array.isArray(motd.extra)) return motd.extra.map(extractMotd).join("");
    }
    return String(motd);
  }

  function sanitizeFavicon(value) {
    if (typeof value !== "string") return null;
    var text = value.trim();
    if (!text) return null;
    if (/^data:image\/(png|jpeg|jpg|gif|webp|bmp|x-icon);base64,/i.test(text)) return text;
    if (/^[A-Za-z0-9+/]+=*$/.test(text) && text.length >= 24) {
      return "data:image/png;base64," + text;
    }
    return null;
  }

  function normalizeServer(server, index) {
    var record = server && typeof server === "object" ? server : {};
    var ip = record.ip != null ? String(record.ip) : "";
    var port = record.port != null && record.port !== "" ? Number(record.port) : null;
    if (port != null && (isNaN(port) || port <= 0 || port > 65535)) port = null;
    var motd = extractMotd(record.motd);
    var online = record.players_online != null && record.players_online !== "" ? Number(record.players_online) : null;
    if (online != null && isNaN(online)) online = null;
    var maximum = record.players_max != null && record.players_max !== "" ? Number(record.players_max) : null;
    if (maximum != null && isNaN(maximum)) maximum = null;
    var version = record.version != null ? String(record.version) : "";
    var software = record.software != null ? String(record.software) : record.modded != null ? String(record.modded) : "";
    var country = record.country != null ? String(record.country).trim().toUpperCase() : "";
    if (!/^[A-Z]{2}$/.test(country)) country = "";
    var lastSeen = record.last_seen != null ? String(record.last_seen) : "";
    var lastSeenMs = lastSeen ? Date.parse(lastSeen) : NaN;
    var cracked = typeof record.cracked === "boolean" ? record.cracked : null;
    var whitelisted = typeof record.whitelisted === "boolean" ? record.whitelisted : null;
    var sample = [];
    if (Array.isArray(record.players_sample)) {
      record.players_sample.forEach(function (name) {
        if (typeof name !== "string") return;
        var cleaned = name.trim();
        if (!cleaned || cleaned.length > 32 || sample.indexOf(cleaned) !== -1) return;
        sample.push(cleaned);
      });
    }
    var address = ip ? (port != null ? ip + ":" + port : ip) : "";
    var haystack = [ip, port != null ? String(port) : "", address, stripMotd(motd), version, software, country]
      .join(" ")
      .toLowerCase();

    return {
      id: index,
      ip: ip,
      port: port,
      address: address,
      motd: motd,
      playersOnline: online,
      playersMax: maximum,
      playersSample: sample.slice(0, 50),
      version: version,
      software: software,
      country: country,
      lastSeen: lastSeen,
      lastSeenMs: isNaN(lastSeenMs) ? null : lastSeenMs,
      cracked: cracked,
      whitelisted: whitelisted,
      category: serverCategory({ motd: motd, cracked: cracked }),
      griefability: griefabilityScore(cracked, whitelisted),
      favicon: sanitizeFavicon(record.favicon),
      haystack: haystack,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Player index (names sampled from server status responses)          */
  /* ------------------------------------------------------------------ */

  function buildPlayerIndex() {
    var byName = {};
    data.all.forEach(function (server, index) {
      server.playersSample.forEach(function (name) {
        var entry = byName[name];
        if (!entry) entry = byName[name] = { servers: [], online: 0 };
        entry.servers.push(index);
        if (server.playersOnline > 0) entry.online += 1;
      });
    });
    data.players = byName;
    data.playerNames = Object.keys(byName).sort(function (a, b) {
      return a.toLowerCase().localeCompare(b.toLowerCase());
    });
  }

  function loadData() {
    return fetch(DATA_URL, { cache: "no-cache" })
      .then(function (response) {
        if (!response.ok) throw new Error("Could not load " + DATA_URL + " (" + response.status + ")");
        return response.json();
      })
      .then(function (payload) {
        var raw = payload && Array.isArray(payload.servers) ? payload.servers : Array.isArray(payload) ? payload : [];
        data.generatedAt = payload && payload.generated_at ? payload.generated_at : null;
        data.example = !!(payload && payload.example === true);
        data.all = raw.map(normalizeServer);
        buildPlayerIndex();
        return data;
      })
      .catch(function (error) {
        var box = $("load-error");
        if (box) {
          box.hidden = false;
          box.textContent =
            "The server list could not be loaded. Check that data/servers.json is available. (" +
            (error && error.message ? error.message : "unknown error") +
            ")";
        }
        setText("last-updated", "Scan data unavailable");
        throw error;
      });
  }

  /* ------------------------------------------------------------------ */
  /* Shared chrome                                                       */
  /* ------------------------------------------------------------------ */

  function updateLastUpdated() {
    var node = $("last-updated");
    if (!node) return;
    if (!data.generatedAt) {
      node.textContent = "Last updated time unknown";
      return;
    }
    var parsed = new Date(data.generatedAt);
    if (isNaN(parsed.getTime())) {
      node.textContent = "Last updated " + String(data.generatedAt);
      return;
    }
    node.innerHTML = "";
    node.appendChild(document.createTextNode("Last updated "));
    var time = document.createElement("time");
    time.dateTime = parsed.toISOString();
    time.textContent = formatAbsolute(parsed) + " (" + formatRelative(parsed) + ")";
    time.title = parsed.toISOString();
    node.appendChild(time);
  }

  function showToast(message) {
    var toast = $("toast");
    if (!toast) return;
    toast.hidden = false;
    toast.textContent = message;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toast.hidden = true;
    }, TOAST_MS);
  }

  function copyText(text, button) {
    function done(ok) {
      if (!ok) {
        showToast("Could not copy — select the address manually");
        return;
      }
      showToast("Copied " + text);
      if (!button) return;
      var previous = button.textContent;
      button.textContent = "Copied";
      button.classList.add("is-copied");
      window.setTimeout(function () {
        button.textContent = previous;
        button.classList.remove("is-copied");
      }, 1400);
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () {
          done(true);
        },
        function () {
          done(fallbackCopy(text));
        }
      );
    } else {
      done(fallbackCopy(text));
    }
  }

  function fallbackCopy(text) {
    try {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.left = "-9999px";
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch (error) {
      return false;
    }
  }

  function wireChrome() {
    var banner = $("example-banner");
    if (banner && data.example) banner.hidden = false;
    updateLastUpdated();

    document.addEventListener("click", function (event) {
      var button = event.target.closest("[data-copy]");
      if (!button) return;
      event.preventDefault();
      var value = button.getAttribute("data-copy");
      if (value) copyText(value, button);
    });

    document.addEventListener("keydown", function (event) {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      var tag = (event.target && event.target.tagName) || "";
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || event.target.isContentEditable) return;
      var input = $("search") || $("hero-q");
      if (!input) return;
      event.preventDefault();
      input.focus();
      input.select();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Presentation pieces                                                 */
  /* ------------------------------------------------------------------ */

  function placeholderIcon() {
    var node = elem("div", "server-favicon placeholder", "?");
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  function faviconNode(server) {
    if (!server.favicon) return placeholderIcon();
    var img = document.createElement("img");
    img.className = "server-favicon";
    img.src = server.favicon;
    img.alt = "";
    img.width = 48;
    img.height = 48;
    img.decoding = "async";
    img.addEventListener("error", function () {
      img.replaceWith(placeholderIcon());
    });
    return img;
  }

  function playerBar(server) {
    var bar = elem("div", "player-bar");
    var fill = document.createElement("span");
    var ratio = 0;
    if (server.playersOnline != null && server.playersMax > 0) {
      ratio = Math.max(0, Math.min(1, server.playersOnline / server.playersMax));
    } else if (server.playersOnline > 0) {
      ratio = 0.15;
    }
    if (ratio === 0) bar.classList.add("is-empty");
    fill.style.width = Math.round(ratio * 1000) / 10 + "%";
    bar.appendChild(fill);
    bar.setAttribute(
      "aria-label",
      server.playersOnline == null
        ? "Player count unknown"
        : formatNum(server.playersOnline) + " of " + (server.playersMax == null ? "unknown" : formatNum(server.playersMax)) + " players"
    );
    return bar;
  }

  function playerAvatar(name, size) {
    var img = new Image();
    img.src = "https://api.mineatar.io/head/" + encodeURIComponent(name) + "/" + size + ".png";
    img.alt = "";
    img.width = size;
    img.height = size;
    img.style.borderRadius = "4px";
    img.style.objectFit = "cover";
    img.style.boxShadow = "var(--shadow-sm)";
    img.onerror = function () {
      var fallback = elem("div", "player-fallback", String(name.charAt(0)).toUpperCase());
      fallback.style.width = size + "px";
      fallback.style.height = size + "px";
      fallback.style.display = "grid";
      fallback.style.placeItems = "center";
      fallback.style.background = "var(--panel-2)";
      fallback.style.border = "1px solid var(--line)";
      fallback.style.borderRadius = "4px";
      fallback.style.fontFamily = "var(--font-mono)";
      fallback.style.fontSize = Math.round(size * 0.45) + "px";
      fallback.style.color = "var(--muted)";
      img.replaceWith(fallback);
    };
    return img;
  }

  function playerText(server) {
    if (server.playersOnline == null && server.playersMax == null) return "Players unknown";
    return (
      (server.playersOnline == null ? "—" : formatNum(server.playersOnline)) +
      " / " +
      (server.playersMax == null ? "—" : formatNum(server.playersMax))
    );
  }

  function seenBadge(server) {
    var node = elem("span", "badge badge-seen");
    if (server.lastSeenMs != null) {
      var seen = new Date(server.lastSeenMs);
      node.textContent = "Seen " + formatRelative(seen);
      node.title = formatAbsolute(seen);
    } else {
      node.textContent = "Last seen unknown";
    }
    return node;
  }

  function metaBadges(server) {
    var meta = elem("div", "server-meta");
    if (server.software) meta.appendChild(badge("badge-software", server.software));
    if (server.version) meta.appendChild(badge("badge-version", server.version));
    if (server.cracked === true) meta.appendChild(badge("badge-cracked", "Offline mode"));
    else if (server.cracked === false) meta.appendChild(badge("badge-online-mode", "Online mode"));
    if (server.whitelisted === true) meta.appendChild(badge("badge-whitelist", "Whitelisted"));
    else if (server.whitelisted === false) meta.appendChild(badge("badge-open", "No whitelist"));
    if (server.country) {
      meta.appendChild(badge("badge-country", countryFlag(server.country) + " " + server.country));
    }
    meta.appendChild(badge("badge-grief", griefabilityLabel(server.griefability) + " grief"));
    meta.appendChild(seenBadge(server));
    return meta;
  }

  function serverCard(server) {
    var card = linkEl(serverHref(server), "server-card");
    var top = elem("div", "card-top");
    top.appendChild(faviconNode(server));
    var head = elem("div", "card-head");
    head.appendChild(elem("span", "card-addr", server.address || "Unknown address"));
    var subtitle = [server.software, server.version].filter(Boolean).join(" · ");
    if (subtitle) head.appendChild(elem("span", "card-sub", subtitle));
    top.appendChild(head);
    card.appendChild(top);

    card.appendChild(renderMotd(server.motd, "motd card-motd"));

    var meta = elem("div", "card-meta");
    if (server.cracked === true) meta.appendChild(badge("badge-cracked", "Offline mode"));
    if (server.whitelisted === true) meta.appendChild(badge("badge-whitelist", "Whitelisted"));
    if (server.country) {
      meta.appendChild(badge("badge-country", countryFlag(server.country) + " " + server.country));
    }
    meta.appendChild(badge("badge-grief", griefabilityLabel(server.griefability) + " grief"));
    card.appendChild(meta);

    var foot = elem("div", "card-foot");
    foot.appendChild(elem("span", "card-players", playerText(server)));
    if (server.lastSeenMs != null) {
      foot.appendChild(elem("span", "card-seen", formatRelative(new Date(server.lastSeenMs))));
    }
    card.appendChild(foot);
    return card;
  }

  function serverRow(server) {
    var row = elem("li", "server");
    row.appendChild(faviconNode(server));

    var main = elem("div", "server-main");
    var top = elem("div", "server-top");
    top.appendChild(elem("span", "server-addr", server.address || "Unknown address"));
    var copy = elem("button", "btn btn-copy", "Copy IP");
    copy.type = "button";
    copy.setAttribute("data-copy", server.address || "");
    copy.setAttribute("aria-label", "Copy address " + (server.address || ""));
    copy.disabled = !server.address;
    top.appendChild(copy);
    main.appendChild(top);
    main.appendChild(renderMotd(server.motd));
    main.appendChild(metaBadges(server));
    row.appendChild(main);

    var grief = elem("span", "badge badge-grief", griefabilityLabel(server.griefability) + " grief");
    main.appendChild(grief);

    var stats = elem("div", "server-stats");
    stats.appendChild(elem("div", "player-count", playerText(server)));
    stats.appendChild(playerBar(server));
    stats.appendChild(linkEl(serverHref(server), "btn btn-view", "Details"));
    row.appendChild(stats);
    return row;
  }

  function rankItem(server, index, valueText) {
    var item = elem("li", "rank-item");
    item.appendChild(elem("span", "rank-index", String(index)));
    var name = linkEl(serverHref(server), "rank-name", server.address || server.ip || "Unknown address");
    var sub = [server.software, server.country].filter(Boolean).join(" · ");
    if (sub) name.title = sub;
    item.appendChild(name);
    item.appendChild(elem("span", "rank-value", valueText));
    return item;
  }

  function playerChip(name, server) {
    var card = linkEl("player.html?player=" + encodeURIComponent(name), "server-card");
    var top = elem("div", "card-top");
    top.appendChild(playerAvatar(name, 48));
    var head = elem("div", "card-head");
    head.appendChild(elem("span", "card-addr", name));
    head.appendChild(elem("span", "card-sub", "Seen on " + (server.address || server.ip || "Unknown address")));
    top.appendChild(head);
    card.appendChild(top);
    var foot = elem("div", "card-foot");
    foot.appendChild(elem("span", "card-players", formatNum(server.playersOnline || 0) + " online"));
    card.appendChild(foot);
    return card;
  }

  /* ------------------------------------------------------------------ */
  /* Home                                                                */
  /* ------------------------------------------------------------------ */

  function shuffle(list) {
    var copy = list.slice();
    for (var i = copy.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  function renderHome() {
    var all = data.all;
    var players = 0;
    var cracked = 0;
    var countries = {};
    all.forEach(function (server) {
      players += server.playersOnline || 0;
      if (server.cracked === true) cracked += 1;
      if (server.country) countries[server.country] = true;
    });
    setText("stat-servers", formatNum(all.length));
    setText("stat-players", formatNum(players));
    setText("stat-cracked", formatNum(cracked));
    setText("stat-countries", formatNum(Object.keys(countries).length));

    var online = all.filter(function (server) {
      return server.playersOnline > 0;
    });
    var picks = shuffle(online.length ? online : all).slice(0, 6);
    var grid = $("spotlight");
    var empty = $("spotlight-empty");
    if (grid) {
      grid.innerHTML = "";
      if (!picks.length) {
        if (empty) empty.hidden = false;
      } else {
        if (empty) empty.hidden = true;
        picks.forEach(function (server) {
          grid.appendChild(serverCard(server));
        });
      }
    }

    var top = all
      .filter(function (server) {
        return server.playersOnline != null;
      })
      .sort(function (a, b) {
        return (b.playersOnline || 0) - (a.playersOnline || 0);
      })
      .slice(0, 5);

    var list = $("top-players");
    if (list) {
      list.innerHTML = "";
      if (!top.length) {
        list.appendChild(elem("li", "empty-note", "No player counts in this snapshot."));
      } else {
        top.forEach(function (server, index) {
          list.appendChild(rankItem(server, index + 1, formatNum(server.playersOnline) + " online"));
        });
      }
    }

    var onlinePlayers = [];
    all.forEach(function (server) {
      if (server.playersOnline > 0) {
        server.playersSample.forEach(function (name) {
          onlinePlayers.push({ name: name, server: server });
        });
      }
    });
    shuffle(onlinePlayers);
    var seen = {};
    var picks = [];
    for (var i = 0; i < onlinePlayers.length && picks.length < 6; i++) {
      var pick = onlinePlayers[i];
      if (seen[pick.name]) continue;
      seen[pick.name] = true;
      picks.push(pick);
    }
    var grid = $("player-spotlight");
    var empty = $("player-spotlight-empty");
    if (grid) {
      grid.innerHTML = "";
      if (!picks.length) {
        if (empty) empty.hidden = false;
      } else {
        if (empty) empty.hidden = true;
        picks.forEach(function (pick) {
          grid.appendChild(playerChip(pick.name, pick.server));
        });
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Search                                                              */
  /* ------------------------------------------------------------------ */

  function normalizeTri(value) {
    if (value === "yes" || value === "true" || value === "1") return "yes";
    if (value === "no" || value === "false" || value === "0") return "no";
    return "any";
  }

  function parseCount(value) {
    if (value == null || value === "") return null;
    var number = parseInt(String(value), 10);
    return isNaN(number) || number < 0 ? null : number;
  }

  function readSearchQuery() {
    var params = new URLSearchParams(window.location.search);
    searchState.query = params.get("q") || "";
    searchState.cracked = normalizeTri(params.get("cracked"));
    searchState.whitelisted = normalizeTri(params.get("whitelisted"));
    searchState.software = params.get("software") || "";
    searchState.version = params.get("version") || "";
    searchState.country = (params.get("country") || "").toUpperCase();
    searchState.category = params.get("category") || "";
    searchState.griefability = params.get("griefability") || "";
    searchState.onlineOnly = params.get("online") === "1" || params.get("online") === "true";
    searchState.minPlayers = parseCount(params.get("min_players"));
    searchState.maxPlayers = parseCount(params.get("max_players"));
    var sort = params.get("sort") || "players";
    searchState.sort = ["players", "capacity", "last_seen", "ip"].indexOf(sort) !== -1 ? sort : "players";
    searchState.order = params.get("order") === "asc" ? "asc" : "desc";
    var page = parseInt(params.get("page") || "1", 10);
    searchState.page = !isNaN(page) && page > 0 ? page : 1;
  }

  function writeSearchQuery() {
    var params = new URLSearchParams();
    if (searchState.query) params.set("q", searchState.query);
    if (searchState.cracked !== "any") params.set("cracked", searchState.cracked);
    if (searchState.whitelisted !== "any") params.set("whitelisted", searchState.whitelisted);
    if (searchState.software) params.set("software", searchState.software);
    if (searchState.version) params.set("version", searchState.version);
    if (searchState.country) params.set("country", searchState.country);
    if (searchState.category) params.set("category", searchState.category);
    if (searchState.griefability) params.set("griefability", searchState.griefability);
    if (searchState.onlineOnly) params.set("online", "1");
    if (searchState.minPlayers != null) params.set("min_players", String(searchState.minPlayers));
    if (searchState.maxPlayers != null) params.set("max_players", String(searchState.maxPlayers));
    if (searchState.sort !== "players") params.set("sort", searchState.sort);
    if (searchState.order !== "desc") params.set("order", searchState.order);
    if (searchState.page > 1) params.set("page", String(searchState.page));
    var query = params.toString();
    var next = window.location.pathname + (query ? "?" + query : "") + window.location.hash;
    var current = window.location.pathname + window.location.search + window.location.hash;
    if (next !== current) history.replaceState(null, "", next);
  }

  function uniqueSorted(values) {
    var seen = Object.create(null);
    var out = [];
    values.forEach(function (value) {
      if (!value || seen[value]) return;
      seen[value] = true;
      out.push(value);
    });
    out.sort(function (a, b) {
      return a.localeCompare(b, undefined, { sensitivity: "base" });
    });
    return out;
  }

  function compareVersions(a, b) {
    var left = String(a).split(/[^\d]+/).map(function (part) {
      return parseInt(part, 10) || 0;
    });
    var right = String(b).split(/[^\d]+/).map(function (part) {
      return parseInt(part, 10) || 0;
    });
    var length = Math.max(left.length, right.length);
    for (var i = 0; i < length; i++) {
      var delta = (left[i] || 0) - (right[i] || 0);
      if (delta !== 0) return delta;
    }
    return String(a).localeCompare(String(b));
  }

  function uniqueVersions(values) {
    var seen = Object.create(null);
    var out = [];
    values.forEach(function (value) {
      if (!value || seen[value]) return;
      seen[value] = true;
      out.push(value);
    });
    out.sort(compareVersions);
    return out;
  }

  function fillSelect(select, values, anyLabel, labelFn) {
    if (!select) return;
    var current = select.value;
    select.innerHTML = "";
    var any = document.createElement("option");
    any.value = "";
    any.textContent = anyLabel;
    select.appendChild(any);
    values.forEach(function (value) {
      var option = document.createElement("option");
      option.value = value;
      option.textContent = labelFn ? labelFn(value) : value;
      select.appendChild(option);
    });
    if (current) ensureSelectValue(select, current, current);
  }

  function ensureSelectValue(select, value, label) {
    if (!value) {
      select.value = "";
      return;
    }
    var exists = Array.prototype.some.call(select.options, function (option) {
      return option.value === value;
    });
    if (!exists) {
      var option = document.createElement("option");
      option.value = value;
      option.textContent = label || value;
      select.appendChild(option);
    }
    select.value = value;
  }

  function populateFilterOptions() {
    fillSelect(
      els.software,
      uniqueSorted(
        data.all.map(function (server) {
          return server.software;
        })
      ),
      "Any software"
    );
    fillSelect(
      els.version,
      uniqueVersions(
        data.all.map(function (server) {
          return server.version;
        })
      ),
      "Any version"
    );
    fillSelect(
      els.country,
      uniqueSorted(
        data.all.map(function (server) {
          return server.country;
        })
      ),
      "Any country",
      function (code) {
        return countryFlag(code) + " " + (countryName(code) || code);
      }
    );
    fillSelect(
      els.category,
      uniqueSorted(
        data.all.map(function (server) {
          return server.category;
        })
      ).filter(Boolean),
      "Any category",
      function (key) {
        return CATEGORY_LABELS[key] || key;
      }
    );
  }

  function applyControlsFromState() {
    els.search.value = searchState.query;
    var cracked = els.form.querySelector('input[name="cracked"][value="' + searchState.cracked + '"]');
    if (cracked) cracked.checked = true;
    var whitelisted = els.form.querySelector('input[name="whitelisted"][value="' + searchState.whitelisted + '"]');
    if (whitelisted) whitelisted.checked = true;
    ensureSelectValue(els.software, searchState.software, searchState.software);
    ensureSelectValue(els.version, searchState.version, searchState.version);
    ensureSelectValue(
      els.country,
      searchState.country,
      searchState.country ? countryFlag(searchState.country) + " " + (countryName(searchState.country) || searchState.country) : ""
    );
    ensureSelectValue(els.category, searchState.category, CATEGORY_LABELS[searchState.category] || searchState.category);
    ensureSelectValue(els.griefability, searchState.griefability, GRIEF_LABELS[searchState.griefability] || searchState.griefability);
    els.onlineOnly.checked = searchState.onlineOnly;
    els.minPlayers.value = searchState.minPlayers != null ? String(searchState.minPlayers) : "";
    els.maxPlayers.value = searchState.maxPlayers != null ? String(searchState.maxPlayers) : "";
    els.sort.value = searchState.sort;
    updateSortLabel();
  }

  function updateSortLabel() {
    if (!els.sortOrderLabel) return;
    var descending = searchState.order === "desc";
    els.sortOrderLabel.textContent = descending ? "↓" : "↑";
    var names = { players: "players online", capacity: "player capacity", last_seen: "last seen", ip: "IP address" };
    els.sortOrder.setAttribute(
      "aria-label",
      "Sort " + (descending ? "descending" : "ascending") + " by " + (names[searchState.sort] || searchState.sort)
    );
  }

  function bindSearchEvents() {
    els.search.addEventListener("input", function () {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        searchState.query = els.search.value;
        searchState.page = 1;
        syncSearch();
      }, SEARCH_DEBOUNCE_MS);
    });

    els.form.addEventListener("change", function (event) {
      var target = event.target;
      if (!target) return;
      if (target.name === "cracked") searchState.cracked = target.value;
      else if (target.name === "whitelisted") searchState.whitelisted = target.value;
      else if (target.id === "software") searchState.software = target.value;
      else if (target.id === "version") searchState.version = target.value;
      else if (target.id === "country") searchState.country = target.value;
      else if (target.id === "category") searchState.category = target.value;
      else if (target.id === "griefability") searchState.griefability = target.value;
      else if (target.id === "online-only") searchState.onlineOnly = target.checked;
      else return;
      searchState.page = 1;
      syncSearch();
    });

    [els.minPlayers, els.maxPlayers].forEach(function (input) {
      input.addEventListener("input", function () {
        window.clearTimeout(input._timer);
        input._timer = window.setTimeout(function () {
          searchState.minPlayers = parseCount(els.minPlayers.value);
          searchState.maxPlayers = parseCount(els.maxPlayers.value);
          searchState.page = 1;
          syncSearch();
        }, SEARCH_DEBOUNCE_MS);
      });
    });

    els.sort.addEventListener("change", function () {
      searchState.sort = els.sort.value;
      searchState.page = 1;
      syncSearch();
    });

    els.sortOrder.addEventListener("click", function () {
      searchState.order = searchState.order === "desc" ? "asc" : "desc";
      searchState.page = 1;
      syncSearch();
    });

    els.clear.addEventListener("click", function () {
      searchState.query = "";
      searchState.cracked = "any";
      searchState.whitelisted = "any";
      searchState.software = "";
      searchState.version = "";
      searchState.country = "";
      searchState.category = "";
      searchState.onlineOnly = false;
      searchState.minPlayers = null;
      searchState.maxPlayers = null;
      searchState.sort = "players";
      searchState.order = "desc";
      searchState.page = 1;
      applyControlsFromState();
      syncSearch();
    });

    els.pagination.addEventListener("click", function (event) {
      var button = event.target.closest("[data-page]");
      if (!button) return;
      var page = Number(button.getAttribute("data-page"));
      if (!page || page === searchState.page) return;
      searchState.page = page;
      writeSearchQuery();
      renderResults();
      els.results.scrollIntoView({ block: "start" });
    });
  }

  function filteredServers() {
    var query = searchState.query.trim().toLowerCase();
    return data.all.filter(function (server) {
      if (query && server.haystack.indexOf(query) === -1) return false;
      if (searchState.cracked === "yes" && server.cracked !== true) return false;
      if (searchState.cracked === "no" && server.cracked !== false) return false;
      if (searchState.whitelisted === "yes" && server.whitelisted !== true) return false;
      if (searchState.whitelisted === "no" && server.whitelisted !== false) return false;
      if (searchState.software && server.software !== searchState.software) return false;
      if (searchState.version && server.version !== searchState.version) return false;
      if (searchState.country && server.country !== searchState.country) return false;
      if (searchState.category && server.category !== searchState.category) return false;
      if (searchState.griefability) {
        var gScore = server.griefability || 0;
        if (searchState.griefability === "high" && gScore < 60) return false;
        if (searchState.griefability === "medium" && (gScore < 30 || gScore >= 60)) return false;
        if (searchState.griefability === "low" && gScore >= 30) return false;
      }
      if (searchState.onlineOnly && !(server.playersOnline > 0)) return false;
      var online = server.playersOnline == null ? 0 : server.playersOnline;
      if (searchState.minPlayers != null && online < searchState.minPlayers) return false;
      if (searchState.maxPlayers != null && online > searchState.maxPlayers) return false;
      return true;
    });
  }

  function sortedServers(list) {
    var direction = searchState.order === "asc" ? 1 : -1;
    return list.slice().sort(function (a, b) {
      var cmp = 0;
      if (searchState.sort === "players") {
        if (a.playersOnline == null && b.playersOnline == null) cmp = 0;
        else if (a.playersOnline == null) return 1;
        else if (b.playersOnline == null) return -1;
        else cmp = a.playersOnline - b.playersOnline;
        if (cmp === 0) cmp = (a.playersMax || 0) - (b.playersMax || 0);
      } else if (searchState.sort === "capacity") {
        if (a.playersMax == null && b.playersMax == null) cmp = 0;
        else if (a.playersMax == null) return 1;
        else if (b.playersMax == null) return -1;
        else cmp = a.playersMax - b.playersMax;
      } else if (searchState.sort === "last_seen") {
        if (a.lastSeenMs == null && b.lastSeenMs == null) cmp = 0;
        else if (a.lastSeenMs == null) return 1;
        else if (b.lastSeenMs == null) return -1;
        else cmp = a.lastSeenMs - b.lastSeenMs;
      } else if (searchState.sort === "ip") {
        cmp = compareIp(a, b);
      }
      if (cmp === 0) cmp = (a.address || "").localeCompare(b.address || "");
      return cmp * direction;
    });
  }

  function syncSearch() {
    writeSearchQuery();
    renderSearch();
  }

  function renderSearch() {
    updateSortLabel();
    renderResults();
  }

  function renderResults() {
    var matches = sortedServers(filteredServers());
    var pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE) || 1);
    if (searchState.page > pages) searchState.page = pages;
    if (searchState.page < 1) searchState.page = 1;

    var start = (searchState.page - 1) * PAGE_SIZE;
    var pageItems = matches.slice(start, start + PAGE_SIZE);

    els.count.innerHTML = "";
    if (!matches.length) {
      els.count.appendChild(elem("strong", "", "0"));
      els.count.appendChild(document.createTextNode(" of " + formatNum(data.all.length) + " servers match"));
    } else {
      els.count.appendChild(elem("strong", "", formatNum(matches.length)));
      els.count.appendChild(
        document.createTextNode(
          " of " +
            formatNum(data.all.length) +
            " servers  ·  showing " +
            formatNum(start + 1) +
            "–" +
            formatNum(start + pageItems.length)
        )
      );
    }

    els.list.innerHTML = "";
    if (!pageItems.length) {
      var empty = elem("li", "empty-state");
      empty.appendChild(elem("strong", "", "No servers match"));
      empty.appendChild(document.createTextNode("Try a broader search or clear the filters."));
      els.list.appendChild(empty);
    } else {
      var fragment = document.createDocumentFragment();
      pageItems.forEach(function (server) {
        fragment.appendChild(serverRow(server));
      });
      els.list.appendChild(fragment);
    }

    renderPagination(pages);
  }

  function pageWindow(current, pages) {
    var set = {};
    set[1] = true;
    set[pages] = true;
    for (var page = current - 2; page <= current + 2; page++) {
      if (page >= 1 && page <= pages) set[page] = true;
    }
    var numbers = Object.keys(set)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      });
    var out = [];
    var previous = 0;
    numbers.forEach(function (number) {
      if (previous && number - previous > 1) out.push("…");
      out.push(number);
      previous = number;
    });
    return out;
  }

  function renderPagination(pages) {
    els.pagination.innerHTML = "";
    if (pages <= 1) return;

    function addButton(label, page, options) {
      options = options || {};
      var button = elem("button", "btn", label);
      button.type = "button";
      if (options.disabled) button.disabled = true;
      else button.setAttribute("data-page", String(page));
      if (options.current) button.setAttribute("aria-current", "page");
      if (options.aria) button.setAttribute("aria-label", options.aria);
      els.pagination.appendChild(button);
    }

    addButton("Prev", searchState.page - 1, { disabled: searchState.page <= 1, aria: "Previous page" });
    pageWindow(searchState.page, pages).forEach(function (page) {
      if (page === "…") {
        var ellipsis = elem("span", "page-ellipsis", "…");
        ellipsis.setAttribute("aria-hidden", "true");
        els.pagination.appendChild(ellipsis);
      } else {
        addButton(String(page), page, { current: page === searchState.page, aria: "Page " + page });
      }
    });
    addButton("Next", searchState.page + 1, { disabled: searchState.page >= pages, aria: "Next page" });
  }

  function initSearch() {
    els.form = $("filters-form");
    if (!els.form) return;
    els.search = $("search");
    els.software = $("software");
    els.version = $("version");
    els.country = $("country");
    els.category = $("category");
    els.griefability = $("griefability");
    els.onlineOnly = $("online-only");
    els.minPlayers = $("min-players");
    els.maxPlayers = $("max-players");
    els.sort = $("sort");
    els.sortOrder = $("sort-order");
    els.sortOrderLabel = $("sort-order-label");
    els.clear = $("clear-filters");
    els.list = $("server-list");
    els.count = $("results-count");
    els.pagination = $("pagination");
    els.results = $("results");

    readSearchQuery();
    populateFilterOptions();
    applyControlsFromState();
    bindSearchEvents();
    renderSearch();
    writeSearchQuery();
  }

  /* ------------------------------------------------------------------ */
  /* Players                                                             */
  /* ------------------------------------------------------------------ */

  var playerState = {
    query: "",
    onlineOnly: false,
    page: 1,
  };

  function readPlayerQuery() {
    var params = new URLSearchParams(window.location.search);
    playerState.query = params.get("q") || "";
    playerState.onlineOnly = params.get("online") === "1" || params.get("online") === "true";
    var page = parseInt(params.get("page") || "1", 10);
    playerState.page = !isNaN(page) && page > 0 ? page : 1;
  }

  function writePlayerQuery() {
    var params = new URLSearchParams();
    if (playerState.query) params.set("q", playerState.query);
    if (playerState.onlineOnly) params.set("online", "1");
    if (playerState.page > 1) params.set("page", String(playerState.page));
    var query = params.toString();
    var next = window.location.pathname + (query ? "?" + query : "") + window.location.hash;
    var current = window.location.pathname + window.location.search + window.location.hash;
    if (next !== current) history.replaceState(null, "", next);
  }

  function filterPlayers() {
    var query = playerState.query.trim().toLowerCase();
    return data.playerNames.filter(function (name) {
      if (query && name.toLowerCase().indexOf(query) === -1) return false;
      var entry = data.players[name];
      if (playerState.onlineOnly && !(entry && entry.online > 0)) return false;
      return true;
    });
  }

  function playerItem(name) {
    var entry = data.players[name];
    var row = elem("li", "player");
    row.appendChild(playerAvatar(name, 40));
    var nameNode = elem("span", "player-name", name);
    row.appendChild(nameNode);
    var meta = elem("div", "player-meta");
    meta.appendChild(
      elem("span", "player-count", formatNum(entry.count) + " server" + (entry.count === 1 ? "" : "s"))
    );
    if (entry.online > 0) {
      meta.appendChild(elem("span", "player-online badge badge-online-mode", entry.online + " online now"));
    }
    row.appendChild(meta);
    row.appendChild(
      linkEl("player.html?player=" + encodeURIComponent(name), "btn btn-view", "Servers")
    );
    return row;
  }

  function renderPlayers() {
    var names = filterPlayers();
    names.sort(function (a, b) {
      var aEntry = data.players[a];
      var bEntry = data.players[b];
      var cmp = bEntry.count - aEntry.count;
      if (cmp !== 0) return cmp;
      return a.toLowerCase().localeCompare(b.toLowerCase());
    });
    var pages = Math.max(1, Math.ceil(names.length / PAGE_SIZE) || 1);
    if (playerState.page > pages) playerState.page = pages;
    if (playerState.page < 1) playerState.page = 1;

    var start = (playerState.page - 1) * PAGE_SIZE;
    var pageItems = names.slice(start, start + PAGE_SIZE);

    var count = $("player-results-count");
    if (count) {
      count.innerHTML = "";
      if (!names.length) {
        count.appendChild(elem("strong", "", "0"));
        count.appendChild(document.createTextNode(" of " + formatNum(data.playerNames.length) + " players"));
      } else {
        count.appendChild(elem("strong", "", formatNum(names.length)));
        count.appendChild(
          document.createTextNode(
            " of " + formatNum(data.playerNames.length) + " players  ·  showing " +
            formatNum(start + 1) + "–" + formatNum(start + pageItems.length)
          )
        );
      }
    }

    var list = $("player-results-list");
    if (list) {
      list.innerHTML = "";
      if (!pageItems.length) {
        var empty = elem("li", "empty-state");
        empty.appendChild(elem("strong", "", "No players match"));
        empty.appendChild(document.createTextNode("Try a broader search or clear the filters."));
        list.appendChild(empty);
      } else {
        var fragment = document.createDocumentFragment();
        pageItems.forEach(function (name) {
          fragment.appendChild(playerItem(name));
        });
        list.appendChild(fragment);
      }
    }

    renderPlayerPagination(pages);
  }

  function renderPlayerPagination(pages) {
    var node = $("player-pagination");
    if (!node) return;
    node.innerHTML = "";
    if (pages <= 1) return;

    function addButton(label, page, options) {
      options = options || {};
      var button = elem("button", "btn", label);
      button.type = "button";
      if (options.disabled) button.disabled = true;
      else button.setAttribute("data-page", String(page));
      if (options.current) button.setAttribute("aria-current", "page");
      if (options.aria) button.setAttribute("aria-label", options.aria);
      node.appendChild(button);
    }

    addButton("Prev", playerState.page - 1, { disabled: playerState.page <= 1, aria: "Previous page" });
    pageWindow(playerState.page, pages).forEach(function (page) {
      if (page === "…") {
        var ellipsis = elem("span", "page-ellipsis", "…");
        ellipsis.setAttribute("aria-hidden", "true");
        node.appendChild(ellipsis);
      } else {
        addButton(String(page), page, { current: page === playerState.page, aria: "Page " + page });
      }
    });
    addButton("Next", playerState.page + 1, { disabled: playerState.page >= pages, aria: "Next page" });
  }

  function bindPlayerEvents() {
    var search = $("player-search");
    var form = $("player-filters-form");
    var clear = $("clear-player-filters");
    var onlineOnly = $("player-online-only");
    var pagination = $("player-pagination");

    if (search) {
      search.addEventListener("input", function () {
        window.clearTimeout(searchTimer);
        searchTimer = window.setTimeout(function () {
          playerState.query = search.value;
          playerState.page = 1;
          writePlayerQuery();
          renderPlayers();
        }, SEARCH_DEBOUNCE_MS);
      });
    }
    if (form) {
      form.addEventListener("change", function (event) {
        var target = event.target;
        if (!target) return;
        if (target.id === "player-online-only") {
          playerState.onlineOnly = target.checked;
          playerState.page = 1;
          writePlayerQuery();
          renderPlayers();
        }
      });
    }
    if (clear) {
      clear.addEventListener("click", function () {
        playerState.query = "";
        playerState.onlineOnly = false;
        playerState.page = 1;
        if (search) search.value = "";
        if (onlineOnly) onlineOnly.checked = false;
        writePlayerQuery();
        renderPlayers();
      });
    }
    if (pagination) {
      pagination.addEventListener("click", function (event) {
        var button = event.target.closest("[data-page]");
        if (!button) return;
        var page = Number(button.getAttribute("data-page"));
        if (!page || page === playerState.page) return;
        playerState.page = page;
        writePlayerQuery();
        renderPlayers();
        var results = $("results");
        if (results) results.scrollIntoView({ block: "start" });
      });
    }
  }

  function initPlayers() {
    readPlayerQuery();
    bindPlayerEvents();
    renderPlayers();
    writePlayerQuery();
  }

  /* ------------------------------------------------------------------ */
  /* Player detail                                                       */
  /* ------------------------------------------------------------------ */

  function initPlayerPage() {
    var player = decodeURIComponent(new URLSearchParams(window.location.search).get("player") || "");
    var view = $("player-view");
    var missing = $("player-missing");
    var crumb = $("crumb-player");
    var heading = $("detail-player");
    var meta = $("detail-player-meta");
    var list = $("detail-servers-list");
    var section = $("servers-section");

    if (crumb) crumb.textContent = player || "Player";
    if (!player || !data.players[player]) {
      if (view) view.hidden = true;
      if (missing) missing.hidden = false;
      setText("missing-player", player || "(no player given)");
      document.title = "Player not found — The MineScanner";
      return;
    }

    var entry = data.players[player];
    if (view) view.hidden = false;
    if (missing) missing.hidden = true;
    document.title = player + " — The MineScanner";
    if (heading) heading.textContent = player;
    if (meta) {
      meta.innerHTML = "";
      meta.appendChild(badge("badge-seen", formatNum(entry.count) + " server" + (entry.count === 1 ? "" : "s")));
      if (entry.online > 0) {
        meta.appendChild(badge("badge-online-mode", entry.online + " online now"));
      }
    }

    var avatarBox = $("detail-player-avatar");
    if (avatarBox) {
      avatarBox.innerHTML = "";
      avatarBox.appendChild(playerAvatar(player, 80));
      avatarBox.className = "detail-favicon";
    }

    if (list && section) {
      var servers = entry.servers
        .map(function (index) {
          return data.all[index];
        })
        .sort(function (a, b) {
          return (b.playersOnline || 0) - (a.playersOnline || 0);
        });

      list.innerHTML = "";
      if (!servers.length) {
        section.hidden = true;
      } else {
        section.hidden = false;
        servers.forEach(function (server) {
          var row = elem("li", "server");
          var main = elem("div", "server-main");
          var top = elem("div", "server-top");
          var link = linkEl(serverHref(server), "server-addr", server.address || server.ip || "Unknown address");
          top.appendChild(link);
          var copy = elem("button", "btn btn-copy", "Copy IP");
          copy.type = "button";
          copy.setAttribute("data-copy", server.address || "");
          copy.setAttribute("aria-label", "Copy address " + (server.address || ""));
          copy.disabled = !server.address;
          top.appendChild(copy);
          main.appendChild(top);
          var sub = [server.software, server.version].filter(Boolean).join(" · ");
          if (sub) main.appendChild(elem("span", "card-sub", sub));
          main.appendChild(metaBadges(server));
          row.appendChild(main);
          var stats = elem("div", "server-stats");
          stats.appendChild(elem("div", "player-count", playerText(server)));
          stats.appendChild(playerBar(server));
          row.appendChild(stats);
          list.appendChild(row);
        });
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Categories                                                          */
  /* ------------------------------------------------------------------ */

  function initCategories() {
    var list = $("category-list");
    var total = $("category-total");
    if (!list) return;
    var counts = {};
    data.all.forEach(function (server) {
      var key = server.category || "uncategorized";
      counts[key] = (counts[key] || 0) + 1;
    });
    var keys = Object.keys(counts).sort(function (a, b) {
      return counts[b] - counts[a] || a.localeCompare(b);
    });
    if (total) total.textContent = formatNum(data.all.length);
    list.innerHTML = "";
    keys.forEach(function (key, order) {
      var item = elem("li", "rank-item");
      var label = key === "uncategorized" ? "Uncategorized" : (CATEGORY_LABELS[key] || key);
      var link = linkEl("search.html?category=" + encodeURIComponent(key), "rank-name", label);
      item.appendChild(elem("span", "rank-index", String(order + 1)));
      item.appendChild(link);
      item.appendChild(
        elem("span", "rank-value", formatNum(counts[key]) + " server" + (counts[key] === 1 ? "" : "s"))
      );
      list.appendChild(item);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Server detail                                                       */
  /* ------------------------------------------------------------------ */

  function renderServerPage() {
    var address = new URLSearchParams(window.location.search).get("address") || "";
    var server = null;
    for (var i = 0; i < data.all.length; i++) {
      if (data.all[i].address === address) {
        server = data.all[i];
        break;
      }
    }

    var view = $("server-view");
    var missing = $("server-missing");

    if (!server) {
      if (view) view.hidden = true;
      if (missing) missing.hidden = false;
      setText("missing-address", address || "(no address given)");
      setText("crumb-address", address || "Not found");
      document.title = "Server not found — The MineScanner";
      return;
    }

    if (view) view.hidden = false;
    if (missing) missing.hidden = true;
    document.title = (server.address || server.ip) + " — The MineScanner";
    setText("crumb-address", server.address || server.ip);

    var favicon = $("detail-favicon");
    if (favicon) {
      favicon.innerHTML = "";
      favicon.appendChild(faviconNode(server));
    }
    setText("detail-address", server.address || server.ip || "Unknown address");
    setText("detail-address-plain", server.address || "Unknown");

    var copy = $("detail-copy");
    if (copy) {
      copy.setAttribute("data-copy", server.address || "");
      copy.disabled = !server.address;
    }

    var badges = $("detail-badges");
    if (badges) {
      badges.innerHTML = "";
      if (server.cracked === true) badges.appendChild(badge("badge-cracked", "Offline mode"));
      else if (server.cracked === false) badges.appendChild(badge("badge-online-mode", "Online mode"));
      if (server.whitelisted === true) badges.appendChild(badge("badge-whitelist", "Whitelisted"));
      else if (server.whitelisted === false) badges.appendChild(badge("badge-open", "No whitelist"));
      if (server.country) {
        badges.appendChild(badge("badge-country", countryFlag(server.country) + " " + (countryName(server.country) || server.country)));
      }
      badges.appendChild(badge("badge-grief", griefabilityLabel(server.griefability) + " grief"));
      badges.appendChild(seenBadge(server));
    }

    setText("detail-players", playerText(server));
    var bar = $("detail-bar");
    if (bar) {
      var replacement = playerBar(server);
      bar.parentNode.replaceChild(replacement, bar);
      replacement.id = "detail-bar";
    }

    var motdBox = $("detail-motd");
    if (motdBox) {
      motdBox.innerHTML = "";
      motdBox.appendChild(renderMotd(server.motd));
    }

    var playersSection = $("players-section");
    var playersList = $("detail-players-list");
    if (playersSection && playersList) {
      playersList.innerHTML = "";
      if (server.playersSample.length) {
        playersSection.hidden = false;
        server.playersSample.forEach(function (name) {
          playersList.appendChild(elem("li", "player-chip", name));
        });
      } else {
        playersSection.hidden = true;
      }
    }

    setText("detail-version", server.version || "Unknown");
    setText("detail-software", server.software || "Unknown");
    setText(
      "detail-country",
      server.country ? countryFlag(server.country) + " " + (countryName(server.country) || server.country) : "Unknown"
    );
    setText(
      "detail-mode",
      server.cracked === true ? "Offline mode (no Mojang authentication)" : server.cracked === false ? "Online mode" : "Unknown"
    );
    setText("detail-whitelist", server.whitelisted === true ? "Whitelisted" : server.whitelisted === false ? "Not whitelisted" : "Unknown");
    setText("detail-count", playerText(server));
    if (server.lastSeenMs != null) {
      var seen = new Date(server.lastSeenMs);
      setText("detail-lastseen", formatAbsolute(seen) + " (" + formatRelative(seen) + ")");
    } else {
      setText("detail-lastseen", "Unknown");
    }

    renderRelated(server);
  }

  function renderRelated(server) {
    var section = $("related-section");
    var grid = $("related");
    if (!section || !grid || !server.software) {
      if (section) section.hidden = true;
      return;
    }
    var related = data.all
      .filter(function (candidate) {
        return candidate.software === server.software && candidate.id !== server.id;
      })
      .sort(function (a, b) {
        return (b.playersOnline || 0) - (a.playersOnline || 0);
      })
      .slice(0, 3);

    if (!related.length) {
      section.hidden = true;
      return;
    }

    section.hidden = false;
    setText("related-heading", "More " + server.software + " servers");
    var link = $("related-link");
    if (link) link.href = "search.html?software=" + encodeURIComponent(server.software);
    grid.innerHTML = "";
    related.forEach(function (candidate) {
      grid.appendChild(serverCard(candidate));
    });
  }

  /* ------------------------------------------------------------------ */
  /* Rankings                                                            */
  /* ------------------------------------------------------------------ */

  function rankBy(valueFn, limit) {
    return data.all
      .filter(function (server) {
        var value = valueFn(server);
        return value != null && !isNaN(value);
      })
      .sort(function (a, b) {
        return valueFn(b) - valueFn(a);
      })
      .slice(0, limit);
  }

  function fillRankList(id, servers, valueFn) {
    var list = $(id);
    if (!list) return;
    list.innerHTML = "";
    if (!servers.length) {
      list.appendChild(elem("li", "empty-note", "No data in this snapshot."));
      return;
    }
    servers.forEach(function (server, index) {
      list.appendChild(rankItem(server, index + 1, valueFn(server)));
    });
  }

  function renderRankings() {
    fillRankList(
      "rank-players",
      rankBy(function (server) {
        return server.playersOnline;
      }, 10),
      function (server) {
        return formatNum(server.playersOnline) + " online";
      }
    );
    fillRankList(
      "rank-capacity",
      rankBy(function (server) {
        return server.playersMax;
      }, 10),
      function (server) {
        return formatNum(server.playersMax) + " slots";
      }
    );
    fillRankList(
      "rank-recent",
      rankBy(function (server) {
        return server.lastSeenMs;
      }, 10),
      function (server) {
        return formatRelative(new Date(server.lastSeenMs));
      }
    );
  }

  /* ------------------------------------------------------------------ */
  /* Bootstrap                                                           */
  /* ------------------------------------------------------------------ */

  function init() {
    var page = document.body.getAttribute("data-page") || "";
    loadData()
      .then(function () {
        wireChrome();
        if (page === "home") renderHome();
        else if (page === "search") initSearch();
        else if (page === "players") initPlayers();
        else if (page === "player") initPlayerPage();
        else if (page === "categories") initCategories();
        else if (page === "server") renderServerPage();
        else if (page === "rankings") renderRankings();
      })
      .catch(function () {
        /* loadData already surfaced the error banner */
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
