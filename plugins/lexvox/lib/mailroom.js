// The principal's own mailbox. Sending takes one approved letter at a time,
// started only by the principal pressing Send. Receiving opens the inbox
// read-only and keeps only messages that belong to a campaign.
//
// The password is held in Speck's encrypted secret store. Connections without
// TLS are refused.

const KEY = "mail";
const HANDLE = "lexvox.mail.password";
const SOURCE_LIMIT = 300_000;
const TEXT_LIMIT = 40_000;
const GMAIL = { imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com" };
const SHARED = new Set("gmail.com googlemail.com outlook.com hotmail.com live.com yahoo.com yahoo.com.au icloud.com me.com bigpond.com bigpond.net.au optusnet.com.au proton.me protonmail.com".split(" "));
const ADDRESS = /[^\s<>,;:"]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i;
export const addressIn = (text) => (String(text ?? "").match(ADDRESS)?.[0] ?? "").toLowerCase();
const domainOf = (address) => address.split("@")[1] ?? "";

// The office's own words, without the copy of earlier letters mail programs add.
export function withoutQuoted(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const end = lines.findIndex((line, index) => index > 0 && (/^\s*-{2,}\s*Original Message\s*-{2,}/i.test(line)
    || /^\s*On\s.{6,}wrote:\s*$/.test(`${line} ${/wrote:\s*$/.test(line) ? "" : lines[index + 1] ?? ""}`.trim())
    || (/^\s*\*?From:\*?\s/i.test(line) && lines.slice(index + 1, index + 5).some((next) => /^\s*\*?(?:Sent|Date):\*?\s/i.test(next)))));
  const kept = (end < 0 ? lines : lines.slice(0, end)).filter((line) => !/^\s*>/.test(line)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return kept || String(text ?? "").trim();
}

// A reply to one of our letters, else a message from an office we wrote to.
export function matchMessage(message, known) {
  const letter = known.letters.find((entry) => entry.messageId && message.references.includes(entry.messageId));
  if (letter) return { campaignId: letter.campaignId, officeId: letter.officeId, matchedBy: "a reply to your letter" };
  const exact = known.offices.find((office) => office.address === message.from);
  const office = exact ?? known.offices.find((entry) => domainOf(entry.address) === domainOf(message.from) && !SHARED.has(domainOf(message.from)));
  if (!office) return null;
  const campaigns = [...new Set(known.letters.filter((entry) => entry.officeId === office.id).map((entry) => entry.campaignId))];
  return { campaignId: campaigns.length === 1 ? campaigns[0] : null, officeId: office.id, matchedBy: exact ? "the office's address" : "the office's domain" };
}

// Once sending has begun, only the server's own refusal proves the letter did
// not go. A dropped connection proves nothing: nodemailer reports one as a
// connection failure even when the whole letter had been handed over.
export const certainlyNotSent = (error) => Number(error?.responseCode) >= 400;

const liveClients = {
  smtp: async (options) => (await import("nodemailer")).default.createTransport(options),
  imap: async (options) => new (await import("imapflow")).ImapFlow(options),
  parse: async (source) => (await import("mailparser")).simpleParser(source)
};

export function createMailroom({ dataApi, secrets, ledger, clients = liveClients, now = () => Date.now() }) {
  let busy = null;
  const load = async () => await dataApi.readJson(KEY, null);

  function connection(account, pass) {
    const auth = { user: account.user, pass };
    return {
      smtp: { host: account.smtpHost, port: account.smtpPort, secure: account.smtpPort === 465, requireTLS: account.smtpPort !== 465, auth, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 45_000 },
      imap: { host: account.imapHost, port: account.imapPort, secure: account.imapPort === 993, doSTARTTLS: account.imapPort === 993 ? undefined : true, auth, logger: false, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 45_000 }
    };
  }
  async function account() {
    const saved = await load();
    const pass = saved ? await secrets.get(HANDLE) : null;
    if (!saved || !pass) throw new Error("Set up your email account first, under Your details");
    return { saved, ...connection(saved, pass) };
  }
  const explain = (error, host) => new Error(error?.authenticationFailed || error?.code === "EAUTH"
    ? /gmail/.test(host) ? "Gmail refused the sign-in. It needs a 16-letter app password (Google Account, Security, App passwords), not your usual password." : "The mail server refused the username or password"
    : `Could not use ${host}: ${error?.message ?? error}`);

  async function withInbox(options, work) {
    const client = await clients.imap(options);
    // Without a listener a dropped connection would stop the whole app.
    client.on?.("error", () => {});
    try { await client.connect(); return await work(client); }
    catch (error) { throw explain(error, options.host); }
    finally { await client.logout().catch(() => client.close?.()); }
  }

  // Both sign-ins must work before anything is saved. No message is sent.
  async function saveAccount(args) {
    const previous = await load();
    const email = addressIn(args.email);
    if (!email) throw new Error("Your email address is required");
    const preset = ["gmail.com", "googlemail.com"].includes(domainOf(email)) ? GMAIL : {};
    const port = (value, fallback, allowed, label) => {
      const number = Number(value || fallback);
      if (!allowed.includes(number)) throw new Error(`${label} port must be one of: ${allowed.join(", ")}`);
      return number;
    };
    const next = {
      email, user: String(args.user || email).trim(),
      imapHost: String(args.imapHost || preset.imapHost || "").trim(), imapPort: port(args.imapPort, 993, [993, 143], "Incoming mail"),
      smtpHost: String(args.smtpHost || preset.smtpHost || "").trim(), smtpPort: port(args.smtpPort, 465, [465, 587], "Outgoing mail")
    };
    if (!next.imapHost || !next.smtpHost) throw new Error("Your provider's incoming (IMAP) and outgoing (SMTP) servers are required");
    let pass = String(args.password ?? "");
    if (/gmail/.test(next.imapHost) && /^[a-z ]{16,}$/i.test(pass)) pass = pass.replace(/\s/g, "");
    // A stored password is never offered to a different server or user.
    const same = previous && ["user", "imapHost", "smtpHost"].every((field) => previous[field] === next[field]);
    if (!pass && same) pass = await secrets.get(HANDLE) ?? "";
    if (!pass) throw new Error("The password is required");
    const options = connection(next, pass);
    await withInbox(options.imap, async () => {});
    const transport = await clients.smtp(options.smtp);
    try { await transport.verify(); } catch (error) { throw explain(error, next.smtpHost); } finally { transport.close?.(); }
    await secrets.set(HANDLE, pass);
    await dataApi.writeJson(KEY, { ...next, ...(same ? { lastUid: previous.lastUid, uidValidity: previous.uidValidity } : {}), checkedAt: same ? previous.checkedAt : "", error: "" });
    return status();
  }
  async function removeAccount() {
    await secrets.delete(HANDLE);
    await dataApi.writeJson(KEY, null);
    return status();
  }
  async function status() {
    const saved = await load();
    if (!saved) return { configured: false };
    const { lastUid, uidValidity, ...shown } = saved;
    return { configured: true, ...shown };
  }

  async function send({ id }) {
    const { saved, smtp, imap } = await account();
    const letter = await ledger.beginSend({ id, from: saved.email });
    let raw, begun = false;
    try {
      const composer = await clients.smtp({ streamTransport: true, buffer: true, newline: "windows" });
      raw = (await composer.sendMail({
        from: { name: letter.fromName, address: saved.email }, to: letter.to, subject: letter.subject, text: letter.body, messageId: letter.messageId,
        ...(letter.inReplyTo ? { inReplyTo: letter.inReplyTo, references: letter.references } : {})
      })).message;
      const transport = await clients.smtp(smtp);
      try { await transport.verify(); begun = true; await transport.sendMail({ envelope: { from: saved.email, to: [letter.to] }, raw }); } finally { transport.close?.(); }
    } catch (error) {
      const refused = !begun || certainlyNotSent(error);
      const reason = explain(error, saved.smtpHost).message;
      await ledger.finishSend({ id, outcome: refused ? "not-sent" : "unknown", reason });
      throw new Error(refused ? `Not sent. ${reason}` : `The connection was lost while sending. Check your Sent folder, then say whether it went. (${reason})`);
    }
    const sent = await ledger.finishSend({ id, outcome: "sent" });
    // Gmail files its own copy; other servers need one put in Sent.
    if (!/gmail/.test(saved.smtpHost)) {
      await withInbox(imap, async (client) => {
        const folder = (await client.list()).find((entry) => entry.specialUse === "\\Sent");
        if (folder) await client.append(folder.path, raw, ["\\Seen"]);
      }).catch(() => {});
    }
    return sent;
  }

  async function read() {
    const { saved, imap } = await account();
    const known = await ledger.knownCorrespondence();
    if (!known.letters.length) return { found: 0 };
    let cursor = {};
    const found = [];
    try {
      await withInbox(imap, async (client) => {
        const lock = await client.getMailboxLock("INBOX", { readOnly: true });
        try {
          const uidValidity = String(client.mailbox.uidValidity);
          const resume = saved.uidValidity === uidValidity && Number(saved.lastUid) > 0 && saved.knownSince === known.since;
          const range = resume ? `${saved.lastUid + 1}:*` : { since: new Date(`${known.since}T00:00:00`) };
          let lastUid = resume ? saved.lastUid : 0;
          const candidates = [];
          for await (const item of client.fetch(range, { uid: true, envelope: true, internalDate: true, headers: ["references", "in-reply-to"] }, { uid: true })) {
            if (resume && item.uid <= saved.lastUid) continue;
            lastUid = Math.max(lastUid, item.uid);
            const from = (item.envelope?.from?.[0]?.address ?? "").toLowerCase();
            if (!from || from === saved.email) continue;
            const match = matchMessage({ from, references: String(item.headers ?? "").match(/<[^<>\s]+>/g) ?? [] }, known);
            if (match) candidates.push({ uid: item.uid, from, match, item });
          }
          // Only messages that belong to a campaign are opened.
          for (const { uid, from, match, item } of candidates) {
            const { source } = await client.fetchOne(String(uid), { source: { maxLength: SOURCE_LIMIT } }, { uid: true });
            const parsed = await clients.parse(source);
            found.push({
              messageId: item.envelope.messageId || `<${uidValidity}.${uid}@inbox>`, from, subject: String(item.envelope.subject ?? ""), ...match,
              receivedAt: new Date(item.internalDate ?? item.envelope.date ?? now()).getTime(), text: withoutQuoted(parsed.text).slice(0, TEXT_LIMIT),
              attachments: (parsed.attachments ?? []).map((entry) => entry.filename || "unnamed file").slice(0, 20)
            });
          }
          cursor = { uidValidity, lastUid, knownSince: known.since };
        } finally { lock.release(); }
      });
    } catch (error) {
      await dataApi.writeJson(KEY, { ...(await load()), error: error.message, checkedAt: new Date(now()).toISOString() });
      throw error;
    }
    const added = await ledger.receive(found);
    // The place is moved on only once the messages are safely in the ledger.
    await dataApi.writeJson(KEY, { ...(await load()), ...cursor, error: "", checkedAt: new Date(now()).toISOString() });
    return { found: added.length };
  }
  const check = () => busy ??= read().finally(() => { busy = null; });

  return { saveAccount, removeAccount, status, send, check };
}
