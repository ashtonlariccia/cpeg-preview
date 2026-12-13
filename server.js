const express = require("express");
const path = require("path");
const http = require("http");
const https = require("https");
const dns = require("dns");
const net = require("net");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));

const saved = [
  {
    url: "https://example.edu/robotics",
    title: "Robotics club",
    snippet: "Shop hours, ride board, and the missing hex-driver thread."
  },
  {
    url: "https://example.edu/film",
    title: "Film society",
    snippet: "Thursday screening in the basement theater. Bring a chair."
  }
];


// ---- Outbound fetch guard (SSRF fix) ----
// Only public http(s) addresses may be fetched. The check runs inside the
// socket's DNS lookup, so the address that is checked is the address that is
// connected to (no DNS-rebinding gap), and it runs again on every redirect.
const MAX_REDIRECTS = 3;
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5000;

const blocked = new net.BlockList();
[
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]
].forEach(([a, p]) => blocked.addSubnet(a, p, "ipv4"));
[
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
  ["64:ff9b::", 96], ["2001:db8::", 32]
].forEach(([a, p]) => blocked.addSubnet(a, p, "ipv6"));

function isPublicAddress(address, family) {
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (v4mapped) return !blocked.check(v4mapped[1], "ipv4");
  return !blocked.check(address, family === 6 ? "ipv6" : "ipv4");
}

function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => !isPublicAddress(a.address, a.family));
    if (bad || addresses.length === 0) {
      const e = new Error("blocked address");
      e.code = "EBLOCKED";
      return callback(e);
    }
    if (options && options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function safeFetch(rawUrl, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(rawUrl);
    } catch {
      return reject(Object.assign(new Error("bad url"), { code: "EBADURL" }));
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return reject(Object.assign(new Error("bad scheme"), { code: "EBADURL" }));
    }
    if (target.username || target.password) {
      return reject(Object.assign(new Error("credentials in url"), { code: "EBADURL" }));
    }
    // Literal IPs skip DNS, so check them here as well.
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && !isPublicAddress(host, net.isIP(host))) {
      return reject(Object.assign(new Error("blocked address"), { code: "EBLOCKED" }));
    }
    const lib = target.protocol === "https:" ? https : http;
    const req = lib.get(target, { lookup: guardedLookup, timeout: TIMEOUT_MS, headers: { "user-agent": "PreviewBot/1.0" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(Object.assign(new Error("too many redirects"), { code: "EREDIRECT" }));
        const next = new URL(res.headers.location, target).toString();
        return resolve(safeFetch(next, redirectsLeft - 1));
      }
      let size = 0;
      const chunks = [];
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on("close", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEOUT" })));
    req.on("error", reject);
  });
}

function extract(html) {
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [, ""])[1].trim();
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return {
    title: title || text.slice(0, 60) || "Untitled",
    snippet: text.slice(0, 240)
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/internal", (req, res) => {
  // Desk note is for the box itself, not for anyone who can reach the port.
  const ip = req.socket.remoteAddress || "";
  const fromLoopback = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  if (!fromLoopback || req.headers["x-forwarded-for"]) {
    return res.status(404).type("text/plain").send("Not found");
  }
  res.type("text/plain").send(
    "Desk note. Not for the public preview list. Release code PREVIEW-4418. Rotate after the spring screening."
  );
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.post("/preview", async (req, res) => {
  const url = String(req.body.url || "").trim();
  if (!url) {
    return res.status(400).send(page("Paste a URL.", saved, null));
  }
  try {
    const response = await safeFetch(url);
    const card = { url, ...extract(response.body), status: response.status };
    res.send(page(null, saved, card));
  } catch (err) {
    if (err && (err.code === "EBLOCKED" || err.code === "EBADURL")) {
      return res.status(400).send(page("Preview only fetches public http(s) pages.", saved, null));
    }
    res.status(502).send(page("Could not fetch that URL.", saved, null));
  }
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(error, cards, fresh) {
  const list = cards
    .map(
      (card) => `<article class="card"><h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.snippet)}</p><p class="url">${escapeHtml(card.url)}</p></article>`
    )
    .join("");
  const result = fresh
    ? `<article class="card fresh"><p class="status">${fresh.status}</p><h2>${escapeHtml(fresh.title)}</h2><p>${escapeHtml(fresh.snippet)}</p><p class="url">${escapeHtml(fresh.url)}</p></article>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Preview</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <div class="shell">
    <header class="top">
      <a class="brand" href="/"><span class="mark">Pv</span><span><strong>Preview</strong><em>Club link cards</em></span></a>
    </header>
    <main>
      <section class="hero">
        <h1>Paste a club URL. Get a card.</h1>
        <p class="lede">Preview fetches the page and keeps the title and the first lines. No account required.</p>
      </section>
      <form method="post" action="/preview" class="stack">
        <label><span>URL</span><input name="url" type="url" placeholder="https://..." required></label>
        <button type="submit">Preview</button>
      </form>
      ${error ? `<p class="flash">${escapeHtml(error)}</p>` : ""}
      ${result}
      <h2 class="section">Saved cards</h2>
      ${list}
    </main>
    <footer>Preview is unofficial. It only reads what the URL returns.</footer>
  </div>
</body>
</html>`;
}

const port = Number(process.env.PORT || 3000);
app.listen(port, "0.0.0.0", () => {
  console.log(`Preview listening on ${port}`);
});
