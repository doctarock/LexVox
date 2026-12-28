// Reads a public web page as lines of text, for watching it for changes.
// Private addresses are refused, on every redirect as well.
import dns from "node:dns/promises";
import net from "node:net";

const LIMIT = 1_500_000;

function isPrivate(address) {
  const value = String(address).toLowerCase();
  if (value.includes(":")) return !/^[23]/.test(value) || value.startsWith("2001:db8:");
  const [a, b] = value.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export async function assertPublic(value, lookup = dns.lookup) {
  const url = new URL(String(value));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Only public web pages can be watched");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivate(address))) throw new Error("Only public web pages can be watched");
  return url;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘" };
export function pageLines(html) {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|nav|header|footer|template)\b[\s\S]*?<\/\1\s*>/gi, "\n")
    .replace(/<\/?(?:p|div|li|ul|ol|h[1-6]|tr|td|th|br|section|article|main|table|dd|dt|title)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name) => {
      if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : " ";
    });
  return [...new Set(text.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter((line) => line.length > 2))].slice(0, 5_000);
}

export async function readPage(address) {
  let url = await assertPublic(address);
  for (let hop = 0; hop < 5; hop += 1) {
    const response = await fetch(url, { redirect: "manual", headers: { accept: "text/html,text/plain" }, signal: AbortSignal.timeout(20_000) });
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      url = await assertPublic(new URL(response.headers.get("location"), url));
      continue;
    }
    if (!response.ok) throw new Error(`The page answered ${response.status}`);
    if (!/text\/(html|plain)|xhtml/i.test(response.headers.get("content-type") ?? "")) throw new Error("Only web pages can be watched, not files");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > LIMIT) throw new Error("The page is too large to watch");
      chunks.push(chunk);
    }
    const lines = pageLines(Buffer.concat(chunks).toString("utf8"));
    if (!lines.length) throw new Error("The page has no readable text (it may need a browser)");
    return lines;
  }
  throw new Error("The page redirected too many times");
}
