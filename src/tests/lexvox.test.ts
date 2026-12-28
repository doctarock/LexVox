// LexVox: the calendar, the persistence engine, the approval rules, and the
// whole of it running on a real Speck host.

import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../config.js";
import { createGenesisSpeckHost } from "../genesis-host.js";
import { SpeckRuntime } from "../runtime/speck-runtime.js";
import { corrections, lexvox, relevantCampaigns } from "../speck/components/lexvox.js";
import { respond } from "../speck/respond.js";
import { emptyRuleLearning } from "../speck/rule-learning.js";

type Domain = Record<string, (args?: any) => Promise<any>>;
const load = (file: string) => import(pathToFileURL(path.resolve("plugins", "lexvox", "lib", file)).href);

async function ledger(start = "2026-03-02") {
  const { createLexVoxDomain } = await load("lexvox-domain.js");
  let saved: unknown = null, ids = 0;
  const clock = { on: start };
  const outside: { page: () => string[]; reading: unknown; web: any } = { web: {}, page: () => ["First line"], reading: {} };
  const domain: Domain = createLexVoxDomain({
    readPage: async () => outside.page(), web: outside.web,
    now: () => new Date(`${clock.on}T12:00:00`).getTime(),
    dataApi: { readJson: async () => structuredClone(saved), writeJson: async (_key: string, value: unknown) => { saved = structuredClone(value); } },
    speck: {
      createWorker: async () => ({ id: `w${ids += 1}` }), recordEvidence: async () => ({ id: `e${ids += 1}` }), proposeBelief: async () => ({ id: `h${ids += 1}` }),
      rankBeliefs: async () => [], createCommitment: async () => ({ id: `c${ids += 1}` }), updateCommitment: async () => ({}), judge: async () => outside.reading
    }
  });
  await domain.savePrincipal!({ name: "Sam Example" });
  const campaign = await domain.saveCampaign!({ title: "Bus shelter repairs", concern: "Shelters are broken", position: "They should be repaired" });
  const office = await domain.saveOffice!({ name: "Example Council", channel: "contact@council.example", channelSource: "https://council.example/contact" });
  const question = await domain.addQuestion!({ campaignId: campaign.id, text: "When will the shelters be repaired?" });
  const at = { campaignId: campaign.id, officeId: office.id };
  const send = async (extra = {}) => {
    const letter = await domain.draftLetter!({ ...at, ...extra });
    await domain.approveLetter!({ id: letter.id });
    return domain.markSent!({ id: letter.id });
  };
  const thread = async (officeId = office.id) => (await domain.overview!()).campaigns[0].threads.find((entry: any) => entry.officeId === officeId);
  return { outside, domain, clock, campaign, office, question, at, send, thread };
}

test("business days skip weekends and national holidays, with substitutes", async () => {
  const { addBusinessDays, isBusinessDay } = await load("business-days.js");
  assert.equal(addBusinessDays("2026-03-02", 10), "2026-03-16");
  assert.equal(addBusinessDays("2026-04-02", 1), "2026-04-07", "Good Friday and Easter Monday");
  assert.equal(isBusinessDay("2026-12-28"), false, "Boxing Day on a Saturday is observed on Monday");
  assert.equal(isBusinessDay("2026-12-29"), true);
  assert.equal(isBusinessDay("2021-12-27"), false);
  assert.equal(isBusinessDay("2021-12-28"), false, "both holidays on a weekend take Monday and Tuesday");
  assert.equal(isBusinessDay("2022-12-26"), false);
  assert.equal(isBusinessDay("2022-12-27"), false, "Christmas on a Sunday is observed after Boxing Day");
});

test("a letter is sent only as the exact text the principal approved", async () => {
  const { domain, office, at } = await ledger();
  const letter = await domain.draftLetter!(at);
  assert.match(letter.body, /Sam Example/);
  assert.doesNotMatch(letter.body, /[Cc]onstituent/);
  await assert.rejects(domain.markSent!({ id: letter.id }), /Approve this exact text/);
  await domain.approveLetter!({ id: letter.id });
  assert.equal((await domain.editLetter!({ id: letter.id, body: `${letter.body}\nOne more thing.` })).status, "draft");
  await assert.rejects(domain.markSent!({ id: letter.id }), /Approve this exact text/);
  for (const [body, reason] of [["Dear office, as a constituent… Sam Example", /no electorate/], ["Dear [Minister name], Sam Example", /placeholder/], ["Dear office", /does not identify you/]] as const) {
    await domain.editLetter!({ id: letter.id, body });
    await assert.rejects(domain.approveLetter!({ id: letter.id }), reason);
  }
  await domain.ceaseContact!({ id: office.id, reason: "Asked for no more letters" });
  await assert.rejects(domain.approveLetter!({ id: letter.id }), /Only a draft/);
  await assert.rejects(domain.draftLetter!(at), /asked that correspondence cease/);
});

test("changing the position withdraws approvals given for the old one", async () => {
  const { domain, campaign, at } = await ledger();
  const letter = await domain.draftLetter!(at);
  await domain.approveLetter!({ id: letter.id });
  await domain.saveCampaign!({ id: campaign.id, position: "They should be replaced" });
  await assert.rejects(domain.markSent!({ id: letter.id }), /Approve this exact text/);
  assert.equal((await domain.overview!()).campaigns[0].positionHistory[0].position, "They should be repaired");
});

test("silence is followed up on time, drafted once, and escalated after three letters", async () => {
  const { domain, clock, office, at, send, thread } = await ledger();
  await send();
  clock.on = "2026-03-13";
  assert.deepEqual(await domain.reflect!(), [], "not due yet");
  assert.equal((await thread()).nextOn, "2026-03-16");
  clock.on = "2026-03-16";
  const [followUp] = await domain.reflect!();
  assert.equal(followUp.kind, "follow-up");
  assert.equal(followUp.status, "draft", "reflection never approves");
  assert.match(followUp.body, /my letter of 2 March 2026/);
  assert.deepEqual(await domain.reflect!(), [], "no second draft while one is waiting");
  await domain.approveLetter!({ id: followUp.id });
  await domain.markSent!({ id: followUp.id });
  clock.on = "2026-04-01";
  await send();
  clock.on = "2026-05-01";
  assert.equal((await thread()).state, "escalation-required");
  assert.equal((await thread()).action.kind, "escalate");
  assert.deepEqual(await domain.reflect!(), [], "who to escalate to is the principal's choice");
  const minister = await domain.saveOffice!({ name: "Example Minister", channel: "Form", channelSource: "https://minister.example/contact" });
  const escalation = await domain.draftLetter!({ ...at, officeId: minister.id, escalatedFrom: office.id });
  assert.match(escalation.body, /2026-03-02: I wrote to Example Council/);
  assert.equal((await thread()).action, null);
});

test("an acknowledgement is not an answer, and an answer needs the office's words", async () => {
  const { domain, at, question, send, thread } = await ledger();
  await send();
  const reply = (extra: object) => domain.recordResponse!({ ...at, ...extra });
  await assert.rejects(reply({ class: "acknowledgement", text: "Received.", findings: [{ questionId: question.id, result: "answered", quote: "Received." }] }), /not an answer/);
  await reply({ class: "acknowledgement", text: "We have received your letter." });
  assert.equal((await thread()).state, "acknowledged");
  await reply({ class: "generic", text: "We are committed to great public transport." });
  assert.equal((await thread()).state, "incomplete-response");
  const [clarification] = await domain.reflect!();
  assert.match(clarification.body, /how that position translates into action/);
  assert.match(clarification.body, /When will the shelters be repaired\?/);
  await assert.rejects(reply({ class: "substantive", text: "Repairs are planned.", findings: [{ questionId: question.id, result: "answered", quote: "by June" }] }), /Quote the words/);
  await reply({ class: "substantive", text: "Repairs will finish\nby 30 June 2026.", findings: [{ questionId: question.id, result: "answered", quote: "finish by 30 June 2026" }] });
  assert.equal((await thread()).state, "resolved");
});

test("a commitment is held to its date, chased once per waiting period, and closed on proof", async () => {
  const { domain, clock, question, at, send, thread } = await ledger();
  await send();
  await domain.recordResponse!({ ...at, class: "commitment", text: "We will publish the schedule by 20 March.", commitment: "Publish the schedule", dueOn: "2026-03-20", findings: [{ questionId: question.id, result: "answered", quote: "We will publish the schedule" }] });
  assert.equal((await thread()).state, "awaiting-promised-action");
  assert.equal((await thread()).action, null);
  clock.on = "2026-03-23";
  const [chaser] = await domain.reflect!();
  assert.match(chaser.body, /Publish the schedule\. \(by 20 March 2026\)/);
  await domain.approveLetter!({ id: chaser.id });
  await domain.markSent!({ id: chaser.id });
  assert.deepEqual(await domain.reflect!(), [], "the office is given time to answer the chaser");
  const { commitments: [commitment] } = await domain.overview!();
  await assert.rejects(domain.settleCommitment!({ id: commitment.id, status: "fulfilled" }), /What shows this/);
  await domain.settleCommitment!({ id: commitment.id, status: "fulfilled", proof: "Published on the council site" });
  assert.equal((await domain.overview!()).results.commitmentsFulfilled, 1);
});

test("letters state only sourced facts, and the principal is told what was left out", async () => {
  const { domain, campaign, at } = await ledger();
  const belief = await domain.addBelief!({ campaignId: campaign.id, statement: "Repairs are overdue" });
  const record = (extra: object) => domain.addEvidence!({ campaignId: campaign.id, source: "Report", ...extra });
  await record({ statement: "Six shelters are listed as damaged", kind: "government", url: "https://council.example/report" });
  await record({ statement: "Nobody at the council cares", kind: "commentary", standing: "opinion" });
  await record({ statement: "Two shelters were fixed last month", kind: "government", url: "https://council.example/news", contradicts: belief.id });
  await assert.rejects(record({ statement: "x", kind: "government", url: "javascript:alert(1)" }), /web address/);
  const letter = await domain.draftLetter!(at);
  assert.match(letter.body, /Six shelters are listed as damaged/);
  assert.doesNotMatch(letter.body, /Nobody at the council|Two shelters/);
  assert.equal(letter.leftOut.length, 2);
  assert.match(letter.leftOut[1], /counts against a belief/);
});

test("a suggested reading keeps only quotes that are in the reply, and records nothing", async () => {
  const { domain, outside, campaign, question } = await ledger();
  const text = "Council’s crews will finish\nrepairs by 30 June 2026.";
  outside.reading = { class: "substantive", findings: [{ question: 1, result: "answered", quote: "Council's crews will finish repairs by 30 June 2026" }], commitment: "We promise a refund" };
  const good = await domain.readReply!({ campaignId: campaign.id, text });
  assert.deepEqual([good.class, good.findings[0].result, good.commitment, good.dropped], ["substantive", "answered", "", 1]);
  outside.reading = { class: "substantive", findings: [{ question: 1, result: "answered", quote: "by 1 May 2026" }], commitment: "" };
  const bad = await domain.readReply!({ campaignId: campaign.id, text });
  assert.deepEqual([bad.class, bad.findings[0].result, bad.dropped], ["generic", "unanswered", 1]);
  const state = await domain.overview!();
  assert.equal(state.responses.length, 0);
  assert.equal(state.questions.find((entry: any) => entry.id === question.id).status, "open");
});

test("chat can only propose: words must come from the conversation, and the principal accepts", async () => {
  const { domain, outside, campaign } = await ledger();
  assert.equal(await domain.propose!({ message: "What did the council say about my question?" }), null, "ordinary talk proposes nothing");
  const message = "Add a question to the bus campaign: who approved the shelter contract?";
  outside.reading = { campaign: "Bus shelter repairs", newCampaign: {}, questions: ["Who approved the shelter contract?", "Why were seventeen officers dismissed yesterday?"], beliefs: [], evidence: [] };
  const [proposal, ...rest] = await domain.propose!({ message });
  assert.equal(rest.length, 0, "a question nobody mentioned is dropped");
  assert.deepEqual(await domain.propose!({ message }), [], "the same thing is not proposed twice");
  let state = await domain.overview!();
  assert.equal(state.questions.length, 1, "nothing is recorded yet");
  await assert.rejects(domain.acceptProposal!({ id: proposal.id, text: "" }), /required/);
  await domain.acceptProposal!({ id: proposal.id, text: "Who approved the contract?" });
  state = await domain.overview!();
  assert.equal(state.questions[1].text, "Who approved the contract?", "the principal's edit is what is recorded");
  assert.equal(state.proposals.length, 0);

  outside.reading = { campaign: "a new campaign", newCampaign: { title: "Library hours", concern: "The library closes at noon", position: "Libraries deserve unlimited federal funding forever" }, questions: [], beliefs: [], evidence: [] };
  const [fresh] = await domain.propose!({ message: "Start a campaign: the library closes at noon." });
  assert.equal(fresh.position, "", "a position the principal did not state is left for them to write");
  await assert.rejects(domain.acceptProposal!({ id: fresh.id, title: fresh.title, concern: fresh.concern, position: "" }), /Your position is required/);
  assert.equal((await domain.overview!()).campaigns.length, 1);
  assert.equal((await domain.overview!()).campaigns[0].id, campaign.id);
  outside.reading = { campaign: "Bus shelter repairs", questions: [], beliefs: [], evidence: [{ statement: "Repairs were delayed twice", source: "the annual report", url: "https://invented.example" }] };
  const [evidence] = await domain.propose!({ message: "Save this as evidence: the annual report says repairs were delayed twice." });
  assert.deepEqual([evidence.kind, evidence.source, evidence.url], ["evidence", "the annual report", ""], "a link nobody gave is dropped");
  assert.match(corrections('Saved as evidence: "x"', "")[0]!, /Nothing was saved/);
  assert.match(corrections("I've added that question.", "")[0]!, /Nothing was saved/);
  assert.deepEqual(corrections("I've added that question to the tray.", "", true), []);
});

test("a campaign's record has every letter and reply in order, and no drafts", async () => {
  const { domain, at, campaign, question, send } = await ledger();
  await send();
  await domain.recordResponse!({ ...at, class: "substantive", text: "Repairs finish by June.", findings: [{ questionId: question.id, result: "answered", quote: "finish by June" }] });
  await domain.addQuestion!({ campaignId: campaign.id, text: "Who pays?" });
  const { name, text } = await domain.exportRecord!({ id: campaign.id });
  assert.equal(name, "bus-shelter-repairs-2026-03-02.md");
  assert.match(text, /1\. 2026-03-02: letter to Example Council[^\n]*\n2\. 2026-03-02: reply from Example Council \(substantive\)/);
  assert.match(text, /\*\*Answered:\*\* When will the shelters be repaired\?\n  Reply: "finish by June"/);
  assert.match(text, /\*\*Not answered:\*\* Who pays\?/);
});

test("a watched page is read once a day, and its changes wait until they are read", async () => {
  const { domain, clock, outside, campaign } = await ledger();
  const page = await domain.watchPage!({ campaignId: campaign.id, label: "Consultations", url: "https://council.example/consult" });
  assert.deepEqual(await domain.checkPages!(), { checked: 1, changed: [] }, "the first reading is the baseline");
  assert.equal((await domain.checkPages!()).checked, 0);
  clock.on = "2026-03-03"; outside.page = () => ["First line", "Shelter plan open for comment"];
  assert.deepEqual((await domain.checkPages!()).changed, ["Consultations"]);
  clock.on = "2026-03-04"; outside.page = () => { throw new Error("The page answered 503"); };
  await domain.checkPages!();
  let state = await domain.overview!();
  assert.deepEqual(state.pages[0].change.added, ["Shelter plan open for comment"], "a failed reading keeps the unread change");
  assert.ok(state.agenda.some((item: any) => item.kind === "page-changed"));
  assert.equal(state.pages[0].lines, undefined, "page text stays out of the interface state");
  await domain.pageSeen!({ id: page.id });
  state = await domain.overview!();
  assert.ok(state.agenda.some((item: any) => item.kind === "page-unreadable"));
});

test("pages are read as text, and private addresses are refused", async () => {
  const { assertPublic, pageLines } = await load("public-page.js");
  assert.deepEqual(pageLines("<title>Plans</title><nav>Menu</nav><script>var x</script><p>Open &amp; closing <b>soon</b></p><p>&#8226; Item</p>"), ["Plans", "Open & closing soon", "• Item"]);
  for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://192.168.0.1/", "file:///c:/x", "http://user:pw@example.com/"]) await assert.rejects(assertPublic(url), /public web pages/);
  await assert.rejects(assertPublic("https://rebound.example/", async () => [{ address: "10.0.0.5" }]), /public web pages/);
});

// A mail server that speaks just enough SMTP. It can refuse, or hang up
// after taking the message without saying whether it kept it.
async function smtpServer(mode: { data: "accept" | "refuse" | "hangup" }) {
  const received: string[] = [];
  const server = net.createServer((socket) => {
    let body: string | null = null, pending = "";
    socket.on("error", () => {});
    socket.write("220 test\r\n");
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      for (let end = pending.indexOf("\r\n"); end >= 0; end = pending.indexOf("\r\n")) {
        const line = pending.slice(0, end); pending = pending.slice(end + 2);
        if (body !== null) {
          if (line !== ".") { body += `${line}\n`; continue; }
          if (mode.data === "hangup") { socket.destroy(); return; }
          if (mode.data === "accept") received.push(body);
          body = null; socket.write(mode.data === "accept" ? "250 kept\r\n" : "554 refused\r\n");
        } else if (/^DATA/i.test(line)) { body = ""; socket.write("354 go\r\n"); }
        else if (/^EHLO/i.test(line)) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH/i.test(line)) socket.write("235 ok\r\n");
        else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { received, server, port: (server.address() as net.AddressInfo).port };
}

async function mailbox(domain: Domain, mode: { data: "accept" | "refuse" | "hangup" } = { data: "accept" }) {
  const { createMailroom } = await load("mailroom.js");
  const smtp = await smtpServer(mode);
  const nodemailer = (await import("nodemailer" as string)).default;
  const { simpleParser } = await import("mailparser" as string);
  const store = new Map<string, any>(), secrets = new Map<string, string>(), opened: any[] = [], fetched: string[] = [], seen: any[] = [];
  const inbox: Array<{ uid: number; from: string; id: string; subject: string; headers: string; source: string }> = [];
  const mailroom: Domain = createMailroom({
    dataApi: { readJson: async (key: string, fallback: unknown) => structuredClone(store.get(key) ?? fallback), writeJson: async (key: string, value: unknown) => { store.set(key, structuredClone(value)); } },
    secrets: { get: async (key: string) => secrets.get(key) ?? null, set: async (key: string, value: string) => { secrets.set(key, value); }, delete: async (key: string) => { secrets.delete(key); } },
    ledger: domain,
    clients: {
      parse: simpleParser,
      smtp: async (options: any) => { seen.push(options); return nodemailer.createTransport(options.streamTransport ? options : { host: "127.0.0.1", port: smtp.port, secure: false, ignoreTLS: true, auth: options.auth }); },
      imap: async (options: any) => { seen.push(options); return {
        connect: async () => {}, logout: async () => {}, mailbox: { uidValidity: 7n }, list: async () => [],
        getMailboxLock: async (name: string, how: unknown) => { opened.push([name, how]); return { release() {} }; },
        fetch: async function* () { for (const mail of inbox) yield { uid: mail.uid, envelope: { from: [{ address: mail.from }], subject: mail.subject, messageId: mail.id }, internalDate: new Date("2026-03-05T10:00:00"), headers: Buffer.from(mail.headers) }; },
        fetchOne: async (uid: string) => { fetched.push(uid); return { source: Buffer.from(inbox.find((mail) => String(mail.uid) === uid)!.source) }; }
      }; }
    }
  });
  await mailroom.saveAccount!({ email: "sam@home.example", imapHost: "imap.home.example", smtpHost: "smtp.home.example", smtpPort: 587, password: "secret-password" });
  return { mailroom, inbox, opened, fetched, seen, store, received: smtp.received, close: () => smtp.server.close() };
}

test("an approved letter is emailed once, as approved, to the address approved", async () => {
  const { domain, at, office } = await ledger();
  const mail = await mailbox(domain);
  try {
    assert.ok(!JSON.stringify([...mail.store.values()]).includes("secret-password"), "the password is only in the secret store");
    assert.ok(mail.seen.filter((options) => options.host).every((options) => options.secure || options.requireTLS || options.doSTARTTLS), "no connection without TLS");
    const letter = await domain.draftLetter!(at);
    await assert.rejects(mail.mailroom.send!({ id: letter.id }), /Approve this exact text/);
    await domain.approveLetter!({ id: letter.id });
    await domain.saveOffice!({ id: office.id, channel: "other@council.example" });
    await assert.rejects(mail.mailroom.send!({ id: letter.id }), /address changed after you approved/);
    await domain.saveOffice!({ id: office.id, channel: "contact@council.example" });
    const both = await Promise.allSettled([mail.mailroom.send!({ id: letter.id }), mail.mailroom.send!({ id: letter.id })]);
    assert.deepEqual(both.map((entry) => entry.status).sort(), ["fulfilled", "rejected"], "pressing Send twice sends once");
    assert.equal(mail.received.length, 1);
    const { simpleParser } = await import("mailparser" as string);
    const parsed = await simpleParser(mail.received[0]);
    assert.equal(parsed.to.value[0].address, "contact@council.example");
    assert.equal(parsed.from.text, '"Sam Example" <sam@home.example>');
    assert.equal(parsed.text.trim(), letter.body.trim());
    assert.equal((await domain.overview!()).letters[0].status, "sent");
  } finally { mail.close(); }
});

test("a refused letter can be sent again; one lost in sending waits for the principal", async () => {
  const { domain, at } = await ledger();
  const mode: { data: "accept" | "refuse" | "hangup" } = { data: "refuse" };
  const mail = await mailbox(domain, mode);
  try {
    const letter = await domain.draftLetter!(at);
    await domain.approveLetter!({ id: letter.id });
    await assert.rejects(mail.mailroom.send!({ id: letter.id }), /^Error: Not sent/);
    assert.equal((await domain.overview!()).letters[0].status, "approved");
    mode.data = "hangup";
    await assert.rejects(mail.mailroom.send!({ id: letter.id }), /Check your Sent folder/);
    assert.equal((await domain.overview!()).letters[0].status, "unconfirmed");
    await assert.rejects(mail.mailroom.send!({ id: letter.id }), /Approve this exact text/, "never sent again on a guess");
    await assert.rejects(domain.draftLetter!(at), /already a letter/);
    await domain.notSent!({ id: letter.id });
    mode.data = "accept";
    await mail.mailroom.send!({ id: letter.id });
    assert.equal(mail.received.length, 1);
  } finally { mail.close(); }
});

test("the inbox is read-only, and only campaign mail is opened or kept", async () => {
  const { domain, clock, at, question } = await ledger();
  const mail = await mailbox(domain);
  try {
    const letter = await domain.draftLetter!(at);
    await domain.approveLetter!({ id: letter.id });
    const sent = await mail.mailroom.send!({ id: letter.id });
    clock.on = "2026-03-05";
    const source = "Content-Type: text/plain\r\n\r\nRepairs finish on 1 May 2026.\r\n\r\nOn Mon, 2 Mar 2026, Sam Example wrote:\r\n> When will the shelters be repaired?\r\n";
    mail.inbox.push(
      { uid: 1, from: "friend@home.example", id: "<p@x>", subject: "Lunch", headers: "", source: "private" },
      { uid: 2, from: "ministerial@elsewhere.example", id: "<r@x>", subject: "Re: shelters", headers: `References: ${sent.messageId}`, source },
      { uid: 3, from: "news@council.example", id: "<n@x>", subject: "Newsletter", headers: "", source });
    assert.deepEqual(await mail.mailroom.check!(), { found: 2 });
    assert.deepEqual(mail.opened, [["INBOX", { readOnly: true }]]);
    assert.deepEqual(mail.fetched, ["2", "3"], "a private message is never opened");
    assert.equal((await mail.mailroom.check!()).found, 0, "nothing is taken in twice");
    let state = await domain.overview!();
    assert.ok(!JSON.stringify(state).includes("Lunch"));
    assert.deepEqual(state.inbox.map((entry: any) => entry.matchedBy), ["a reply to your letter", "the office's domain"]);
    assert.equal(state.inbox[0].text, "Repairs finish on 1 May 2026.", "the quoted letter is left out");
    clock.on = "2026-04-20";
    assert.deepEqual(await domain.reflect!(), [], "no chaser while a reply is waiting to be read");
    await domain.recordResponse!({ ...at, mailId: state.inbox[0].id, receivedOn: "2026-03-05", class: "partial", text: state.inbox[0].text, findings: [{ questionId: question.id, result: "partial", quote: "Repairs finish" }] });
    await domain.dismissMail!({ id: state.inbox[1].id });
    state = await domain.overview!();
    assert.equal(state.inbox.length, 0);
    const [next] = await domain.reflect!();
    await domain.approveLetter!({ id: next.id });
    await mail.mailroom.send!({ id: next.id });
    assert.match(mail.received[1]!, /In-Reply-To: <r@x>/i, "the follow-up joins the same conversation");
  } finally { mail.close(); }
});

test("a letter interrupted by a shutdown is left in doubt, not resent", async () => {
  const { domain, at } = await ledger();
  const letter = await domain.draftLetter!(at);
  await domain.approveLetter!({ id: letter.id });
  await domain.beginSend!({ id: letter.id, from: "sam@home.example" });
  await domain.recoverSends!();
  assert.equal((await domain.overview!()).letters[0].status, "unconfirmed");
});

test("site searches are read into results, and unrelated web results are hidden", async () => {
  const { asksToLookUp, byTitle, createResearch } = await load("web-research.js");
  const pages: Record<string, any> = {
    "vic.gov.au": { status: 200, text: "Search results\n\nChanges to bus stops\nwww.vic.gov.au/changes-bus-stops\nSometimes bus stops are moved.\n\nUpdated: 25 March 2026" },
    "aph.gov.au": { status: 200, text: "Offshore Bill 2021\naph.gov.au/Bills/Result?bId=r6774\nProvides for the minister" },
    "legislation.gov.au": { status: 200, text: "", links: [{ text: "Transport Act 1991", href: "https://www.legislation.gov.au/C2004A04299/latest" }, { text: "Help", href: "https://www.legislation.gov.au/help" }] },
    "nsw.gov.au": { status: 403, text: "" }
  };
  const research = createResearch({
    readWeb: async (url: string) => pages[Object.keys(pages).find((host) => new URL(url).hostname.endsWith(host))!],
    searchWeb: async () => ({ results: [{ title: "Things to do in Amsterdam", url: "https://iamsterdam.example", snippet: "Tours" }, { title: "Bus shelter repairs plan", url: "https://news.example/a", snippet: "Shelters" }] })
  });
  const first = async (source: string) => (await research.search({ query: "bus shelter repairs", source })).results[0];
  assert.deepEqual(await first("victoria"), { title: "Changes to bus stops", url: "https://www.vic.gov.au/changes-bus-stops", snippet: "Sometimes bus stops are moved." });
  assert.equal((await first("parliament")).url, "https://www.aph.gov.au/Bills/Result?bId=r6774");
  pages["pc.gov.au"] = { status: 200, links: [{ text: "Transport report - Public inquiry July 2024 What it costs.", href: "https://www.pc.gov.au/inquiries-and-research/t" }, { text: "Ongoing work", href: "https://www.pc.gov.au/ongoing/x" }] };
  pages["aihw.gov.au"] = { status: 200, text: "Transport use\n\nReport\n\nHow people travel...\n\n06 Feb 2025 www.aihw.gov.au/reports/transport\n\nNo summary here\n\nReport\n\n07 Feb 2025 www.aihw.gov.au/reports/bare" };
  assert.equal((await research.search({ query: "transport", source: "aihw" })).results[1].title, "No summary here");
  assert.deepEqual((await research.search({ query: "transport", source: "productivity" })).results, [{ title: "Transport report - Public inquiry", url: "https://www.pc.gov.au/inquiries-and-research/t", snippet: "July 2024. What it costs." }]);
  assert.deepEqual(await first("aihw"), { title: "Transport use", url: "https://www.aihw.gov.au/reports/transport", snippet: "How people travel..." });
  assert.equal((await research.search({ query: "transport", source: "legislation" })).results.length, 1);
  await assert.rejects(first("nsw"), /refused the search/);
  pages["aph.gov.au"].text = "Search Site\nRecaptcha believes you may be a bot. Please try again";
  await assert.rejects(first("parliament"), /refusing automated searches\. Open it yourself: https:\/\/www\.aph/);
  assert.equal(byTitle([{ title: "Appropriation Act" }, { title: "Standards for Accessible Public Transport" }], "public transport access")[0].title, "Standards for Accessible Public Transport");
  assert.match((await first("ministers")).url, /directory\.gov\.au.*cabinet$/);
  const web = await research.search({ query: "bus shelter repairs", source: "web" });
  assert.deepEqual([web.results.length, web.hidden], [1, 1]);
  assert.ok(asksToLookUp("Who is the federal transport minister?") && asksToLookUp("Look up the Privacy Act") && asksToLookUp("Read https://a.example/b"));
  assert.ok(!asksToLookUp("Did the council's reply answer my question?"));
});

test("topic research keeps only the page's own words, looks for the other side, and records nothing itself", async () => {
  const { domain, outside, campaign } = await ledger();
  const searched: string[] = [];
  Object.assign(outside.web, {
    search: async ({ query, source }: any) => { searched.push(query); if (source === "nsw") throw new Error("refused"); return { label: source, results: [{ title: `Bus shelter ${query}`, url: `https://x.example/${encodeURIComponent(query)}`, snippet: "" }] }; },
    read: async ({ url }: any) => ({ url, title: "t", text: "Menu\nRepairing every bus shelter would cost $4 million a year.\nThe council owns 200 shelters across the city.", dated: "1 May 2026" })
  });
  outside.reading = {
    core: ["shelter", "Invented"], phrases: ["Sam Example shelter repairs", "shelter numbers"], objections: ["shelter cost"], state: "nsw", health: false,
    passages: [{ quote: "Repairing every bus shelter would cost $4 million a year.", bearing: "against" }, { quote: "The minister has promised to repair every bus shelter.", bearing: "supports" }, { quote: "$4 million a year. The council owns 200 shelters across the city.", bearing: "supports" }]
  };
  await domain.startStudy!({ id: campaign.id, phrases: "council footpaths, " });
  await assert.rejects(domain.startStudy!({ id: campaign.id }), /already researching/);
  await domain.studyFinished!();
  let view = await domain.overview!();
  assert.equal(searched[0], "council footpaths");
  assert.ok(searched.includes("shelter cost"));
  assert.ok(searched.includes("shelter repairs") && !searched.some((query) => /sam/i.test(query)));
  const [study] = view.studies;
  assert.equal(study.searches.find((entry: any) => entry.error)?.error, "refused");
  assert.deepEqual(study.findings.map((entry: any) => [entry.quote, entry.bearing, entry.kind]), [["Repairing every bus shelter would cost $4 million a year.", "against", "legislation"]]);
  assert.equal(view.evidence.length, 0);
  await domain.settleFinding!({ id: study.findings[0].id });
  await domain.startStudy!({ id: campaign.id });
  await domain.studyFinished!();
  view = await domain.overview!();
  assert.deepEqual([view.studies.length, view.studies[0].findings.length], [1, 0]);
});

test("suggested questions use only what the evidence says, and are not saved", async () => {
  const { domain, outside, campaign } = await ledger();
  await assert.rejects(domain.suggestQuestions!({ id: campaign.id }), /evidence first/);
  await domain.addEvidence!({ campaignId: campaign.id, statement: "The council set aside $2,500,000 for shelters in 2025.", source: "Budget paper", kind: "government", standing: "fact" });
  const suggest = async (question: string, relevant = "yes", assumes = "no") => { outside.reading = { question, relevant, assumes }; return (await domain.suggestQuestions!({ id: campaign.id })).ideas.map((idea: any) => idea.text); };
  const good = "How much of the $2,500,000 set aside for shelters in 2025 has been spent so far?";
  assert.deepEqual(await suggest(good), [good]);
  assert.deepEqual([await suggest(good, "no"), await suggest(good, "yes", "yes")], [[], []]);
  for (const bad of ["How much of the $3 million set aside for shelters has been spent so far?", "What did Mayor Invented decide about the money set aside for shelters?", "Do you agree that the shelters ought to be repaired very soon?", "When will the shelters be repaired?", "What steps has your office taken to repair the shelters?", "Does the budget paper say how much was set aside?", "The shelters have not been repaired by the council yet.", "What was spent on the shelters? And who decided on that?", ""]) assert.deepEqual(await suggest(bad), [], bad);
  assert.equal((await domain.overview!()).questions.length, 1);
});

test("a page that shares only general words with the topic is not read", async () => {
  const { choosePages, researchTopic } = await load("topic-research.js");
  const results = ["Public Service Medal", "Dental Benefits Act 2008", "Public transport charters"].map((title) => ({ title, url: `https://x.example/${title.length}`, snippet: "" }));
  assert.deepEqual(choosePages([{ query: "public dental service", source: "victoria", results }], ["dental"], { title: "Dental care in Medicare", concern: "Long waits", position: "Cover it" }).map((page: any) => page.title), ["Dental Benefits Act 2008"]);
  const law = [{ title: "Disability Standards for Accessible Public Transport 2002", url: "https://x.example/law", snippet: "" }];
  assert.equal(choosePages([{ query: "accessible tram stops", source: "legislation", results: law }], ["tram"], { title: "Tram stops", concern: "Steps", position: "Fix them" }).length, 1);
  assert.equal(choosePages([{ query: "accessible tram stops", source: "victoria", results: law }], ["tram"], { title: "Tram stops", concern: "Steps", position: "Fix them" }).length, 0);
  const quotes = ["A tram derailed in Moonee Ponds last year.", "Only a third of tram stops are accessible today."];
  const study = await researchTopic({
    campaign: { title: "Tram stops", concern: "Steps", position: "Fix them" }, questions: [], withoutPersonal: (text: string) => text,
    web: { search: async () => ({ label: "x", results: [{ title: "Tram plan", url: "https://x.example/p", snippet: "" }] }), read: async () => ({ url: "https://x.example/p", text: quotes.join("\n") }) },
    judge: async ({ contract, instruction }: any) => contract.name === "topic-plan" ? { core: ["tram"], phrases: ["tram stops"], objections: [], state: "none", health: false }
      : contract.name === "topic-worth" ? { reason: "", answer: instruction.includes("derailed") ? "no" : "yes" } : { passages: quotes.map((quote) => ({ quote, why: "", bearing: "supports" })) }
  });
  assert.deepEqual([study.findings.map((entry: any) => entry.quote), study.dropped], [[quotes[1]], 1]);
});

test("a page still loading is not reported as finding nothing, and a federal law is read from its own document", async () => {
  const { createResearch } = await load("web-research.js");
  const opened: string[] = [];
  const document = "https://www.legislation.gov.au/F2005B01059/latest/latest/text/original/epub/OEBPS/document_1/document_1.html";
  let empty = "Refine search";
  const research = createResearch({ pause: 0, searchWeb: async () => ({}), readWeb: async (url: string) => {
    opened.push(url);
    if (url === document) return { status: 200, text: "8.1 Boarding points\n(1) Boarding points must be accessible to every passenger who uses a wheelchair.\nThis is the law as in force on 13 October 2026 (the compilation date).\n...[truncated]" };
    if (url.includes("F2014L01748")) return { status: 200, text: "Legislation text\nView document" };
    return url.includes("aihw") ? { status: 200, text: empty } : { status: 200, title: "Standards", text: "Table of contents", links: [{ text: "8.1", href: `${document}#_Toc1` }] };
  } });
  await assert.rejects(research.search({ query: "dental care", source: "aihw" }), /did not finish loading/);
  assert.equal(opened.length, 2);
  empty = 'Sorry, we couldn\'t find any results matching "x"';
  assert.deepEqual((await research.search({ query: "x", source: "aihw" })).results, []);
  const law = await research.read({ url: "https://www.legislation.gov.au/F2005B01059/latest/text", query: "boarding" });
  assert.equal(law.text, "(1) Boarding points must be accessible to every passenger who uses a wheelchair.");
  assert.deepEqual([law.dated, law.partial], ["13 October 2026", true]);
  await assert.rejects(research.read({ url: "https://www.legislation.gov.au/F2014L01748/latest/text" }), /did not load/);
});

test("a chat search never carries the principal's name", async () => {
  const { domain, outside } = await ledger();
  let asked = "";
  Object.assign(outside.web, { search: async ({ query }: any) => { asked = query; return { query, label: "x", results: [] }; }, read: async () => ({}) });
  outside.reading = { query: "Sam Example shelter minister", source: "parliament" };
  await domain.research!({ message: "Look up the minister for shelters" });
  assert.equal(asked, "shelter minister");
  assert.equal(await domain.research!({ message: "Thanks, that helps." }), null);
});

test("when nothing was found, details from the model's memory are not given as an answer", async () => {
  const looked = (extra: object) => ({ message: "Look up the law", history: [], scratch: new Map<string, unknown>([["lexvox.research", { query: "bus access law", label: "Federal legislation", results: [], pages: [], ...extra }]]) }) as any;
  const invented = "It is the Made Up Transport Act 1999.";
  const reply = (await lexvox.review!(looked({}), invented) as any).reply;
  assert.match(reply, /found nothing I can rely on/);
  assert.doesNotMatch(reply, /Made Up/);
  assert.match((await lexvox.review!(looked({ pages: [{ url: "https://a.example", title: "A", text: "x" }] }), invented) as any).reply, /Check first[\s\S]*Made Up/);
});

test("replies that claim a sending or give an unrecorded address are corrected", () => {
  assert.equal(corrections("I have sent the letter to the minister.", "").length, 1);
  assert.equal(corrections("I've already emailed them.", "").length, 1);
  assert.deepEqual(corrections("Here is a draft.\n\nDear Minister,\nI have written to your office twice.", ""), []);
  assert.deepEqual(corrections("Write to contact@council.example.", "Contact@council.example"), []);
  assert.match(corrections("Write to minister@made-up.example.", "")[0]!, /minister@made-up\.example/);
  // Taken from the first live run.
  const invented = corrections("**Current minister**: [Alex Invented](https://www.example.gov.au/ministers). Under the *Corrupt Practices Act 1910* (Australia)… Once approved, it will be sent *today*.", "").join("\n");
  for (const expected of [/will be sent from this chat/, /Alex Invented \(office-holder\)/, /https:\/\/www\.example\.gov\.au\/ministers \(web/, /Corrupt Practices Act/]) assert.match(invented, expected);
  assert.deepEqual(corrections("The Local Government Act 2020 applies.", "the Local Government Act 2020"), []);
  assert.deepEqual(corrections("Would you like me to draft the letter? You can send it once approved.", ""), []);
  const briefing = { overview: "", campaigns: [{ title: "Bus shelter repairs", detail: "a" }, { title: "Library hours", detail: "b" }] };
  assert.deepEqual(relevantCampaigns(briefing, "Any news on the library?").map((entry) => entry.detail), ["b"]);
});

test("on a real Speck host: beliefs are revised, the ledger persists, and the model is given it", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lexvox-"));
  const root = path.resolve();
  fs.cpSync(path.join(root, "plugins"), path.join(directory, "plugins"), { recursive: true, filter: (source) => !/[\\/]\.runtime[\\/](?!plugin-trust\.json)/.test(source) });
  fs.cpSync(path.join(root, "profiles"), path.join(directory, "profiles"), { recursive: true });
  const config = loadConfig({ databasePath: path.join(directory, "speck.sqlite"), genesisRuntimePath: path.join(directory, "genesis"), genesisProfile: "lexvox" });
  let runtime = new SpeckRuntime(config);
  let host: Awaited<ReturnType<typeof createGenesisSpeckHost>> | null = null;
  let server: Server | null = null;
  const start = async () => {
    await runtime.initialize();
    host = await createGenesisSpeckHost(runtime, config, { speckRoot: directory });
    assert.deepEqual(host.pluginLoadErrors, []);
    server = host.app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const token = String(((await (await fetch(`${origin}/api/admin-token`, { headers: { origin } })).json()) as { token?: string }).token ?? "");
    const call = async (route: string, body?: unknown) => {
      const response = await fetch(`${origin}/api/plugins/lexvox/${route}`, { method: body ? "POST" : "GET", headers: { origin, "x-admin-token": token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const payload = await response.json() as any;
      if (!response.ok) throw new Error(payload.error);
      return payload.result ?? payload.state;
    };
    return { origin, token, call };
  };
  const stop = async () => { server?.closeAllConnections(); server?.close(); server = null; await host?.close(); host = null; runtime.close(); };
  try {
    let { origin, token, call } = await start();
    assert.equal((await fetch(`${origin}/api/plugins/lexvox/letter-approve`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" })).status, 403, "approval needs the admin token");
    const catalog = await (await fetch(`${origin}/api/plugins/list`, { headers: { origin, "x-admin-token": token } })).json() as any;
    assert.ok(catalog.uiPrimaryTabs.some((tab: any) => tab.pluginId === "lexvox"));
    assert.ok(!runtime.toolRegistry.list().some((tool) => /lexvox/i.test(tool.name)), "no model-callable tool can approve or send");
    await assert.rejects(call("constructor", { a: 1 }), /Unknown action/);

    await call("principal", { name: "Sam Example" });
    const campaign = await call("campaign", { title: "Bus shelter repairs", concern: "Shelters are broken", position: "They should be repaired" });
    const belief = await call("belief", { campaignId: campaign.id, statement: "Repairs are overdue" });
    await call("evidence", { campaignId: campaign.id, statement: "Six shelters are listed as damaged", source: "Council report", kind: "government", supports: [belief.id] });
    const [supported] = (await call("state")).campaigns[0].beliefs;
    assert.ok(supported.confidence > 0.5);
    await call("evidence", { campaignId: campaign.id, statement: "All shelters were repaired last week", source: "Council notice", kind: "government", contradicts: [belief.id] });
    const [weakened] = (await call("state")).campaigns[0].beliefs;
    assert.ok(weakened.confidence < supported.confidence);
    assert.equal(weakened.history.length, 2, "the earlier belief and the reason for each change are kept");

    await stop();
    runtime = new SpeckRuntime(config);
    ({ call } = await start());
    assert.equal((await call("state")).campaigns[0].beliefs[0].confidence, weakened.confidence, "beliefs survive a restart");

    let shown = "";
    const model = (async (_url: string, init: { body: string }) => {
      shown = JSON.parse(init.body).messages[0].content;
      return new Response(JSON.stringify({ message: { content: "I have emailed the council." } }));
    }) as unknown as typeof fetch;
    const session = { id: "s", turns: [], rules: emptyRuleLearning(), state: {}, log: [] };
    const answered = await respond(session, "Where are we up to?", { registry: runtime.modelRegistry, runtime, readerProcessorId: "", fetch: model, components: [lexvox],
      chat: { baseUrl: "http://model.invalid", model: "m", temperature: 0, contextSize: 1, outputBudget: 1, timeoutMs: 1_000 } });
    assert.match(shown, /You are LexVox/);
    assert.match(shown, /Repairs are overdue/);
    assert.match(answered.reply, /Nothing has been or will be sent from this chat/);

    const claims = (async () => new Response(JSON.stringify({ message: { content: "That has been added to your campaign." } }))) as unknown as typeof fetch;
    // No model is configured here, so the request to save fails; the reply must not claim otherwise.
    const failed = await respond(session, "Add a question to the campaign: who pays?", { registry: runtime.modelRegistry, runtime, readerProcessorId: "", fetch: claims, components: [lexvox],
      chat: { baseUrl: "http://model.invalid", model: "m", temperature: 0, contextSize: 1, outputBudget: 1, timeoutMs: 1_000 } });
    assert.match(failed.reply, /Nothing was saved/);
  } finally {
    await stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
