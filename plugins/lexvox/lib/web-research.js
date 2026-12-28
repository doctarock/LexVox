// Web research through the browser service. Official sites are searched with
// their own search pages; the service's general search was measured on
// 2026-12-27 returning unrelated pages (a gov.au query gave Amsterdam
// tourism), so general results must share words with the query to be shown.

const DIRECTORY = "https://www.directory.gov.au/commonwealth-parliament";
export const SOURCES = {
  ministers: { label: "Federal ministers (Government Directory)", kind: "government", pages: [
    { title: "Cabinet, Australian Government Directory", url: `${DIRECTORY}/cabinet`, snippet: "Cabinet ministers and their portfolios" },
    { title: "Outer Ministry, Australian Government Directory", url: `${DIRECTORY}/outer-ministry`, snippet: "Other ministers and their portfolios" }
  ] },
  productivity: { label: "Productivity Commission", kind: "statutory", url: (query) => `https://www.pc.gov.au/site-search/?q=${query}`, link: /pc\.gov\.au\/(?:inquiries-and-research|ongoing|media-speeches)\//, text: /^(.+?) ((?:January|February|March|April|May|June|July|August|September|October|November|December) \d{4})\b\s*(.*)$/s },
  aihw: { label: "Health and welfare statistics (AIHW)", kind: "statutory", host: "aihw.gov.au", titleBack: 3, none: /couldn.t find any results/i, url: (query) => `https://www.aihw.gov.au/search?searchtext=${query}` },
  victorianLaw: { label: "Victorian legislation", kind: "legislation", url: (query) => `https://www.legislation.vic.gov.au/search?q=${query}`, link: /legislation\.vic\.gov\.au\/in-force\/(?:acts|statutory-rules)\/./ },
  parliament: { label: "Federal Parliament (may refuse)", kind: "government", host: "aph.gov.au", url: (query) => `https://www.aph.gov.au/Help/Federated_Search_Results?q=${query}` },
  legislation: { label: "Federal legislation", kind: "legislation", none: /Showing 0 results/, host: "legislation.gov.au", url: (query) => `https://www.legislation.gov.au/search/text(%22${query}%22,nameAndText,all)`, link: /legislation\.gov\.au\/[CF]\d{4}[A-Z]\d+\/(?:latest|asmade)$/ },
  victoria: { label: "Victorian Government", kind: "government", host: "vic.gov.au", url: (query) => `https://www.vic.gov.au/search?q=${query}` },
  nsw: { label: "NSW Government", kind: "government", host: "nsw.gov.au", url: (query) => `https://www.nsw.gov.au/search?q=${query}` },
  web: { label: "The general web (often poor)", kind: "commentary" }
};

const STOP = new Set("about after also and are australia australian can current does for from government has have how into latest new that the their this was what when where which who why will with".split(" "));
export const keywords = (text) => [...new Set((String(text).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((word) => !STOP.has(word)).map((word) => word.replace(/(?:ies|es|s)$/, "")))];

function relevant(result, query) {
  const wanted = keywords(query), text = `${result.title} ${result.snippet} ${result.url}`.toLowerCase();
  return wanted.filter((word) => text.includes(word)).length >= Math.min(2, wanted.length) && wanted.length > 0;
}

// Best title match first; the site's own order settles ties.
export const shared = (text, wanted) => wanted.filter((word) => text.toLowerCase().includes(word)).length;
export function byTitle(results, query) {
  const wanted = keywords(query), score = ({ title }) => shared(title, wanted);
  return [...results].sort((a, b) => score(b) - score(a));
}

// Site searches print each result as a title, its address and a summary.
export function resultsFromPage(page, source) {
  if (source.link) {
    return (page.links ?? []).filter((link) => link.text?.trim() && source.link.test(link.href))
      .map((link) => ({ url: link.href, text: link.text.replace(/\s+/g, " ").trim() })).flatMap(({ url, text }) => {
        if (!source.text) return [{ title: text, url, snippet: "" }];
        const [, title, date, summary] = text.match(source.text) ?? [];
        return title ? [{ title, url, snippet: `${date}. ${summary}` }] : [];
      });
  }
  const lines = String(page.text ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  // AIHW prints a title, a type, a summary, then the date and address.
  if (source.titleBack) {
    const end = new RegExp(`^(?:\\d{1,2} [A-Z][a-z]{2} \\d{4} )?((?:www\\.)?${source.host.replaceAll(".", "\\.")}/\\S+)$`);
    let from = 0;
    return lines.flatMap((line, index) => {
      if (!end.test(line)) return [];
      // Some results have no summary, so a result starts where the last ended.
      const block = lines.slice(from || Math.max(0, index - source.titleBack), index);
      from = index + 1;
      return block.length ? [{ title: block[0], url: `https://${line.match(end)[1]}`, snippet: block.length > 2 ? block.at(-1) : "" }] : [];
    });
  }
  const address = new RegExp(`^(?:https?://)?(?:[a-z0-9-]+\\.)*${source.host.replaceAll(".", "\\.")}/\\S+$`, "i");
  return lines.flatMap((line, index) => index > 0 && address.test(line)
    ? [{ title: lines[index - 1], url: /^https?:/i.test(line) ? line : `https://${/^(?:www\.)?[a-z]+\.gov\.au\//i.test(line) && !line.startsWith("www.") ? "www." : ""}${line}`, snippet: address.test(lines[index + 2] ?? "") ? "" : lines[index + 1] ?? "" }] : []);
}

// A date the page gives for itself, in its own words.
const DATED = /\b(?:published|updated|reviewed|released|modified)\b[^\d]{0,12}(\d{1,2}(?:\/\d{1,2}\/| [A-Z][a-z]+ )\d{4})/i;
// In a law, the contents list repeats every keyword; the rules are what matter.
const DUTY = /\b(?:must|required|entitled|liable|unlawful|at least|not less than|per cent)\b|\d%/i;
const LAW_PAGE = /^(https:\/\/www\.legislation\.gov\.au\/[CF]\d{4}[A-Z]\d+)\/(latest|asmade)\b/;
const LAW_FRAME = /Legislation text\s+View document/;
const TURNED_AWAY = /may be a bot|verify (?:that )?you are (?:a )?human|unusual traffic/i;

export function createResearch({ searchWeb, readWeb, pause = 3_000 }) {
  async function search({ query, source = "victoria" }) {
    const text = String(query ?? "").replace(/["()]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!text) throw new Error("Say what to search for");
    const place = Object.hasOwn(SOURCES, source) ? SOURCES[source] : null;
    if (!place) throw new Error("Unknown place to search");
    let found, hidden = 0;
    if (place.pages) found = place.pages;
    else if (place.url) {
      const address = place.url(encodeURIComponent(text));
      let page = await readWeb(address);
      // A site that turns automated searches away is left alone, and said so:
      // "no results" would read as if nothing existed.
      if (TURNED_AWAY.test(page.text ?? "")) throw new Error(`This site is refusing automated searches. Open it yourself: ${address}`);
      if (Number(page.status ?? 200) >= 400) throw new Error(`${place.label} refused the search (${page.status})`);
      found = resultsFromPage(page, place);
      // These two sites sometimes come back before their results have loaded.
      // That is not the same as finding nothing, so it is never reported so.
      if (place.none && !found.length && !place.none.test(page.text ?? "")) {
        await new Promise((resolve) => setTimeout(resolve, pause));
        page = await readWeb(address);
        found = resultsFromPage(page, place);
        if (!found.length && !place.none.test(page.text ?? "")) throw new Error(`${place.label} did not finish loading its results. Try again shortly.`);
      }
    } else {
      const all = (await searchWeb(text)).results ?? [];
      found = all.filter((result) => /^https?:/.test(result.url) && relevant(result, text));
      hidden = all.length - found.length;
    }
    const seen = new Set();
    return { query: text, source, label: place.label, hidden, results: found.filter((result) => !seen.has(result.url) && seen.add(result.url)).slice(0, 10) };
  }

  // The parts of a page that bear on the question, in the page's order.
  async function read({ url, query = "", limit = 4_000 }) {
    // A federal law's page is only a frame round the law, so the law's own
    // document is opened instead. The site sometimes answers with the frame
    // again; one more try usually gets the document.
    const law = url.match(LAW_PAGE);
    const address = law ? `${law[1]}/${law[2]}/${law[2]}/text/original/epub/OEBPS/document_1/document_1.html` : url;
    const framed = (page) => law && (!page.text || LAW_FRAME.test(page.text));
    let page = await readWeb(address);
    if (framed(page)) page = await readWeb(address);
    if (Number(page.status ?? 200) >= 400) throw new Error(`The page refused (${page.status})`);
    if (framed(page)) throw new Error("The text of this law did not load. Open it yourself, or try again shortly.");
    const inForce = law ? page.text.match(/in force on (\d{1,2} [A-Z][a-z]+ \d{4})/)?.[1] ?? "" : "";
    const lines = String(page.text ?? "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter((line) => line && !(law && (line.length < 50 || /\b(?:compil(?:ed|ation)|endnotes?)\b/i.test(line))));
    const wanted = keywords(query);
    const scored = lines.map((line, index) => ({ line, index, score: wanted.filter((word) => line.toLowerCase().includes(word)).length * 100 + (law && DUTY.test(line) ? 150 : 0) + Math.min(line.length, 99) }));
    let size = 0;
    const kept = scored.sort((a, b) => b.score - a.score).filter(({ line }) => (size += line.length + 1) <= limit).sort((a, b) => a.index - b.index);
    return { url: law ? url : page.url ?? url, title: String(page.title ?? url), text: kept.map(({ line }) => line).join("\n"), dated: lines.map((line) => line.match(DATED)?.[1]).find(Boolean) ?? "", ...(/\[truncated\]\s*$/.test(page.text ?? "") ? { partial: true } : {}), ...(inForce ? { dated: inForce } : {}) };
  }
  return { search, read };
}

// ---- research for a chat message ----

const LOOK_UP = /\b(?:search|look(?:ing)? (?:up|online|for)|find (?:out|me|the|a|any)|check (?:online|the web|whether|if)|research|google)\b|\bwho(?:'s| is| are)\b[^?]*\b(?:minister|premier|mayor|member|senator|mp|treasurer|ombudsman|responsible)\b|\b(?:latest|recent|current|currently|any news)\b/i;
export const addressesIn = (message) => [...new Set(message.match(/https?:\/\/[^\s)\]>"']+/g) ?? [])].map((url) => url.replace(/[.,;:]+$/, "")).slice(0, 2);
export const asksToLookUp = (message) => LOOK_UP.test(message) || addressesIn(message).length > 0;

export function queryRequest(message, history) {
  return {
    instruction: `Write one short web search for the user's message: 2 to 6 plain keywords, no names of private people and no personal details. If the message itself needs nothing from the web, use "".
source: ministers = who is the current federal minister for something; productivity = Productivity Commission reports; aihw = health, disability, housing and welfare statistics; victorianLaw = Victorian Acts; parliament = federal bills, committees, Hansard; legislation = the text of federal Acts and regulations; victoria or nsw = that state's services, departments and ministers; web = anything else.

${history ? `EARLIER:\n"""\n${history}\n"""\n\n` : ""}MESSAGE:\n"""\n${message}\n"""`,
    contract: { name: "web-query", required: ["query", "source"], properties: { query: { type: "string" }, source: { type: "string", enum: Object.keys(SOURCES) } }, additionalProperties: false }
  };
}
