// LexVox's campaign ledger and persistence engine.
//
// Everything that can be decided without a model is decided here: who has
// been asked what, which questions are still open, when a follow-up is due,
// and whether a letter may go out. Beliefs, evidence and commitments are also
// kept in Speck (one worker per campaign), whose belief revision sets each
// belief's confidence and keeps its history.
//
// A letter is drafted, approved by the principal, and then either sent from
// the principal's mailbox when they press Send (mailroom.js) or recorded as
// sent once they have sent it themselves. Nothing here sends.

import { createHash, randomUUID } from "node:crypto";
import { addBusinessDays, dateOf, isDate } from "./business-days.js";
import { NEW, asksForNew, asksToSave, checkIntake, intakeRequest } from "./intake.js";
import { composeLetter } from "./letters.js";
import { addressIn } from "./mailroom.js";
import { campaignRecord } from "./record.js";
import { SOURCES, addressesIn, asksToLookUp, byTitle, queryRequest } from "./web-research.js";
import { questionIdeas } from "./question-ideas.js";
import { researchTopic } from "./topic-research.js";
import { checkReading, flatten, readingRequest } from "./reply-reading.js";

const KEY = "lexvox";
export const RESPONSE_CLASSES = ["acknowledgement", "substantive", "partial", "generic", "referral", "commitment", "refusal", "contradictory"];
// Default reliability of each kind of source, in the charter's order of priority.
export const EVIDENCE_KINDS = { government: 0.9, legislation: 0.95, statutory: 0.85, research: 0.8, journalism: 0.6, community: 0.4, commentary: 0.3 };
export const STANDINGS = ["fact", "inference", "opinion"];
const CAMPAIGN_STATUSES = ["active", "paused", "resolved", "closed"];
const FINDINGS = ["answered", "partial", "unanswered"];
const FIRST_WAIT = 10;
const LATER_WAIT = 12;
const LETTERS_BEFORE_ESCALATION = 3;
const MODEL_READS = 5_000;
const CHANGE_LINES = 40;
const NON_ANSWERS_BEFORE_ESCALATION = 3;

const empty = () => ({ version: 1, principal: null, campaigns: [], offices: [], questions: [], evidence: [], beliefs: [], letters: [], responses: [], commitments: [], pages: [], proposals: [], studies: [], inbox: [], seenMail: [], intakeWorkerId: null, log: [], sequence: 0 });
const clean = (value, limit = 4_000) => String(value ?? "").replace(/\r\n/g, "\n").trim().slice(0, limit);
const hash = (letter) => createHash("sha256").update(JSON.stringify([letter.officeId, letter.subject, letter.body])).digest("hex");
// Letters not finished with. One being sent, or whose sending is in doubt,
// can be neither edited nor cancelled.
const UNFINISHED = ["draft", "approved", "sending", "unconfirmed"];

// Letters and responses in the order they happened: by date, then as recorded.
const moment = (date, sequence) => `${date}#${String(sequence).padStart(8, "0")}`;
const inOrder = (a, b) => a.at.localeCompare(b.at);

function required(value, label, limit) {
  const text = clean(value, limit);
  if (!text) throw new Error(`${label} is required`);
  return text;
}
function choice(value, allowed, label) {
  if (!allowed.includes(value)) throw new Error(`${label} must be one of: ${allowed.join(", ")}`);
  return value;
}
function webAddress(value) {
  const text = clean(value, 1_000);
  if (!text) return "";
  let url;
  try { url = new URL(text); } catch { throw new Error("The source link must be a web address"); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("The source link must be a web address");
  return url.toString();
}

// speck: { createWorker, recordEvidence, proposeBelief, rankBeliefs, createCommitment, updateCommitment }
export function createLexVoxDomain({ dataApi, speck, readPage, web, now = () => Date.now() }) {
  let queue = Promise.resolve();
  const today = () => dateOf(now());
  const read = async () => ({ ...empty(), ...(await dataApi.readJson(KEY, null) ?? {}) });

  // One change at a time, saved whole, so two requests cannot lose each other's work.
  function change(work) {
    const run = queue.then(async () => {
      const state = await read();
      const result = await work(state);
      await dataApi.writeJson(KEY, state);
      return structuredClone(result);
    });
    queue = run.catch(() => {});
    return run;
  }
  const find = (list, id, label) => {
    const found = list.find((entry) => entry.id === id);
    if (!found) throw new Error(`${label} not found`);
    return found;
  };
  const note = (state, campaignId, event, detail = "") => state.log.push({ at: new Date(now()).toISOString(), campaignId, event, detail });
  const pastDate = (value, label) => {
    const date = clean(value) || today();
    if (!isDate(date)) throw new Error(`${label} must be a date (YYYY-MM-DD)`);
    if (date > today()) throw new Error(`${label} cannot be in the future`);
    return date;
  };
  const openCampaign = (state, id) => {
    const campaign = find(state.campaigns, id, "Campaign");
    if (["resolved", "closed"].includes(campaign.status)) throw new Error("This campaign is finished; reopen it first");
    return campaign;
  };
  const beliefRelations = (state, campaignId, args) => ["supports", "contradicts"].flatMap((direction) => [args[direction] ?? []].flat().filter(Boolean).map((id) => {
    const belief = find(state.beliefs, id, "Belief");
    if (belief.campaignId !== campaignId) throw new Error("That belief belongs to another campaign");
    return { beliefId: id, hypothesisId: belief.hypothesisId, direction };
  }));

  // ---- principal, campaigns, offices, questions ----

  const savePrincipal = (args) => change((state) => {
    state.principal = {
      name: required(args.name, "Your name", 200),
      electorate: clean(args.electorate, 200),
      replyTo: clean(args.replyTo, 300),
      discloseAi: args.discloseAi !== false
    };
    note(state, null, "principal-saved");
    return state.principal;
  });

  const saveCampaign = (args) => change(async (state) => {
    const existing = args.id ? find(state.campaigns, args.id, "Campaign") : null;
    const position = required(args.position ?? existing?.position, "Your position");
    const fields = {
      title: required(args.title ?? existing?.title, "Title", 200),
      concern: required(args.concern ?? existing?.concern, "The concern"),
      position,
      objective: clean(args.objective ?? existing?.objective),
      requestedOutcome: clean(args.requestedOutcome ?? existing?.requestedOutcome),
      successMeasure: clean(args.successMeasure ?? existing?.successMeasure),
      jurisdiction: clean(args.jurisdiction ?? existing?.jurisdiction, 200)
    };
    if (existing) {
      if (existing.position !== position) {
        existing.positionHistory.push({ position: existing.position, until: today() });
        note(state, existing.id, "position-changed", position);
        // An approval covers the position it was given for.
        for (const letter of state.letters.filter((entry) => entry.campaignId === existing.id && entry.status === "approved")) {
          letter.status = "draft"; letter.approval = null;
          note(state, existing.id, "approval-withdrawn", `"${letter.subject}": the position changed`);
        }
      }
      return Object.assign(existing, fields);
    }
    const worker = await speck.createWorker(`Advocacy campaign: ${fields.title}`, ["lexvox:campaign"]);
    const campaign = { id: randomUUID(), ...fields, status: "active", outcome: "", workerId: worker.id, positionHistory: [], createdOn: today() };
    state.campaigns.push(campaign);
    note(state, campaign.id, "campaign-created", campaign.title);
    return campaign;
  });

  const setCampaignStatus = (args) => change((state) => {
    const campaign = find(state.campaigns, args.id, "Campaign");
    campaign.status = choice(args.status, CAMPAIGN_STATUSES, "Status");
    // An ending is recorded as what happened, failures included.
    if (["resolved", "closed"].includes(campaign.status)) campaign.outcome = required(args.outcome, "What actually happened");
    note(state, campaign.id, `campaign-${campaign.status}`, campaign.outcome);
    return campaign;
  });

  const saveOffice = (args) => change((state) => {
    const existing = args.id ? find(state.offices, args.id, "Office") : null;
    const channel = clean(args.channel ?? existing?.channel, 300);
    const channelSource = webAddress(args.channelSource ?? existing?.channelSource);
    if (channel && !channelSource) throw new Error("Say where the contact channel was confirmed (the official page's address)");
    const days = Number(args.responseDays ?? existing?.responseDays ?? 0);
    if (!Number.isInteger(days) || days < 0 || days > 120) throw new Error("Response standard must be 0 to 120 business days");
    const fields = {
      name: required(args.name ?? existing?.name, "Name", 200),
      role: clean(args.role ?? existing?.role, 300),
      level: choice(args.level ?? existing?.level ?? "federal", ["federal", "state", "local", "independent"], "Level"),
      salutation: clean(args.salutation ?? existing?.salutation, 200),
      authority: clean(args.authority ?? existing?.authority, 1_000),
      channel, channelSource, responseDays: days
    };
    if (existing) return Object.assign(existing, fields);
    const office = { id: randomUUID(), ...fields, ceased: null };
    state.offices.push(office);
    note(state, null, "office-added", office.name);
    return office;
  });

  // An office's request that correspondence cease is honoured in every campaign.
  const ceaseContact = (args) => change((state) => {
    const office = find(state.offices, args.id, "Office");
    office.ceased = { on: today(), reason: required(args.reason, "What the office asked", 1_000) };
    for (const letter of state.letters.filter((entry) => entry.officeId === office.id && ["draft", "approved"].includes(entry.status))) {
      letter.status = "cancelled"; letter.approval = null;
    }
    note(state, null, "contact-ceased", office.name);
    return office;
  });

  const addQuestion = (args) => change((state) => {
    const campaign = openCampaign(state, args.campaignId);
    const question = { id: randomUUID(), campaignId: campaign.id, text: required(args.text, "The question", 1_000), status: "open", findings: [] };
    state.questions.push(question);
    note(state, campaign.id, "question-added", question.text);
    return question;
  });
  const withdrawQuestion = (args) => change((state) => {
    const question = find(state.questions, args.id, "Question");
    question.status = "withdrawn";
    note(state, question.campaignId, "question-withdrawn", question.text);
    return question;
  });

  // ---- evidence and beliefs (Speck) ----

  const addBelief = (args) => change(async (state) => {
    const campaign = openCampaign(state, args.campaignId);
    const statement = required(args.statement, "The belief", 1_000);
    const hypothesis = await speck.proposeBelief(campaign.workerId, statement);
    const belief = { id: randomUUID(), campaignId: campaign.id, statement, hypothesisId: hypothesis.id };
    state.beliefs.push(belief);
    note(state, campaign.id, "belief-stated", statement);
    return belief;
  });

  const addEvidence = (args) => change(async (state) => {
    const campaign = openCampaign(state, args.campaignId);
    const kind = choice(args.kind, Object.keys(EVIDENCE_KINDS), "Kind of source");
    const entry = {
      id: randomUUID(), campaignId: campaign.id,
      statement: required(args.statement, "What the evidence says", 2_000),
      source: required(args.source, "The source", 300),
      url: webAddress(args.url), date: clean(args.date), kind,
      standing: choice(args.standing ?? "fact", STANDINGS, "Standing"),
      uncertainty: clean(args.uncertainty, 1_000), recordedOn: today()
    };
    if (entry.date && !isDate(entry.date)) throw new Error("The source date must be a date (YYYY-MM-DD)");
    const relations = beliefRelations(state, campaign.id, args);
    const recorded = await speck.recordEvidence(campaign.workerId, entry.statement, `${entry.source}${entry.url ? ` <${entry.url}>` : ""}`, EVIDENCE_KINDS[kind], relations);
    entry.speckId = recorded.id;
    entry.relations = relations.map(({ beliefId, direction }) => ({ beliefId, direction }));
    state.evidence.push(entry);
    note(state, campaign.id, "evidence-recorded", `${entry.statement} (${entry.source})`);
    return entry;
  });

  // ---- proposals from chat ----

  const intakeWorker = async () => (await read()).intakeWorkerId
    ?? await change(async (state) => state.intakeWorkerId ??= (await speck.createWorker("Reading what the principal asks for", ["lexvox:campaign"])).id);

  // Waits in the tray; nothing here is part of any campaign's record.
  async function propose({ message, history = "" }) {
    if (!asksToSave(message)) return null;
    const state = await read();
    const open = state.campaigns.filter((campaign) => ["active", "paused"].includes(campaign.status));
    const choices = asksForNew(message) ? [NEW] : open.map((campaign) => campaign.title);
    if (!choices.length) return [];
    const workerId = await intakeWorker();
    const said = `${history}\n${message}`;
    const found = checkIntake(await speck.judge(workerId, intakeRequest(message, history, choices)), said);
    const campaign = found.isNew ? null : open.find((entry) => entry.title === found.campaign);
    if (!campaign && !found.isNew) return [];
    const items = found.isNew
      ? found.newCampaign.concern ? [{ kind: "campaign", ...found.newCampaign, questions: found.questions, beliefs: found.beliefs }] : []
      : [...found.questions.map((text) => ({ kind: "question", text })), ...found.beliefs.map((statement) => ({ kind: "belief", statement })), ...found.evidence.map((entry) => ({ kind: "evidence", ...entry }))];
    return change((current) => {
      const known = new Set([...current.questions.map((entry) => entry.text), ...current.beliefs.map((entry) => entry.statement), ...current.evidence.map((entry) => entry.statement), ...current.proposals.map((entry) => entry.text ?? entry.statement ?? entry.concern)].map(flatten));
      const added = items.filter((item) => !known.has(flatten(item.text ?? item.statement ?? item.concern)))
        .map((item) => ({ id: randomUUID(), campaignId: campaign?.id ?? null, proposedOn: today(), ...item }));
      current.proposals.push(...added);
      return added;
    });
  }

  const dismissProposal = (args) => change((state) => {
    const proposal = find(state.proposals, args.id, "Proposal");
    state.proposals = state.proposals.filter((entry) => entry !== proposal);
    return { id: proposal.id };
  });

  // Accepting records what the principal has on screen, by the ordinary route.
  async function acceptProposal(args) {
    const { id, ...fields } = args;
    const proposal = find((await read()).proposals, id, "Proposal");
    const lines = (text) => clean(text).split("\n").map((entry) => entry.trim()).filter(Boolean);
    if (proposal.kind === "campaign") {
      const campaign = await saveCampaign({ title: fields.title, concern: fields.concern, position: fields.position });
      await dismissProposal({ id });
      for (const text of lines(fields.questions)) await addQuestion({ campaignId: campaign.id, text });
      for (const statement of lines(fields.beliefs)) await addBelief({ campaignId: campaign.id, statement });
      return campaign;
    }
    const record = { question: addQuestion, belief: addBelief, evidence: addEvidence }[proposal.kind];
    const saved = await record({ ...fields, campaignId: proposal.campaignId });
    await dismissProposal({ id });
    return saved;
  }

  // ---- letters ----

  const threadFacts = (state, campaignId, officeId) => {
    const own = (entry) => entry.campaignId === campaignId && entry.officeId === officeId;
    const letters = state.letters.filter((entry) => own(entry) && entry.status === "sent").sort(inOrder);
    const responses = state.responses.filter(own).sort(inOrder);
    const asked = new Set(letters.flatMap((letter) => letter.questionIds));
    return {
      letters, responses,
      pending: state.letters.find((entry) => own(entry) && UNFINISHED.includes(entry.status)) ?? null,
      outstanding: state.questions.filter((question) => asked.has(question.id) && ["open", "partial"].includes(question.status)),
      commitments: state.commitments.filter((entry) => own(entry) && entry.status === "outstanding")
    };
  };

  function draft(state, args, preparedBy) {
    const campaign = openCampaign(state, args.campaignId);
    const office = find(state.offices, args.officeId, "Office");
    if (!state.principal) throw new Error("Save your own details first: every letter identifies you");
    if (office.ceased) throw new Error(`${office.name} asked that correspondence cease; use another accountability process`);
    const facts = threadFacts(state, campaign.id, office.id);
    if (facts.pending) throw new Error("There is already a letter to this office waiting; finish or cancel it first");
    const previous = facts.letters.at(-1) ?? null;
    const last = facts.responses.at(-1) ?? null;
    const response = last && (!previous || last.at > previous.at) ? last : null;
    const kind = previous ? (response ? "clarification" : "follow-up") : args.escalatedFrom ? "escalation" : "initial";
    const open = state.questions.filter((question) => question.campaignId === campaign.id && ["open", "partial"].includes(question.status));
    const questions = previous ? facts.outstanding : open;
    if (!previous && !questions.length) throw new Error("Add at least one specific question before writing");
    if (previous && !questions.length && !facts.commitments.length) throw new Error("Nothing is outstanding with this office");
    const history = args.escalatedFrom ? (() => {
      const from = find(state.offices, args.escalatedFrom, "Office");
      const earlier = threadFacts(state, campaign.id, from.id);
      return [
        ...earlier.letters.map((letter) => ({ at: letter.at, text: `${letter.sentOn}: I wrote to ${from.name}` })),
        ...earlier.responses.map((entry) => ({ at: entry.at, text: `${entry.receivedOn}: ${from.name} replied (${entry.class})` }))
      ].sort(inOrder).map((entry) => entry.text);
    })() : [];
    // Only sourced facts are stated as facts; the rest stays in the record.
    const recorded = state.evidence.filter((entry) => entry.campaignId === campaign.id);
    const against = (entry) => entry.relations.some((relation) => relation.direction === "contradicts");
    const evidence = recorded.filter((entry) => entry.standing === "fact" && entry.url && entry.kind !== "commentary" && !against(entry));
    // What the letter leaves out is told to the principal before approval.
    const leftOut = previous ? [] : recorded.filter((entry) => !evidence.includes(entry)).map((entry) =>
      `${entry.statement} (${against(entry) ? "it counts against a belief of yours" : entry.standing !== "fact" ? `recorded as ${entry.standing}` : entry.kind === "commentary" ? "commentary" : "no source link"})`);
    const { subject, body } = composeLetter({ kind, principal: state.principal, campaign, office, questions, evidence, previous, response, history, commitments: previous ? facts.commitments : [] });
    const letter = { id: randomUUID(), campaignId: campaign.id, officeId: office.id, kind, subject, body, questionIds: questions.map((question) => question.id), leftOut, escalatedFrom: args.escalatedFrom || null, status: "draft", approval: null, sentOn: null, at: null, preparedBy, createdOn: today() };
    state.letters.push(letter);
    note(state, campaign.id, "letter-drafted", `${kind} to ${office.name}`);
    return letter;
  }
  const draftLetter = (args) => change((state) => draft(state, args, "principal"));

  const editLetter = (args) => change((state) => {
    const letter = find(state.letters, args.id, "Letter");
    if (!["draft", "approved"].includes(letter.status)) throw new Error("Only an unsent letter can be edited");
    letter.subject = required(args.subject ?? letter.subject, "Subject", 300);
    letter.body = required(args.body ?? letter.body, "Letter", 20_000);
    // Approval covers the exact text it was given for.
    if (letter.approval && letter.approval.hash !== hash(letter)) {
      letter.status = "draft"; letter.approval = null;
      note(state, letter.campaignId, "approval-withdrawn", `"${letter.subject}": the text changed`);
    }
    return letter;
  });

  function objections(state, letter) {
    const office = find(state.offices, letter.officeId, "Office");
    const text = `${letter.subject}\n${letter.body}`;
    return [
      ...(office.ceased ? [`${office.name} asked that correspondence cease`] : []),
      ...(!office.channel ? [`${office.name} has no confirmed official contact channel`] : []),
      ...(!state.principal ? ["Your own details are not saved"] : !letter.body.includes(state.principal.name) ? [`The letter does not identify you (${state.principal.name})`] : []),
      ...(state.principal && !state.principal.electorate && /\bconstituent\b/i.test(text) ? ["The letter claims you are a constituent, but no electorate is saved"] : []),
      ...(/\[[^\]\n]{2,}\]|\bTODO\b|\bTBC\b/.test(text) ? ["The letter still has a placeholder in it"] : [])
    ];
  }

  // Reached only from the principal's own interface: no tool, component or
  // scheduled job calls it.
  const approveLetter = (args) => change((state) => {
    const letter = find(state.letters, args.id, "Letter");
    openCampaign(state, letter.campaignId);
    if (letter.status !== "draft") throw new Error("Only a draft can be approved");
    const problems = objections(state, letter);
    if (problems.length) throw new Error(`Not ready to approve. ${problems.join(". ")}.`);
    letter.status = "approved";
    letter.approval = { at: new Date(now()).toISOString(), hash: hash(letter), to: addressIn(find(state.offices, letter.officeId, "Office").channel) };
    note(state, letter.campaignId, "letter-approved", letter.subject);
    return letter;
  });

  const markSent = (args) => change((state) => {
    const letter = find(state.letters, args.id, "Letter");
    if (!["approved", "unconfirmed"].includes(letter.status) || letter.approval?.hash !== hash(letter)) throw new Error("Approve this exact text before sending it");
    const problems = letter.status === "unconfirmed" ? [] : objections(state, letter);
    if (problems.length) throw new Error(`${problems.join(". ")}.`);
    letter.sentOn = pastDate(args.sentOn, "The sent date");
    letter.at = moment(letter.sentOn, state.sequence += 1);
    letter.status = "sent";
    note(state, letter.campaignId, "letter-sent", letter.subject);
    return letter;
  });

  // Sending from the mailbox: marked before it starts, so a letter can never
  // be sent twice, and settled by what the mail server said.
  const beginSend = (args) => change((state) => {
    const letter = find(state.letters, args.id, "Letter");
    openCampaign(state, letter.campaignId);
    if (letter.status !== "approved" || letter.approval?.hash !== hash(letter)) throw new Error("Approve this exact text before sending it");
    const problems = objections(state, letter);
    if (problems.length) throw new Error(`${problems.join(". ")}.`);
    const to = addressIn(find(state.offices, letter.officeId, "Office").channel);
    if (!to) throw new Error("This office's contact is not an email address; send the letter another way and record the date");
    if (to !== letter.approval.to) throw new Error("The office's address changed after you approved this letter; approve it again");
    const { letters, responses } = threadFacts(state, letter.campaignId, letter.officeId);
    const references = [...letters, ...responses].sort(inOrder).map((entry) => entry.messageId).filter(Boolean);
    letter.status = "sending";
    letter.messageId = `<${randomUUID()}@${args.from.split("@")[1]}>`;
    return { to, subject: letter.subject, body: letter.body, fromName: state.principal.name, messageId: letter.messageId, inReplyTo: references.at(-1) ?? "", references };
  });
  const finishSend = (args) => change((state) => {
    const letter = find(state.letters, args.id, "Letter");
    if (letter.status !== "sending") throw new Error("That letter is not being sent");
    if (args.outcome === "sent") {
      letter.status = "sent"; letter.sentOn = today(); letter.at = moment(letter.sentOn, state.sequence += 1);
      note(state, letter.campaignId, "letter-sent", `${letter.subject} (emailed to ${letter.approval.to})`);
    } else {
      letter.status = args.outcome === "unknown" ? "unconfirmed" : "approved";
      note(state, letter.campaignId, args.outcome === "unknown" ? "sending-in-doubt" : "sending-failed", `${letter.subject}: ${args.reason}`);
    }
    return letter;
  });
  const notSent = (args) => change((state) => {
    const letter = find(state.letters, args.id, "Letter");
    if (letter.status !== "unconfirmed") throw new Error("That letter's sending is not in doubt");
    letter.status = "approved";
    note(state, letter.campaignId, "confirmed-not-sent", letter.subject);
    return letter;
  });
  // A letter still marked as being sent at start-up was interrupted.
  async function recoverSends() {
    if (!(await read()).letters.some((letter) => letter.status === "sending")) return;
    await change((state) => { for (const letter of state.letters.filter((entry) => entry.status === "sending")) { letter.status = "unconfirmed"; note(state, letter.campaignId, "sending-in-doubt", `${letter.subject}: LexVox stopped while sending`); } return null; });
  }

  // ---- mail received ----

  async function knownCorrespondence() {
    const state = await read();
    const letters = state.letters.filter((letter) => letter.status === "sent" || letter.status === "unconfirmed");
    const written = new Set(letters.map((letter) => letter.officeId));
    return {
      since: letters.map((letter) => letter.sentOn ?? letter.createdOn).sort()[0] ?? today(),
      letters: letters.map(({ messageId, campaignId, officeId }) => ({ messageId, campaignId, officeId })),
      offices: state.offices.filter((office) => written.has(office.id)).map((office) => ({ id: office.id, address: addressIn(office.channel) })).filter((office) => office.address)
    };
  }
  const receive = (messages) => messages.length ? change((state) => {
    const fresh = messages.filter((mail) => !state.seenMail.includes(mail.messageId));
    for (const mail of fresh) {
      const { receivedAt, ...rest } = mail;
      state.inbox.push({ id: randomUUID(), ...rest, receivedOn: dateOf(receivedAt) });
      state.seenMail.push(mail.messageId);
      note(state, mail.campaignId, "mail-received", `${mail.from}: ${mail.subject}`);
    }
    return fresh;
  }) : Promise.resolve([]);
  const dismissMail = (args) => change((state) => {
    const mail = find(state.inbox, args.id, "Message");
    state.inbox = state.inbox.filter((entry) => entry !== mail);
    note(state, mail.campaignId, "mail-dismissed", `${mail.from}: ${mail.subject}`);
    return { id: mail.id };
  });

  const cancelLetter = (args) => change((state) => {
    const letter = find(state.letters, args.id, "Letter");
    if (!["draft", "approved"].includes(letter.status)) throw new Error("A sent letter stays in the record");
    letter.status = "cancelled"; letter.approval = null;
    note(state, letter.campaignId, "letter-cancelled", letter.subject);
    return letter;
  });

  // ---- responses and commitments ----

  const recordResponse = (args) => change(async (state) => {
    const campaign = openCampaign(state, args.campaignId);
    const office = find(state.offices, args.officeId, "Office");
    const responseClass = choice(args.class, RESPONSE_CLASSES, "Class");
    const receivedOn = pastDate(args.receivedOn, "The received date");
    const text = required(args.text, "The response", 40_000);
    const findings = (args.findings ?? []).map((finding) => {
      const question = find(state.questions, finding.questionId, "Question");
      if (question.campaignId !== campaign.id) throw new Error("That question belongs to another campaign");
      const result = choice(finding.result, FINDINGS, "Finding");
      const quote = clean(finding.quote, 2_000);
      // A question counts as answered only by the office's own words.
      if (result !== "unanswered" && (!quote || !flatten(text).includes(flatten(quote)))) throw new Error(`Quote the words in the response that answer: "${question.text}"`);
      return { questionId: question.id, result, quote };
    });
    if (responseClass === "acknowledgement" && findings.some((finding) => finding.result !== "unanswered")) throw new Error("An acknowledgement is not an answer; choose another class");
    if (responseClass === "commitment" && !clean(args.commitment)) throw new Error("Record what was committed to");
    const mail = args.mailId ? find(state.inbox, args.mailId, "Message") : null;
    const relations = beliefRelations(state, campaign.id, args);
    const recorded = await speck.recordEvidence(campaign.workerId, text.slice(0, 4_000), `Response from ${office.name}, ${receivedOn}`, EVIDENCE_KINDS.government, relations);
    const response = { id: randomUUID(), campaignId: campaign.id, officeId: office.id, receivedOn, at: moment(receivedOn, state.sequence += 1), text, class: responseClass, findings, speckId: recorded.id, messageId: mail?.messageId ?? "" };
    if (mail) state.inbox = state.inbox.filter((entry) => entry !== mail);
    state.responses.push(response);
    for (const finding of findings) {
      const question = find(state.questions, finding.questionId, "Question");
      question.findings.push({ responseId: response.id, result: finding.result, quote: finding.quote });
      if (finding.result !== "unanswered") question.status = finding.result;
    }
    if (clean(args.commitment)) await commit(state, { campaign, office, text: args.commitment, responsible: args.responsible, dueOn: args.dueOn, responseId: response.id });
    note(state, campaign.id, "response-recorded", `${office.name}: ${responseClass}`);
    return response;
  });

  // A suggestion only: nothing is recorded until the principal records it.
  async function readReply(args) {
    const state = await read();
    const campaign = openCampaign(state, args.campaignId);
    const text = required(args.text, "The response", 40_000);
    if (text.length > MODEL_READS) throw new Error("This reply is too long for the local model to read reliably; assess it yourself");
    const questions = state.questions.filter((question) => question.campaignId === campaign.id && ["open", "partial"].includes(question.status));
    if (!questions.length) throw new Error("There are no open questions to check this reply against");
    return checkReading(await speck.judge(campaign.workerId, readingRequest(text, questions, RESPONSE_CLASSES)), text, questions);
  }

  // Suggested questions, for the principal to edit and add. Nothing is saved.
  async function suggestQuestions(args) {
    const state = await read();
    const campaign = openCampaign(state, args.id);
    const own = (entry) => entry.campaignId === campaign.id;
    const evidence = state.evidence.filter(own);
    if (!evidence.length) throw new Error("Record some evidence first; questions are suggested from it");
    return questionIdeas({ campaign, evidence, questions: state.questions.filter(own), judge: (request) => speck.judge(campaign.workerId, request) });
  }

  // ---- watched pages ----

  const watchPage = (args) => change((state) => {
    const campaign = openCampaign(state, args.campaignId);
    const url = webAddress(required(args.url, "The page address", 1_000));
    if (state.pages.some((page) => page.campaignId === campaign.id && page.url === url)) throw new Error("That page is already being watched");
    const page = { id: randomUUID(), campaignId: campaign.id, label: required(args.label, "What the page is", 200), url, lines: null, checkedOn: "", triedOn: "", error: "", change: null };
    state.pages.push(page);
    note(state, campaign.id, "page-watched", page.label);
    return page;
  });
  const unwatchPage = (args) => change((state) => {
    const page = find(state.pages, args.id, "Page");
    state.pages = state.pages.filter((entry) => entry !== page);
    note(state, page.campaignId, "page-unwatched", page.label);
    return { id: page.id };
  });
  const pageSeen = (args) => change((state) => Object.assign(find(state.pages, args.id, "Page"), { change: null }));

  // Each page is read at most once a day unless asked. Reading happens outside
  // the ledger's queue, so a slow site never holds up the principal.
  async function checkPages(args = {}) {
    const state = await read();
    const active = new Set(state.campaigns.filter((campaign) => campaign.status === "active").map((campaign) => campaign.id));
    const due = state.pages.filter((page) => args.id ? page.id === args.id : active.has(page.campaignId) && page.triedOn !== today());
    const changed = [];
    for (const { id, url } of due) {
      let lines = null, error = "";
      try { lines = await readPage(url); } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
      await change((current) => {
        const page = current.pages.find((entry) => entry.id === id);
        if (!page) return null;
        page.triedOn = today();
        page.error = error;
        if (!lines) return null;
        const before = new Set(page.lines ?? lines), after = new Set(lines);
        const added = lines.filter((line) => !before.has(line)), removed = [...before].filter((line) => !after.has(line));
        if (added.length || removed.length) {
          // Changes not yet read are added to, not replaced.
          page.change = { on: today(), added: [...new Set([...(page.change?.added ?? []), ...added])].slice(-CHANGE_LINES), removed: [...new Set([...(page.change?.removed ?? []), ...removed])].slice(-CHANGE_LINES) };
          note(current, page.campaignId, "page-changed", `${page.label}: ${added.length} added, ${removed.length} removed`);
          changed.push(page.label);
        }
        page.lines = lines;
        page.checkedOn = today();
        return null;
      });
    }
    return { checked: due.length, changed };
  }

  // What a chat message needs from the web, or null when it asks for nothing.
  // Searches go to outside sites, so the principal's details never do.
  const withoutPersonal = (state) => {
    const personal = new Set([state.principal?.name, state.principal?.replyTo].join(" ").toLowerCase().match(/[a-z0-9@.]{3,}/g) ?? []);
    return (text) => text.split(/\s+/).filter((word) => !personal.has(word.toLowerCase())).join(" ").trim();
  };

  // Takes minutes, so it runs on after the request. One at a time: the pages
  // and the model are shared. The last study of each campaign is kept.
  let studying = null;
  async function startStudy(args) {
    const state = await read(), campaign = openCampaign(state, args.id);
    if (studying && !studying.failed) throw new Error("LexVox is already researching a topic; wait for it to finish");
    const job = studying = { campaignId: campaign.id, step: "Starting", failed: "" };
    const work = async () => {
      const workerId = await intakeWorker();
      const found = await researchTopic({
        campaign, web, asked: clean(args.phrases, 300).split(/[,\n]/).map((phrase) => phrase.trim()).filter(Boolean).slice(0, 3), withoutPersonal: withoutPersonal(state), judge: (request) => speck.judge(workerId, request), progress: (step) => { job.step = step; },
        questions: state.questions.filter((entry) => entry.campaignId === campaign.id && ["open", "partial"].includes(entry.status))
      });
      await change((current) => {
        const settled = new Set([...current.evidence.filter((entry) => entry.campaignId === campaign.id).map((entry) => entry.statement), ...current.studies.filter((entry) => entry.campaignId === campaign.id).flatMap((entry) => [...(entry.settled ?? []), ...entry.findings.filter((finding) => finding.settled).map((finding) => finding.quote)])].map(flatten));
        const findings = found.findings.filter((finding) => !settled.has(flatten(finding.quote))).map((finding) => ({ id: randomUUID(), ...finding }));
        current.studies = current.studies.filter((entry) => entry.campaignId !== campaign.id);
        current.studies.push({ id: randomUUID(), campaignId: campaign.id, on: today(), ...found, findings, settled: [...settled] });
        note(current, campaign.id, "topic-researched", `Searched for: ${found.searches.map((search) => search.query).join("; ")}`);
      });
      studying = null;
    };
    job.done = work().catch((error) => { job.failed = error instanceof Error ? error.message : String(error); });
    return { started: true };
  }
  const studyFinished = () => studying?.done;
  // Used or dismissed, a passage is not offered again.
  const settleFinding = (args) => change((state) => {
    const finding = find(state.studies.flatMap((study) => study.findings), args.id, "Passage");
    finding.settled = true;
    return { id: finding.id };
  });

  async function research({ message, history = "" }) {
    if (!asksToLookUp(message)) return null;
    const state = await read();
    const read_ = async (url, query) => { try { return await web.read({ url, query }); } catch (error) { return { url, title: url, error: error instanceof Error ? error.message : String(error) }; } };
    const given = addressesIn(message);
    if (given.length) return { query: "", label: "", results: [], pages: await Promise.all(given.map((url) => read_(url, message))) };
    const workerId = await intakeWorker();
    const asked = await speck.judge(workerId, queryRequest(message, history));
    const query = withoutPersonal(state)(String(asked?.query ?? ""));
    if (!query) return null;
    try {
      const found = await web.search({ query, source: asked.source });
      const results = byTitle(found.results, query);
      const pages = await Promise.all(results.slice(0, 2).map(async (result) => ({ ...await read_(result.url, message), title: result.title })));
      return { ...found, results: results.slice(0, 6), pages };
    } catch (error) { return { query, label: "", results: [], pages: [], error: error instanceof Error ? error.message : String(error) }; }
  }

  async function commit(state, { campaign, office, text, responsible, dueOn, responseId }) {
    const due = clean(dueOn);
    if (due && !isDate(due)) throw new Error("The timeframe must be a date (YYYY-MM-DD)");
    const content = required(text, "The commitment", 2_000);
    const recorded = await speck.createCommitment(campaign.workerId, `${office.name}: ${content}`);
    state.commitments.push({ id: randomUUID(), campaignId: campaign.id, officeId: office.id, responseId, text: content, responsible: clean(responsible, 300) || office.name, dueOn: due, status: "outstanding", proof: "", speckId: recorded.id });
    note(state, campaign.id, "commitment-recorded", content);
  }

  const settleCommitment = (args) => change(async (state) => {
    const commitment = find(state.commitments, args.id, "Commitment");
    if (commitment.status !== "outstanding") throw new Error("This commitment is already settled");
    const status = choice(args.status, ["fulfilled", "not-fulfilled", "withdrawn"], "Status");
    const proof = required(args.proof, "What shows this", 2_000);
    await speck.updateCommitment(find(state.campaigns, commitment.campaignId, "Campaign").workerId, commitment.speckId, status === "fulfilled" ? "completed" : "invalidated");
    Object.assign(commitment, { status, proof });
    note(state, commitment.campaignId, `commitment-${status}`, `${commitment.text}: ${proof}`);
    return commitment;
  });

  // ---- the persistence engine ----

  // One office in one campaign: its correspondence state and what is due.
  function thread(state, campaign, office) {
    const facts = threadFacts(state, campaign.id, office.id);
    const { letters, responses, outstanding, commitments, pending } = facts;
    const on = today();
    const result = { campaignId: campaign.id, officeId: office.id, state: "not-contacted", lettersSent: letters.length, responses: responses.length, outstanding: outstanding.map((question) => question.text), nextOn: null, action: null };
    const act = (kind, text, dueOn = on) => { result.nextOn = dueOn; if (dueOn <= on) result.action = { kind, text, dueOn }; };
    if (!letters.length && !responses.length) return result;

    const lastLetter = letters.at(-1) ?? null;
    const lastResponse = responses.at(-1) ?? null;
    const meaningful = responses.filter((entry) => entry.class !== "acknowledgement");
    const since = meaningful.at(-1)?.at ?? "";
    const unanswered = letters.filter((letter) => letter.at > since).length;
    const awaitingOffice = unanswered > 0;
    const wait = office.responseDays || (unanswered <= 1 ? FIRST_WAIT : LATER_WAIT);
    const replyDue = awaitingOffice ? addBusinessDays(lastLetter.sentOn, wait) : on;
    const escalated = state.letters.some((letter) => letter.campaignId === campaign.id && letter.escalatedFrom === office.id && letter.status !== "cancelled");
    const escalate = (text) => { result.state = "escalation-required"; if (!escalated) act("escalate", text); };
    const nonAnswers = meaningful.filter((entry) => !entry.findings.some((finding) => finding.result === "answered") && entry.class !== "commitment").length;
    const overdue = commitments.filter((entry) => entry.dueOn && entry.dueOn < on);

    if (!outstanding.length && !commitments.length) {
      result.state = lastResponse && lastResponse.class !== "acknowledgement" ? "resolved" : lastResponse ? "acknowledged" : "initial-sent";
      return result;
    }
    if (unanswered >= LETTERS_BEFORE_ESCALATION && replyDue <= on) {
      escalate(`${office.name} has not answered ${unanswered} letters. Choose who has the authority to take this further.`);
      return result;
    }
    if (overdue.length) {
      result.state = "awaiting-promised-action";
      // Once chased, the office has the usual time to reply.
      const chased = awaitingOffice && overdue.every((entry) => entry.dueOn < lastLetter.sentOn);
      act("commitment-overdue", `${office.name} has not delivered by the date given: ${overdue.map((entry) => entry.text).join("; ")}`, chased ? replyDue : on);
      return result;
    }
    if (!outstanding.length) {
      const undated = commitments.find((entry) => !entry.dueOn);
      result.state = undated ? "commitment-made" : "awaiting-promised-action";
      if (undated) act("ask-timeframe", `Ask ${office.name} for a timeframe: ${undated.text}`, replyDue);
      else result.nextOn = commitments.map((entry) => entry.dueOn).sort()[0];
      return result;
    }
    if (awaitingOffice) {
      result.state = meaningful.length ? "questions-outstanding" : lastResponse ? "acknowledged" : "initial-sent";
      act("follow-up", `Follow up with ${office.name}: ${outstanding.length} question${outstanding.length === 1 ? "" : "s"} unanswered since ${lastLetter.sentOn}`, replyDue);
      return result;
    }
    // The office has replied since the last letter and something is still open.
    if (lastResponse.class === "refusal") {
      escalate(`${office.name} refused. Check the stated reason and what review is available.`);
    } else if (nonAnswers >= NON_ANSWERS_BEFORE_ESCALATION) {
      escalate(`${office.name} has replied ${nonAnswers} times without answering. Choose who can take this further.`);
    } else if (lastResponse.class === "substantive" && !lastResponse.findings.length) {
      result.state = "substantive-response";
      act("verify-response", `Check whether ${office.name}'s response actually answers the questions`);
    } else {
      result.state = lastResponse.class === "commitment" ? "commitment-made" : "incomplete-response";
      act("clarify", `${office.name} replied, but ${outstanding.length} question${outstanding.length === 1 ? " is" : "s are"} still open`);
    }
    return result;
  }

  function campaignThreads(state, campaign) {
    const involved = new Set([...state.letters.filter((entry) => entry.status !== "cancelled"), ...state.responses].filter((entry) => entry.campaignId === campaign.id).map((entry) => entry.officeId));
    return state.offices.filter((office) => involved.has(office.id)).map((office) => thread(state, campaign, office));
  }

  // What needs doing, across every active campaign, soonest first.
  function agenda(state) {
    const items = [];
    if (!state.principal) items.push({ kind: "setup", campaignId: null, dueOn: today(), text: "Save your own details, so letters identify you accurately" });
    for (const mail of state.inbox) items.push({ kind: "mail", campaignId: mail.campaignId, campaign: state.campaigns.find((entry) => entry.id === mail.campaignId)?.title, officeId: mail.officeId, dueOn: mail.receivedOn, text: `Read and assess the message from ${mail.from}: ${mail.subject}` });
    if (state.proposals.length) items.push({ kind: "proposals", campaignId: null, dueOn: state.proposals[0].proposedOn, text: `${state.proposals.length} item${state.proposals.length === 1 ? "" : "s"} from chat waiting for you to accept` });
    for (const campaign of state.campaigns.filter((entry) => entry.status === "active")) {
      const add = (kind, text, extra = {}) => items.push({ kind, campaignId: campaign.id, campaign: campaign.title, dueOn: today(), text, ...extra });
      const own = (entry) => entry.campaignId === campaign.id;
      if (!state.evidence.some(own)) add("research", "Record evidence before writing to anyone");
      if (!state.questions.some(own)) add("setup", "Add the specific questions you want answered");
      for (const page of state.pages.filter(own)) {
        if (page.change) add("page-changed", `${page.label} changed. Check whether it matters.`, { dueOn: page.change.on });
        else if (page.error) add("page-unreadable", `${page.label} could not be checked: ${page.error}`, { dueOn: page.triedOn });
      }
      for (const letter of state.letters.filter(own)) {
        const office = state.offices.find((entry) => entry.id === letter.officeId)?.name;
        if (letter.status === "draft") add("approve", `A letter to ${office} is waiting for your approval`, { officeId: letter.officeId, letterId: letter.id });
        if (letter.status === "unconfirmed") add("send", `Check whether the letter to ${office} was sent`, { officeId: letter.officeId, letterId: letter.id });
        if (letter.status === "approved") add("send", `The approved letter to ${office} is ready to send`, { officeId: letter.officeId, letterId: letter.id });
      }
      for (const entry of campaignThreads(state, campaign)) {
        const waiting = state.letters.some((letter) => own(letter) && letter.officeId === entry.officeId && UNFINISHED.includes(letter.status))
          // A reply waiting to be read may already answer the questions.
          || state.inbox.some((mail) => mail.officeId === entry.officeId && (!mail.campaignId || mail.campaignId === campaign.id));
        const ceased = state.offices.find((office) => office.id === entry.officeId)?.ceased;
        if (entry.action && !waiting) add(ceased ? "escalate" : entry.action.kind, ceased ? `${entry.action.text} (this office asked for no more letters; use another process)` : entry.action.text, { officeId: entry.officeId, dueOn: entry.action.dueOn });
      }
    }
    return items.sort((left, right) => left.dueOn.localeCompare(right.dueOn));
  }

  // Idle reflection: letters that have become due are drafted, so the
  // principal finds them ready to read. It never approves and never sends,
  // and when nothing is due it changes nothing.
  async function reflect() {
    const DRAFTABLE = ["follow-up", "clarify", "ask-timeframe", "commitment-overdue"];
    const due = (state) => state.principal ? agenda(state).filter((item) => DRAFTABLE.includes(item.kind)) : [];
    if (!due(await read()).length) return [];
    return change((state) => due(state).map((item) => draft(state, item, "lexvox")));
  }

  async function beliefsOf(state, campaign) {
    const held = new Map((await speck.rankBeliefs(campaign.workerId)).map((entry) => [entry.id, entry]));
    return state.beliefs.filter((entry) => entry.campaignId === campaign.id).map((belief) => {
      const current = held.get(belief.hypothesisId);
      return { ...belief, confidence: current?.confidence ?? null, status: current?.data?.status ?? "unknown", history: current?.data?.revisionHistory ?? [] };
    });
  }

  // Where the campaign's own case is weak, said plainly.
  function weaknesses(state, campaign, beliefs) {
    const evidence = state.evidence.filter((entry) => entry.campaignId === campaign.id);
    return [
      ...beliefs.filter((belief) => ["weakening", "rejected"].includes(belief.status)).map((belief) => `The evidence no longer supports: "${belief.statement}"`),
      ...beliefs.filter((belief) => !belief.history.length).map((belief) => `No evidence is recorded either way for: "${belief.statement}"`),
      ...(evidence.length && !evidence.some((entry) => ["government", "legislation", "statutory", "research"].includes(entry.kind)) ? ["No primary source or research is recorded, only reporting or commentary"] : []),
      ...(evidence.length && !evidence.some((entry) => entry.relations.some((relation) => relation.direction === "contradicts")) ? ["No counter-evidence is recorded. Look for the strongest argument against this position."] : [])
    ];
  }

  function results(state) {
    const count = (list, test) => list.filter(test).length;
    return {
      substantiveResponses: count(state.responses, (entry) => entry.class === "substantive"),
      questionsAnswered: count(state.questions, (entry) => entry.status === "answered"),
      questionsOpen: count(state.questions, (entry) => ["open", "partial"].includes(entry.status)),
      commitmentsMade: state.commitments.length,
      commitmentsFulfilled: count(state.commitments, (entry) => entry.status === "fulfilled"),
      commitmentsNotFulfilled: count(state.commitments, (entry) => entry.status === "not-fulfilled"),
      campaignsResolved: count(state.campaigns, (entry) => entry.status === "resolved"),
      campaignsClosedWithoutResolution: count(state.campaigns, (entry) => entry.status === "closed")
    };
  }

  async function overview() {
    const state = await read();
    const campaigns = [];
    for (const campaign of state.campaigns) {
      const beliefs = await beliefsOf(state, campaign);
      campaigns.push({ ...campaign, beliefs, threads: campaignThreads(state, campaign), weaknesses: weaknesses(state, campaign, beliefs), studying: studying?.campaignId === campaign.id ? { step: studying.step, failed: studying.failed } : null });
    }
    return { ...state, seenMail: undefined, pages: state.pages.map(({ lines, ...page }) => page), campaigns, agenda: agenda(state), results: results(state), today: today(), options: { responseClasses: RESPONSE_CLASSES, evidenceKinds: Object.keys(EVIDENCE_KINDS), standings: STANDINGS, sources: Object.entries(SOURCES).map(([id, { label }]) => [id, label]) } };
  }

  async function exportRecord(args) {
    const view = await overview();
    const campaign = find(view.campaigns, args.id, "Campaign");
    return { name: `${campaign.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "campaign"}-${view.today}.md`, text: campaignRecord(view, campaign) };
  }

  return {
    research, startStudy, studyFinished, settleFinding, beginSend, finishSend, notSent, recoverSends, knownCorrespondence, receive, dismissMail,
    propose, acceptProposal, dismissProposal, exportRecord,
    savePrincipal, saveCampaign, setCampaignStatus, saveOffice, ceaseContact, addQuestion, withdrawQuestion,
    addBelief, addEvidence, draftLetter, editLetter, approveLetter, markSent, cancelLetter,
    readReply, suggestQuestions, watchPage, unwatchPage, pageSeen, checkPages,
    recordResponse, settleCommitment, reflect, overview
  };
}
