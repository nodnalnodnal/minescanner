(function () {
  "use strict";

  var PAGE_SIZE = 50;
  var DATA_URL = "data/servers.json";
  var SEARCH_DEBOUNCE_MS = 200;

  var MC_COLORS = {
    "0": "#000000",
    "1": "#0000aa",
    "2": "#00aa00",
    "3": "#00aaaa",
    "4": "#aa0000",
    "5": "#aa00aa",
    "6": "#ffaa00",
    "7": "#aaaaaa",
    "8": "#555555",
    "9": "#5555ff",
    a: "#55ff55",
    b: "#55ffff",
    c: "#ff5555",
    d: "#ff55ff",
    e: "#ffff55",
    f: "#ffffff",
  };

  var state = {
    all: [],
    generatedAt: null,
    example: false,
    query: "",
    cracked: "any",
    whitelisted: "any",
    software: "",
    version: "",
    onlineOnly: false,
    minPlayers: 0,
    sort: "players",
    order: "desc",
    page: 1,
    loaded: false,
  };

  var els = {};
  var searchTimer = null;
  var toastTimer = null;

  function $(id) {
    return document.getElementById(id);
  }

  function ready() {
    els.search = $("search");
    els.software = $("software");
    els.version = $("version");
    els.onlineOnly = $("online-only");
    els.minPlayers = $("min-players");
    els.sort = $("sort");
    els.sortOrder = $("sort-order");
    els.sortOrderLabel = $("sort-order-label");
    els.clear = $("clear-filters");
    els.list = $("server-list");
    els.count = $("results-count");
    els.pagination = $("pagination");
    els.lastUpdated = $("last-updated");
    els.exampleBanner = $("example-banner");
    els.loadError = $("load-error");
    els.toast = $("toast");
    els.form = $("filters-form");
    els.results = $("results");

    bindEvents();
    loadData();
  }

  function bindEvents() {
    els.search.addEventListener("input", function () {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        state.query = els.search.value;
        state.page = 1;
        syncAndRender();
      }, SEARCH_DEBOUNCE_MS);
    });

    els.form.addEventListener("change", function (event) {
      var t = event.target;
      if (!t) return;
      if (t.name === "cracked") {
        state.cracked = t.value;
      } else if (t.name === "whitelisted") {
        state.whitelisted = t.value;
      } else if (t.id === "software") {
        state.software = t.value;
      } else if (t.id === "version") {
        state.version = t.value;
      } else if (t.id === "online-only") {
        state.onlineOnly = t.checked;
      } else if (t.id === "min-players") {
        state.minPlayers = parseMinPlayers(t.value);
      } else {
        return;
      }
      state.page = 1;
      syncAndRender();
    });

    els.minPlayers.addEventListener("input", function () {
      window.clearTimeout(els.minPlayers._t);
      els.minPlayers._t = window.setTimeout(function () {
        state.minPlayers = parseMinPlayers(els.minPlayers.value);
        state.page = 1;
        syncAndRender();
      }, SEARCH_DEBOUNCE_MS);
    });

    els.sort.addEventListener("change", function () {
      state.sort = els.sort.value;
      state.page = 1;
      syncAndRender();
    });

    els.sortOrder.addEventListener("click", function () {
      state.order = state.order === "desc" ? "asc" : "desc";
      state.page = 1;
      syncAndRender();
    });

    els.clear.addEventListener("click", function () {
      clearFilters();
    });

    els.pagination.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-page]");
      if (!btn) return;
      var page = Number(btn.getAttribute("data-page"));
      if (!page || page === state.page) return;
      state.page = page;
      writeQuery();
      renderListOnly();
      els.results.scrollIntoView({ block: "start" });
    });

    els.list.addEventListener("click", function (event) {
      var btn = event.target.closest("[data-copy]");
      if (!btn) return;
      copyText(btn.getAttribute("data-copy"), btn);
    });

    document.addEventListener("keydown", function (event) {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      var tag = (event.target && event.target.tagName) || "";
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || event.target.isContentEditable) {
        return;
      }
      event.preventDefault();
      els.search.focus();
      els.search.select();
    });
  }

  function parseMinPlayers(value) {
    var n = parseInt(String(value), 10);
    if (isNaN(n) || n < 0) return 0;
    return n;
  }

  function loadData() {
    fetch(DATA_URL, { cache: "no-cache" })
      .then(function (res) {
        if (!res.ok) throw new Error("Could not load " + DATA_URL + " (" + res.status + ")");
        return res.json();
      })
      .then(function (data) {
        ingest(data);
        readQuery();
        applyControlsFromState();
        populateFilterOptions();
        applyControlsFromState();
        state.loaded = true;
        render();
        writeQuery();
      })
      .catch(function (err) {
        els.loadError.hidden = false;
        els.loadError.textContent =
          "The server list could not be loaded. Check that data/servers.json is available. (" +
          (err && err.message ? err.message : "unknown error") +
          ")";
        els.count.textContent = "Unable to load servers.";
        els.lastUpdated.textContent = "Scan data unavailable";
      });
  }

  function ingest(data) {
    var raw = data && Array.isArray(data.servers) ? data.servers : Array.isArray(data) ? data : [];
    state.generatedAt = data && data.generated_at ? data.generated_at : null;
    state.example = !!(data && data.example === true);
    state.all = raw.map(normalizeServer);

    if (state.example) {
      els.exampleBanner.hidden = false;
    }

    if (state.generatedAt) {
      var parsed = new Date(state.generatedAt);
      if (!isNaN(parsed.getTime())) {
        els.lastUpdated.innerHTML = "";
        els.lastUpdated.appendChild(document.createTextNode("Last updated "));
        var time = document.createElement("time");
        time.dateTime = parsed.toISOString();
        time.textContent = formatAbsolute(parsed) + " (" + formatRelative(parsed) + ")";
        time.title = parsed.toISOString();
        els.lastUpdated.appendChild(time);
      } else {
        els.lastUpdated.textContent = "Last updated " + String(state.generatedAt);
      }
    } else {
      els.lastUpdated.textContent = "Last updated time unknown";
    }
  }

  function normalizeServer(s, index) {
    var rec = s && typeof s === "object" ? s : {};
    var ip = rec.ip != null ? String(rec.ip) : "";
    var port = rec.port != null && rec.port !== "" ? Number(rec.port) : null;
    if (port != null && (isNaN(port) || port <= 0 || port > 65535)) port = null;
    var motd = extractMotd(rec.motd);
    var online = rec.players_online != null && rec.players_online !== "" ? Number(rec.players_online) : null;
    if (online != null && isNaN(online)) online = null;
    var max = rec.players_max != null && rec.players_max !== "" ? Number(rec.players_max) : null;
    if (max != null && isNaN(max)) max = null;
    var version = rec.version != null ? String(rec.version) : "";
    var software = rec.software != null ? String(rec.software) : rec.modded != null ? String(rec.modded) : "";
    var country = rec.country != null ? String(rec.country) : "";
    var lastSeen = rec.last_seen != null ? String(rec.last_seen) : "";
    var lastSeenMs = lastSeen ? Date.parse(lastSeen) : NaN;
    var cracked = typeof rec.cracked === "boolean" ? rec.cracked : null;
    var whitelisted = typeof rec.whitelisted === "boolean" ? rec.whitelisted : null;
    var address = ip ? (port != null ? ip + ":" + port : ip) : "";
    var haystack = [
      ip,
      port != null ? String(port) : "",
      address,
      stripMotd(motd),
      version,
      software,
      country,
    ]
      .join(" ")
      .toLowerCase();

    return {
      id: index,
      ip: ip,
      port: port,
      address: address,
      motd: motd,
      playersOnline: online,
      playersMax: max,
      version: version,
      software: software,
      country: country,
      lastSeen: lastSeen,
      lastSeenMs: isNaN(lastSeenMs) ? null : lastSeenMs,
      cracked: cracked,
      whitelisted: whitelisted,
      favicon: sanitizeFavicon(rec.favicon),
      haystack: haystack,
    };
  }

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
    var v = value.trim();
    if (!v) return null;
    if (/^data:image\/(png|jpeg|jpg|gif|webp|bmp|x-icon);base64,/i.test(v)) return v;
    if (/^[A-Za-z0-9+/]+=*$/.test(v) && v.length >= 24) {
      return "data:image/png;base64," + v;
    }
    return null;
  }

  function stripMotd(text) {
    if (!text) return "";
    return String(text)
      .replace(/§x(?:§[0-9a-fA-F]){6}/g, "")
      .replace(/[§&][0-9a-fk-orA-FK-OR]/g, "")
      .replace(/&#[0-9a-fA-F]{6}/g, "")
      .replace(/§/g, "");
  }

  /* MOTD rendering: build DOM nodes only, never assign untrusted HTML. */
  function renderMotd(text) {
    var wrap = document.createElement("p");
    wrap.className = "motd";
    if (!text) {
      wrap.textContent = "No MOTD";
      wrap.style.color = "var(--text-faint)";
      return wrap;
    }

    var current = defaultStyle();
    var buffer = "";

    function flush() {
      if (!buffer) return;
      var span = document.createElement("span");
      applyStyle(span, current);
      span.textContent = buffer;
      wrap.appendChild(span);
      buffer = "";
    }

    var i = 0;
    var s = String(text);
    while (i < s.length) {
      var ch = s.charAt(i);
      if ((ch === "§" || ch === "&") && i + 1 < s.length) {
        var code = s.charAt(i + 1).toLowerCase();
        if (ch === "§" && code === "x") {
          var hex = readLegacyHex(s, i);
          if (hex) {
            flush();
            current = defaultStyle();
            current.color = hex;
            i += 14;
            continue;
          }
        }
        if (ch === "&" && s.charAt(i + 1) === "#" && /^[0-9a-fA-F]{6}/.test(s.slice(i + 2))) {
          flush();
          current = defaultStyle();
          current.color = "#" + s.slice(i + 2, i + 8);
          i += 8;
          continue;
        }
        if (MC_COLORS[code]) {
          flush();
          current = defaultStyle();
          current.color = MC_COLORS[code];
          i += 2;
          continue;
        }
        if (code === "r") {
          flush();
          current = defaultStyle();
          i += 2;
          continue;
        }
        if (code === "l") {
          flush();
          current.bold = true;
          i += 2;
          continue;
        }
        if (code === "o") {
          flush();
          current.italic = true;
          i += 2;
          continue;
        }
        if (code === "n") {
          flush();
          current.underline = true;
          i += 2;
          continue;
        }
        if (code === "m") {
          flush();
          current.strike = true;
          i += 2;
          continue;
        }
        if (code === "k") {
          flush();
          current.obfuscated = true;
          i += 2;
          continue;
        }
      }
      buffer += ch;
      i += 1;
    }
    flush();
    return wrap;
  }

  function readLegacyHex(s, i) {
    // §x§R§R§G§G§B§B
    if (i + 13 >= s.length) return null;
    var out = "";
    for (var n = 0; n < 6; n++) {
      if (s.charAt(i + 2 + n * 2) !== "§") return null;
      var h = s.charAt(i + 3 + n * 2);
      if (!/[0-9a-fA-F]/.test(h)) return null;
      out += h;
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

  function applyStyle(el, st) {
    if (st.color) el.style.color = st.color;
    if (st.bold) el.style.fontWeight = "700";
    if (st.italic) el.style.fontStyle = "italic";
    var dec = [];
    if (st.underline) dec.push("underline");
    if (st.strike) dec.push("line-through");
    if (dec.length) el.style.textDecoration = dec.join(" ");
    if (st.obfuscated) el.classList.add("mc-obfuscated");
  }

  function readQuery() {
    var params = new URLSearchParams(window.location.search);
    state.query = params.get("q") || "";
    state.cracked = normalizeTri(params.get("cracked"));
    state.whitelisted = normalizeTri(params.get("whitelisted"));
    state.software = params.get("software") || "";
    state.version = params.get("version") || "";
    state.onlineOnly = params.get("online") === "1" || params.get("online") === "true";
    state.minPlayers = parseMinPlayers(params.get("min_players") || "0");
    var sort = params.get("sort") || "players";
    state.sort = sort === "last_seen" || sort === "ip" || sort === "players" ? sort : "players";
    state.order = params.get("order") === "asc" ? "asc" : "desc";
    var page = parseInt(params.get("page") || "1", 10);
    state.page = !isNaN(page) && page > 0 ? page : 1;
  }

  function normalizeTri(value) {
    if (value === "yes" || value === "true" || value === "1") return "yes";
    if (value === "no" || value === "false" || value === "0") return "no";
    return "any";
  }

  function writeQuery() {
    var params = new URLSearchParams();
    if (state.query) params.set("q", state.query);
    if (state.cracked !== "any") params.set("cracked", state.cracked);
    if (state.whitelisted !== "any") params.set("whitelisted", state.whitelisted);
    if (state.software) params.set("software", state.software);
    if (state.version) params.set("version", state.version);
    if (state.onlineOnly) params.set("online", "1");
    if (state.minPlayers > 0) params.set("min_players", String(state.minPlayers));
    if (state.sort !== "players") params.set("sort", state.sort);
    if (state.order !== "desc") params.set("order", state.order);
    if (state.page > 1) params.set("page", String(state.page));
    var qs = params.toString();
    var next = window.location.pathname + (qs ? "?" + qs : "") + window.location.hash;
    var current = window.location.pathname + window.location.search + window.location.hash;
    if (next !== current) {
      history.replaceState(null, "", next);
    }
  }

  function applyControlsFromState() {
    els.search.value = state.query;
    var cracked = els.form.querySelector('input[name="cracked"][value="' + state.cracked + '"]');
    if (cracked) cracked.checked = true;
    var wl = els.form.querySelector('input[name="whitelisted"][value="' + state.whitelisted + '"]');
    if (wl) wl.checked = true;
    ensureSelectValue(els.software, state.software, state.software);
    ensureSelectValue(els.version, state.version, state.version);
    els.onlineOnly.checked = state.onlineOnly;
    els.minPlayers.value = state.minPlayers > 0 ? String(state.minPlayers) : "";
    els.sort.value = state.sort;
    updateSortOrderLabel();
  }

  function ensureSelectValue(select, value, label) {
    if (!value) {
      select.value = "";
      return;
    }
    var exists = Array.prototype.some.call(select.options, function (o) {
      return o.value === value;
    });
    if (!exists) {
      var opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label || value;
      select.appendChild(opt);
    }
    select.value = value;
  }

  function populateFilterOptions() {
    var softwares = uniqueSorted(
      state.all.map(function (s) {
        return s.software;
      })
    );
    var versions = uniqueVersions(
      state.all.map(function (s) {
        return s.version;
      })
    );
    fillSelect(els.software, softwares, "Any software");
    fillSelect(els.version, versions, "Any version");
  }

  function fillSelect(select, values, anyLabel) {
    var current = select.value;
    select.innerHTML = "";
    var any = document.createElement("option");
    any.value = "";
    any.textContent = anyLabel;
    select.appendChild(any);
    values.forEach(function (v) {
      var opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      select.appendChild(opt);
    });
    if (current) ensureSelectValue(select, current, current);
  }

  function uniqueSorted(values) {
    var seen = Object.create(null);
    var out = [];
    values.forEach(function (v) {
      if (!v) return;
      if (seen[v]) return;
      seen[v] = true;
      out.push(v);
    });
    out.sort(function (a, b) {
      return a.localeCompare(b, undefined, { sensitivity: "base" });
    });
    return out;
  }

  function uniqueVersions(values) {
    var seen = Object.create(null);
    var out = [];
    values.forEach(function (v) {
      if (!v) return;
      if (seen[v]) return;
      seen[v] = true;
      out.push(v);
    });
    out.sort(compareVersions);
    return out;
  }

  function compareVersions(a, b) {
    var pa = String(a).split(/[^\d]+/).map(function (n) {
      return parseInt(n, 10) || 0;
    });
    var pb = String(b).split(/[^\d]+/).map(function (n) {
      return parseInt(n, 10) || 0;
    });
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) {
      var da = pa[i] || 0;
      var db = pb[i] || 0;
      if (da !== db) return da - db;
    }
    return String(a).localeCompare(String(b));
  }

  function clearFilters() {
    state.query = "";
    state.cracked = "any";
    state.whitelisted = "any";
    state.software = "";
    state.version = "";
    state.onlineOnly = false;
    state.minPlayers = 0;
    state.sort = "players";
    state.order = "desc";
    state.page = 1;
    applyControlsFromState();
    syncAndRender();
  }

  function syncAndRender() {
    writeQuery();
    render();
  }

  function filteredServers() {
    var q = state.query.trim().toLowerCase();
    var minP = state.minPlayers;
    var list = state.all.filter(function (s) {
      if (q && s.haystack.indexOf(q) === -1) return false;
      if (state.cracked === "yes" && s.cracked !== true) return false;
      if (state.cracked === "no" && s.cracked !== false) return false;
      if (state.whitelisted === "yes" && s.whitelisted !== true) return false;
      if (state.whitelisted === "no" && s.whitelisted !== false) return false;
      if (state.software && s.software !== state.software) return false;
      if (state.version && s.version !== state.version) return false;
      var online = s.playersOnline == null ? 0 : s.playersOnline;
      if (state.onlineOnly && !(s.playersOnline > 0)) return false;
      if (minP > 0 && online < minP) return false;
      return true;
    });

    var dir = state.order === "asc" ? 1 : -1;
    list.sort(function (a, b) {
      var cmp = 0;
      if (state.sort === "players") {
        var pa = a.playersOnline;
        var pb = b.playersOnline;
        if (pa == null && pb == null) cmp = 0;
        else if (pa == null) return 1;
        else if (pb == null) return -1;
        else cmp = pa - pb;
        if (cmp === 0) cmp = (a.playersMax || 0) - (b.playersMax || 0);
      } else if (state.sort === "last_seen") {
        var ta = a.lastSeenMs;
        var tb = b.lastSeenMs;
        if (ta == null && tb == null) cmp = 0;
        else if (ta == null) return 1;
        else if (tb == null) return -1;
        else cmp = ta - tb;
      } else if (state.sort === "ip") {
        cmp = compareIp(a, b);
      }
      if (cmp === 0) cmp = (a.address || "").localeCompare(b.address || "");
      return cmp * dir;
    });
    return list;
  }

  function compareIp(a, b) {
    var ia = parseIpv4(a.ip);
    var ib = parseIpv4(b.ip);
    if (ia != null && ib != null) {
      if (ia !== ib) return ia - ib;
      return (a.port || 0) - (b.port || 0);
    }
    if (ia != null) return -1;
    if (ib != null) return 1;
    return (a.ip || "").localeCompare(b.ip || "", undefined, { numeric: true });
  }

  function parseIpv4(ip) {
    if (!ip) return null;
    var m = String(ip).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    var n = 0;
    for (var i = 1; i <= 4; i++) {
      var o = Number(m[i]);
      if (o > 255) return null;
      n = n * 256 + o;
    }
    return n;
  }

  function render() {
    updateSortOrderLabel();
    renderListOnly();
  }

  function renderListOnly() {
    var allCount = state.all.length;
    var matches = filteredServers();
    var pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE) || 1);
    if (state.page > pages) state.page = pages;
    if (state.page < 1) state.page = 1;

    var start = (state.page - 1) * PAGE_SIZE;
    var pageItems = matches.slice(start, start + PAGE_SIZE);

    els.count.innerHTML = "";
    if (!matches.length) {
      var zero = document.createElement("strong");
      zero.textContent = "0";
      els.count.appendChild(zero);
      els.count.appendChild(document.createTextNode(" of " + formatNum(allCount) + " servers match"));
    } else {
      var shownFrom = start + 1;
      var shownTo = start + pageItems.length;
      var strong = document.createElement("strong");
      strong.textContent = formatNum(matches.length);
      els.count.appendChild(strong);
      els.count.appendChild(
        document.createTextNode(
          " of " +
            formatNum(allCount) +
            " servers  ·  showing " +
            formatNum(shownFrom) +
            "–" +
            formatNum(shownTo)
        )
      );
    }

    els.list.innerHTML = "";
    if (!pageItems.length) {
      var empty = document.createElement("li");
      empty.className = "empty-state";
      empty.innerHTML = "<strong>No servers match</strong>Try a broader search or clear the filters.";
      els.list.appendChild(empty);
    } else {
      var frag = document.createDocumentFragment();
      pageItems.forEach(function (s) {
        frag.appendChild(renderServer(s));
      });
      els.list.appendChild(frag);
    }

    renderPagination(pages);
  }

  function renderServer(s) {
    var li = document.createElement("li");
    li.className = "server";

    if (s.favicon) {
      var img = document.createElement("img");
      img.className = "server-favicon";
      img.src = s.favicon;
      img.alt = "";
      img.width = 64;
      img.height = 64;
      img.decoding = "async";
      img.addEventListener("error", function () {
        img.replaceWith(placeholderIcon());
      });
      li.appendChild(img);
    } else {
      li.appendChild(placeholderIcon());
    }

    var main = document.createElement("div");
    main.className = "server-main";

    var top = document.createElement("div");
    top.className = "server-top";

    var addr = document.createElement("span");
    addr.className = "server-addr";
    addr.textContent = s.address || "Unknown address";
    top.appendChild(addr);

    if (s.address) {
      var copy = document.createElement("button");
      copy.type = "button";
      copy.className = "btn btn-copy";
      copy.setAttribute("data-copy", s.address);
      copy.setAttribute("aria-label", "Copy address " + s.address);
      copy.textContent = "Copy IP";
      top.appendChild(copy);
    }

    main.appendChild(top);
    main.appendChild(renderMotd(s.motd));

    var meta = document.createElement("div");
    meta.className = "server-meta";

    if (s.software) meta.appendChild(badge("badge-software", s.software));
    if (s.version) meta.appendChild(badge("badge-version", s.version));

    if (s.cracked === true) meta.appendChild(badge("badge-cracked", "Offline mode"));
    else if (s.cracked === false) meta.appendChild(badge("badge-online-mode", "Online mode"));

    if (s.whitelisted === true) meta.appendChild(badge("badge-whitelist", "Whitelisted"));

    if (s.country) {
      var country = badge("badge-country", countryFlag(s.country) + " " + s.country);
      meta.appendChild(country);
    }

    if (s.lastSeenMs != null) {
      var seen = document.createElement("span");
      seen.className = "badge badge-seen";
      var seenTime = new Date(s.lastSeenMs);
      seen.textContent = "Seen " + formatRelative(seenTime);
      seen.title = formatAbsolute(seenTime);
      meta.appendChild(seen);
    } else {
      var unseen = document.createElement("span");
      unseen.className = "badge badge-seen";
      unseen.textContent = "Last seen unknown";
      meta.appendChild(unseen);
    }

    main.appendChild(meta);
    li.appendChild(main);

    var stats = document.createElement("div");
    stats.className = "server-stats";

    var count = document.createElement("div");
    count.className = "player-count";
    if (s.playersOnline == null && s.playersMax == null) {
      count.textContent = "Players unknown";
    } else {
      var on = document.createElement("span");
      on.textContent = s.playersOnline == null ? "—" : formatNum(s.playersOnline);
      count.appendChild(on);
      var sep = document.createElement("span");
      sep.className = "sep";
      sep.textContent = " / ";
      count.appendChild(sep);
      var mx = document.createElement("span");
      mx.className = "max";
      mx.textContent = s.playersMax == null ? "—" : formatNum(s.playersMax);
      count.appendChild(mx);
    }
    stats.appendChild(count);

    var bar = document.createElement("div");
    bar.className = "player-bar";
    var fill = document.createElement("span");
    var ratio = 0;
    if (s.playersOnline != null && s.playersMax > 0) {
      ratio = Math.max(0, Math.min(1, s.playersOnline / s.playersMax));
    } else if (s.playersOnline > 0) {
      ratio = 0.15;
    }
    if (ratio === 0) bar.classList.add("is-empty");
    fill.style.width = Math.round(ratio * 1000) / 10 + "%";
    bar.appendChild(fill);
    bar.setAttribute(
      "aria-label",
      s.playersOnline == null
        ? "Player count unknown"
        : formatNum(s.playersOnline) + " of " + (s.playersMax == null ? "unknown" : formatNum(s.playersMax)) + " players"
    );
    stats.appendChild(bar);

    li.appendChild(stats);
    return li;
  }

  function placeholderIcon() {
    var el = document.createElement("div");
    el.className = "server-favicon placeholder";
    el.setAttribute("aria-hidden", "true");
    el.textContent = "?";
    return el;
  }

  function badge(cls, text) {
    var el = document.createElement("span");
    el.className = "badge " + cls;
    el.textContent = text;
    return el;
  }

  function countryFlag(code) {
    var cc = String(code).trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) return "";
    return String.fromCodePoint(0x1f1e6 + cc.charCodeAt(0) - 65, 0x1f1e6 + cc.charCodeAt(1) - 65);
  }

  function renderPagination(pages) {
    els.pagination.innerHTML = "";
    if (pages <= 1) return;

    function addBtn(label, page, opts) {
      opts = opts || {};
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn";
      btn.textContent = label;
      if (opts.disabled) {
        btn.disabled = true;
      } else {
        btn.setAttribute("data-page", String(page));
      }
      if (opts.current) {
        btn.setAttribute("aria-current", "page");
      }
      if (opts.aria) btn.setAttribute("aria-label", opts.aria);
      els.pagination.appendChild(btn);
    }

    addBtn("Prev", state.page - 1, {
      disabled: state.page <= 1,
      aria: "Previous page",
    });

    pageWindow(state.page, pages).forEach(function (p) {
      if (p === "…") {
        var span = document.createElement("span");
        span.className = "page-ellipsis";
        span.textContent = "…";
        span.setAttribute("aria-hidden", "true");
        els.pagination.appendChild(span);
      } else {
        addBtn(String(p), p, {
          current: p === state.page,
          aria: "Page " + p,
        });
      }
    });

    addBtn("Next", state.page + 1, {
      disabled: state.page >= pages,
      aria: "Next page",
    });
  }

  function pageWindow(current, pages) {
    var set = { 1: true, [pages]: true };
    for (var p = current - 2; p <= current + 2; p++) {
      if (p >= 1 && p <= pages) set[p] = true;
    }
    var nums = Object.keys(set)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      });
    var out = [];
    var prev = 0;
    nums.forEach(function (n) {
      if (prev && n - prev > 1) out.push("…");
      out.push(n);
      prev = n;
    });
    return out;
  }

  function updateSortOrderLabel() {
    var desc = state.order === "desc";
    els.sortOrderLabel.textContent = desc ? "↓" : "↑";
    var names = { players: "players online", last_seen: "last seen", ip: "IP address" };
    var dir = desc ? "descending" : "ascending";
    els.sortOrder.setAttribute("aria-label", "Sort " + dir + " by " + (names[state.sort] || state.sort));
  }

  function formatNum(n) {
    return Number(n).toLocaleString();
  }

  function formatAbsolute(date) {
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date);
    } catch (e) {
      return date.toISOString();
    }
  }

  function formatRelative(date) {
    var diff = Date.now() - date.getTime();
    var future = diff < 0;
    var sec = Math.round(Math.abs(diff) / 1000);
    var value;
    var unit;
    if (sec < 60) {
      value = sec;
      unit = "second";
    } else if (sec < 3600) {
      value = Math.round(sec / 60);
      unit = "minute";
    } else if (sec < 86400) {
      value = Math.round(sec / 3600);
      unit = "hour";
    } else if (sec < 86400 * 30) {
      value = Math.round(sec / 86400);
      unit = "day";
    } else if (sec < 86400 * 365) {
      value = Math.round(sec / (86400 * 30));
      unit = "month";
    } else {
      value = Math.round(sec / (86400 * 365));
      unit = "year";
    }
    try {
      var rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
      return rtf.format(future ? value : -value, unit);
    } catch (e) {
      return (future ? "in " : "") + value + " " + unit + (value === 1 ? "" : "s") + (future ? "" : " ago");
    }
  }

  function copyText(text, btn) {
    var done = function (ok) {
      if (ok) {
        showToast("Copied " + text);
        if (btn) {
          var prev = btn.textContent;
          btn.textContent = "Copied";
          btn.classList.add("is-copied");
          window.setTimeout(function () {
            btn.textContent = prev;
            btn.classList.remove("is-copied");
          }, 1400);
        }
      } else {
        showToast("Could not copy — select the address manually");
      }
    };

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
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  function showToast(message) {
    els.toast.hidden = false;
    els.toast.textContent = message;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      els.toast.hidden = true;
    }, 2000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ready);
  } else {
    ready();
  }
})();
