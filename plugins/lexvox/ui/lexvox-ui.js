// The Campaigns tab: the principal's side of the ledger. Approving a letter
// and sending a letter happen only here.

const API = "/api/plugins/lexvox";
const SECTIONS = [["brief", "Brief"], ["research", "Research"], ["evidence", "Evidence & beliefs"], ["letters", "Letters"], ["replies", "Replies & commitments"], ["pages", "Watched pages"], ["history", "History"]];
const escapeHtml = (value = "") => String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);
const readable = (value = "") => escapeHtml(String(value).replaceAll("-", " "));

const input = (name, label, value = "", extra = "") => `<label>${label}<input name="${name}" value="${escapeHtml(value)}" ${extra}></label>`;
const area = (name, label, value = "", extra = "") => `<label>${label}<textarea name="${name}" rows="3" ${extra}>${escapeHtml(value)}</textarea></label>`;
const select = (name, label, options, value = "") => `<label>${label}<select name="${name}">${options.map(([id, text]) => `<option value="${escapeHtml(id)}" ${id === value ? "selected" : ""}>${escapeHtml(text)}</option>`).join("")}</select></label>`;
const form = (action, body, submit, hidden = {}) => `<form data-form="${action}">${Object.entries(hidden).map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join("")}${body}<div class="lv-row"><button class="lv-button lv-main-button">${submit}</button></div></form>`;
const more = (title, body, open = false) => `<details class="lv-card" ${open ? "open" : ""}><summary>${title}</summary>${body}</details>`;
const button = (action, id, text, main = false) => `<button type="button" class="lv-button ${main ? "lv-main-button" : ""}" data-action="${action}" data-id="${escapeHtml(id)}">${text}</button>`;

export async function mountPluginTab({ root, pluginAdminFetch, observerApp }) {
  const fetcher = pluginAdminFetch || observerApp?.adminFetch || fetch;
  const view = { state: null, search: null, evidence: null, reply: null, ideas: null, page: "agenda", section: "brief", error: "", busy: false };
  injectStyles();
  root.classList.add("lv");

  async function request(path, body) {
    const response = await fetcher(`${API}/${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok === false) throw new Error(payload.error || `The request failed (${response.status})`);
    return payload;
  }
  async function load() {
    try { view.state = (await request("state")).state; view.error = ""; } catch (error) { view.error = error.message; }
    render();
  }
  // On failure nothing is redrawn, so what was typed is kept.
  async function act(action, body, done) {
    if (view.busy) return null;
    view.busy = true;
    try {
      const { result } = await request(action, body);
      await load();
      notice(done || "Saved");
      return result;
    } catch (error) { notice(error.message, true); return null; } finally { view.busy = false; }
  }
  function notice(message, isError = false) {
    const toast = document.querySelector("#toast");
    if (!toast) { if (isError) alert(message); return; }
    toast.textContent = message;
    toast.classList.toggle("error", isError);
    toast.classList.add("show");
    clearTimeout(notice.timer);
    notice.timer = setTimeout(() => toast.classList.remove("show"), isError ? 7000 : 3000);
  }

  const officeOf = (id) => view.state.offices.find((office) => office.id === id);
  const officeOptions = () => view.state.offices.filter((office) => !office.ceased).map((office) => [office.id, office.name]);

  function render() {
    if (!view.state) { root.innerHTML = `<p class="lv-muted">${view.error ? `The campaigns could not load. ${escapeHtml(view.error)}` : "Loading campaigns…"}</p>${view.error ? button("reload", "", "Try again") : ""}`; return; }
    const campaign = view.state.campaigns.find((entry) => entry.id === view.page);
    if (!campaign && !["agenda", "offices", "new", "me"].includes(view.page)) view.page = "agenda";
    const nav = (id, text, small = "") => `<button type="button" class="lv-nav ${view.page === id ? "active" : ""}" data-page="${id}">${escapeHtml(text)}${small ? `<small>${escapeHtml(small)}</small>` : ""}</button>`;
    root.innerHTML = `<div class="lv-layout"><nav aria-label="Campaigns">
      ${nav("agenda", "What's due", `${view.state.agenda.length} item${view.state.agenda.length === 1 ? "" : "s"}`)}
      ${view.state.campaigns.map((entry) => nav(entry.id, entry.title, entry.status)).join("")}
      ${nav("new", "+ New campaign")}${nav("offices", "Offices")}${nav("me", "Your details")}</nav>
      <main>${campaign ? campaignPage(campaign) : { agenda: agendaPage, offices: officesPage, new: newPage, me: mePage }[view.page]()}</main></div>`;
    void follow();
  }

  function agendaPage() {
    const { agenda: all, results, proposals } = view.state;
    const agenda = all.filter((item) => item.kind !== "proposals");
    const labels = { substantiveResponses: "Substantive replies", questionsAnswered: "Questions answered", questionsOpen: "Questions still open", commitmentsMade: "Commitments made", commitmentsFulfilled: "Commitments kept", commitmentsNotFulfilled: "Commitments not kept", campaignsResolved: "Campaigns resolved", campaignsClosedWithoutResolution: "Closed without resolution" };
    return `${proposals.length ? `<h3>From chat, for you to accept</h3>${proposals.map(proposalCard).join("")}` : ""}<h3>What's due</h3>${agenda.length ? agenda.map((item) => `<article class="lv-card"><div class="lv-head"><strong>${escapeHtml(item.text)}</strong><span class="lv-muted">${escapeHtml(item.dueOn)}</span></div>
      <div class="lv-row">${item.campaign ? `<span class="lv-muted">${escapeHtml(item.campaign)}</span><button type="button" class="lv-button" data-page="${item.campaignId}" data-section="${{ approve: "letters", send: "letters", "follow-up": "letters", clarify: "letters", escalate: "letters", "ask-timeframe": "letters", "commitment-overdue": "replies", "verify-response": "replies", research: "evidence", "page-changed": "pages", "page-unreadable": "pages", mail: "replies" }[item.kind] || "brief"}">Open</button>` : `<button type="button" class="lv-button" data-page="me">Open</button>`}</div></article>`).join("") : `<p class="lv-muted">Nothing is due.</p>`}
      <h3>Results so far</h3><dl class="lv-results">${Object.entries(labels).map(([key, label]) => `<div><dt>${label}</dt><dd>${results[key]}</dd></div>`).join("")}</dl>`;
  }

  const proposalCard = (item) => {
    const where = view.state.campaigns.find((entry) => entry.id === item.campaignId)?.title;
    const fields = {
      campaign: () => input("title", "Title", item.title, "required") + area("concern", "The concern", item.concern, "required") + area("position", "Your position (letters state this as yours)", item.position, "required") + area("questions", "Questions, one per line", item.questions?.join("\n")) + area("beliefs", "Beliefs to test, one per line", item.beliefs?.join("\n")),
      question: () => area("text", "Question", item.text, "required"),
      belief: () => area("statement", "Belief to test", item.statement, "required"),
      evidence: () => area("statement", "What does the source say?", item.statement, "required") + input("source", "Source", item.source, "required") + input("url", "Link", item.url, 'type="url"') + input("date", "Date of the source", "", 'type="date"') + select("kind", "Kind of source", view.state.options.evidenceKinds.map((kind) => [kind, kind]), "commentary") + select("standing", "This is a", view.state.options.standings.map((standing) => [standing, standing]), "inference")
    }[item.kind]();
    return `<article class="lv-card"><strong>New ${escapeHtml(item.kind)}${where ? ` for ${escapeHtml(where)}` : ""}</strong>${form("proposal-accept", fields, "Accept", { id: item.id })}${button("proposal-dismiss", item.id, "Dismiss")}</article>`;
  };
  const campaignFields = (campaign = {}) => [
    input("title", "Title", campaign.title, "required"), area("concern", "What is the concern?", campaign.concern, "required"),
    area("position", "Your position (letters state this as yours)", campaign.position, "required"),
    area("requestedOutcome", "What do you want done?", campaign.requestedOutcome), area("successMeasure", "How will you know it worked?", campaign.successMeasure),
    input("jurisdiction", "Who has jurisdiction, and on what basis?", campaign.jurisdiction)].join("");
  const newPage = () => `<h3>New campaign</h3>${form("campaign", campaignFields(), "Create campaign")}`;
  function mePage() {
    const me = view.state.principal ?? {};
    return `<h3>Your details</h3><p class="lv-muted">Used to sign letters. Give an electorate only if you live in it: letters will call you a constituent.</p>${form("principal", `${input("name", "Name", me.name, "required")}${input("electorate", "Electorate", me.electorate)}${input("replyTo", "Reply address", me.replyTo)}
      <label class="lv-check"><input type="checkbox" name="discloseAi" ${me.discloseAi === false ? "" : "checked"}> Say that AI helped prepare the letter</label>`, "Save")}${mailSettings()}`;
  }
  function mailSettings() {
    const mail = view.state.mail;
    return `<h3>Email account</h3><p class="lv-muted">Lets you send approved letters from here, and picks out replies from offices you have written to. The inbox is opened read-only; other mail is not kept. The password is stored encrypted on this computer. For Gmail, leave the servers blank and use an app password.</p>
      ${mail.configured ? `<article class="lv-card"><p>Connected as <strong>${escapeHtml(mail.email)}</strong>${mail.checkedAt ? `<br><span class="lv-muted">Last checked ${escapeHtml(new Date(mail.checkedAt).toLocaleString())}</span>` : ""}</p>${mail.error ? `<p class="lv-warn">${escapeHtml(mail.error)}</p>` : ""}<div class="lv-row">${button("mail-check", "", "Check mail now", true)}${button("mail-remove", "", "Disconnect")}</div></article>` : ""}
      ${more(mail.configured ? "Change the account" : "Connect an account", form("mail-account", [input("email", "Email address", mail.email, 'type="email" required'), input("password", mail.configured ? "Password (leave blank to keep it)" : "Password or app password", "", `type="password" autocomplete="off" ${mail.configured ? "" : "required"}`),
        input("user", "Username, if different", mail.user === mail.email ? "" : mail.user), input("imapHost", "Incoming server (IMAP)", mail.imapHost), select("imapPort", "Incoming port", [["993", "993"], ["143", "143 with STARTTLS"]], String(mail.imapPort ?? 993)), input("smtpHost", "Outgoing server (SMTP)", mail.smtpHost), select("smtpPort", "Outgoing port", [["465", "465"], ["587", "587 with STARTTLS"]], String(mail.smtpPort ?? 465))].join(""), "Test and save"), !mail.configured)}`;
  }
  const officeFields = (office = {}) => [
    input("name", "Office or office-holder", office.name, "required"), input("role", "Role or portfolio", office.role),
    select("level", "Level", [["federal", "Federal"], ["state", "State or territory"], ["local", "Local"], ["independent", "Independent body"]], office.level),
    input("salutation", "Dear…", office.salutation), area("authority", "What is it responsible for here?", office.authority),
    input("channel", "Official contact (email, form or postal address)", office.channel), input("channelSource", "Official page where you confirmed it", office.channelSource, 'type="url"'),
    input("responseDays", "Published response standard, in business days (0 if none)", office.responseDays ?? 0, 'type="number" min="0" max="120"')].join("");
  const officesPage = () => `<h3>Offices</h3>${view.state.offices.map((office) => more(`${escapeHtml(office.name)} <span class="lv-muted">${office.ceased ? "asked for no more letters" : office.channel ? escapeHtml(office.channel) : "no confirmed contact"}</span>`,
    office.ceased ? `<p>${escapeHtml(office.ceased.on)}: ${escapeHtml(office.ceased.reason)}</p>` : `${form("office", officeFields(office), "Save", { id: office.id })}${form("office-cease", area("reason", "If this office asked you to stop writing, record what it said", "", "required"), "Stop writing to this office", { id: office.id })}`)).join("")}${more("Add an office", form("office", officeFields(), "Add office"), !view.state.offices.length)}`;

  function campaignPage(campaign) {
    const own = (kind) => view.state[kind].filter((entry) => entry.campaignId === campaign.id);
    const page = { brief: briefSection, research: researchSection, evidence: evidenceSection, letters: lettersSection, replies: repliesSection, pages: pagesSection, history: historySection }[view.section];
    return `<div class="lv-head"><h3>${escapeHtml(campaign.title)}</h3><span class="lv-tag">${escapeHtml(campaign.status)}</span></div>
      <div class="lv-tabs">${SECTIONS.map(([id, text]) => `<button type="button" class="lv-button ${view.section === id ? "active" : ""}" data-section="${id}">${text}</button>`).join("")}</div>${page(campaign, own)}`;
  }

  // Suggestions live only on this screen until one is added.
  function ideasPart(campaign, recorded) {
    if (!recorded) return `<p class="lv-muted">Once you have recorded evidence, LexVox can suggest questions from it.</p>`;
    const found = view.ideas?.campaignId === campaign.id ? view.ideas : null;
    return `<div class="lv-row">${button("question-ideas", campaign.id, found ? "Suggest again" : "Suggest questions from my evidence")}</div>
      ${found ? `${found.ideas.length ? `<p class="lv-muted">Written by the local model from ${found.read < found.recorded ? `your ${found.read} most recent pieces of evidence` : "your evidence"}. Check each one before adding it.</p>` : found.dropped ? `<p>No suggestion passed the checks. More specific evidence may help.</p>` : `<p>You have been through every suggestion.</p>`}
      ${found.ideas.map((idea, index) => `<article class="lv-card">${form("question", area("text", "Suggested question", idea.text, "required"), "Add question", { campaignId: campaign.id, idea: index })}<p class="lv-muted">From ${/^https?:/.test(idea.url) ? `<a href="${escapeHtml(idea.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(idea.source)}</a>` : escapeHtml(idea.source)}: “${escapeHtml(idea.statement)}”</p>${button("idea-dismiss", index, "Dismiss")}</article>`).join("")}
      ${found.dropped ? `<p class="lv-muted">${found.dropped} left out: off the topic, already asked, too vague, or using a figure or name your evidence does not have.</p>` : ""}` : ""}`;
  }

  const briefSection = (campaign, own) => `
    ${campaign.weaknesses.length ? `<article class="lv-card lv-warn"><strong>Weak points in the case</strong><ul>${campaign.weaknesses.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}</ul></article>` : ""}
    <article class="lv-card"><p><strong>Concern</strong><br>${escapeHtml(campaign.concern)}</p><p><strong>Your position</strong><br>${escapeHtml(campaign.position)}</p>${campaign.requestedOutcome ? `<p><strong>Requested outcome</strong><br>${escapeHtml(campaign.requestedOutcome)}</p>` : ""}${campaign.outcome ? `<p><strong>What happened</strong><br>${escapeHtml(campaign.outcome)}</p>` : ""}</article>
    <h4>Questions to be answered</h4>${own("questions").map((question) => `<article class="lv-card"><div class="lv-head"><span>${escapeHtml(question.text)}</span><span class="lv-tag">${escapeHtml(question.status)}</span></div>${question.findings.filter((finding) => finding.quote).map((finding) => `<blockquote>${escapeHtml(finding.quote)}</blockquote>`).join("")}${["open", "partial"].includes(question.status) ? button("question-withdraw", question.id, "Withdraw") : ""}</article>`).join("") || `<p class="lv-muted">None yet.</p>`}
    ${form("question", area("text", "Add a specific question", "", "required"), "Add question", { campaignId: campaign.id })}
    ${ideasPart(campaign, own("evidence").length)}
    ${more("Edit campaign", form("campaign", campaignFields(campaign), "Save changes", { id: campaign.id }))}
    ${more("Change status", form("campaign-status", select("status", "Status", [["active", "Active"], ["paused", "Paused"], ["resolved", "Resolved"], ["closed", "Closed without resolution"]], campaign.status) + area("outcome", "What actually happened (needed to resolve or close)", campaign.outcome), "Update status", { id: campaign.id }))}`;

  const BEARINGS = [["against", "Against your position"], ["supports", "For your position"], ["background", "Background"]];
  function studyPart(campaign) {
    const study = view.state.studies.find((entry) => entry.campaignId === campaign.id), job = campaign.studying;
    const link = (url, title) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(title)}</a>`;
    const waiting = study?.findings.filter((finding) => !finding.settled) ?? [];
    return `<h4>Research this topic</h4><p class="lv-muted">Searches several official sites using keywords from this campaign's brief, and looks for the case against your position too. Takes a few minutes. Nothing is recorded until you choose it.</p>
      ${job && !job.failed ? `<p data-studying role="status">${escapeHtml(job.step)}…</p>` : `${job?.failed ? `<p class="lv-warn">The research stopped: ${escapeHtml(job.failed)}</p>` : ""}${form("topic-research", input("phrases", "Also search for (optional, up to 3 short phrases separated by commas)"), study ? "Research again" : "Research this topic", { id: campaign.id })}`}
      ${study ? `${waiting.length ? `<p class="lv-muted">Researched ${escapeHtml(study.on)}. These are the sources' exact words. The grouping is LexVox's opinion, so read the page before relying on it.</p>` : `<p>${study.findings.length ? "You have been through every passage." : "No useful passages were found. More detail in the brief may help."}</p>`}
      ${BEARINGS.map(([bearing, label]) => { const group = waiting.filter((finding) => finding.bearing === bearing); return group.length ? `<h4>${label}</h4>${group.map((finding) => `<article class="lv-card"><blockquote>${escapeHtml(finding.quote)}</blockquote><p class="lv-muted">${link(finding.url, finding.title)} · ${finding.dated ? `page dated ${escapeHtml(finding.dated)}` : "no date found"}</p><div class="lv-row">${button("finding-use", finding.id, "Use as evidence")}${button("finding-settle", finding.id, "Dismiss")}</div></article>`).join("")}` : ""; }).join("")}
      ${study.findings.some((finding) => finding.bearing === "against") ? "" : `<p class="lv-warn">Nothing against your position was found. That does not mean there is no case against it: work out what an opponent would say before you write.</p>`}
      ${more("What was searched and read", `<ul>${study.searches.map((search) => `<li>“${escapeHtml(search.query)}”, ${escapeHtml(search.label)}${search.purpose === "against" ? " (looking for the other side)" : ""}: ${search.error ? escapeHtml(search.error) : `${search.found} found`}</li>`).join("")}</ul><ul>${study.pages.map((page) => `<li>${link(page.url, page.title)}${page.error ? `: ${escapeHtml(page.error)}` : page.partial ? " (long; only the first part was read)" : ""}</li>`).join("")}</ul>${study.dropped ? `<p class="lv-muted">${study.dropped} passage${study.dropped === 1 ? " was" : "s were"} left out: not the page's exact words, off the topic, or of little use.</p>` : ""}`)}` : ""}`;
  }
  // Watches a study until it ends; redraws only this section while it is open.
  async function follow() {
    clearTimeout(follow.timer);
    if (!root.isConnected || !root.querySelector("[data-studying]")) return;
    follow.timer = setTimeout(async () => {
      try { view.state = (await request("state")).state; } catch { return follow(); }
      const line = root.querySelector("[data-studying]"), job = view.state.campaigns.find((entry) => entry.id === view.page)?.studying;
      if (!line) return;
      if (job && !job.failed) { line.textContent = `${job.step}…`; follow(); } else render();
    }, 2500);
  }

  const researchSection = (campaign) => {
    const search = view.search?.campaignId === campaign.id ? view.search : null;
    return `${studyPart(campaign)}<h4>Search one site</h4><p class="lv-muted">Searches go to the site you choose. Results are leads, not evidence, until you have read the page.</p>
    <form data-search>${input("query", "Search for", search?.query, "required")}${select("source", "Where", view.state.options.sources, search?.source)}<input type="hidden" name="campaignId" value="${campaign.id}"><div class="lv-row"><button class="lv-button lv-main-button">Search</button></div></form>
    ${search ? `${search.results.length ? "" : `<p>Nothing relevant was found. Try fewer or plainer words, or another place.</p>`}${search.hidden ? `<p class="lv-muted">${search.hidden} unrelated result${search.hidden === 1 ? " was" : "s were"} hidden.</p>` : ""}
      ${search.results.map((result, index) => `<article class="lv-card"><p><a href="${escapeHtml(result.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(result.title)}</a><br><span class="lv-muted">${escapeHtml(result.url)}</span></p>${result.snippet ? `<p>${escapeHtml(result.snippet)}</p>` : ""}${result.text ? `<pre class="lv-page">${escapeHtml(result.text)}</pre>` : ""}<div class="lv-row">${result.text ? "" : button("result-read", index, "Read here")}${button("result-evidence", index, "Use as evidence")}${button("result-watch", index, "Watch this page")}</div></article>`).join("")}` : ""}`;
  };
  const beliefPicks = (campaign) => campaign.beliefs.map((belief) => select(`belief:${belief.id}`, `Bearing on “${escapeHtml(belief.statement)}”`, [["", "None"], ["supports", "Supports it"], ["contradicts", "Counts against it"]])).join("");
  const evidenceSection = (campaign, own) => `<h4>Beliefs</h4>${campaign.beliefs.map((belief) => `<article class="lv-card"><div class="lv-head"><span>${escapeHtml(belief.statement)}</span><span class="lv-tag">${escapeHtml(belief.status)}${belief.confidence === null ? "" : ` · ${Math.round(belief.confidence * 100)}%`}</span></div>
      ${belief.history.length ? `<ul class="lv-muted">${belief.history.map((entry) => `<li>${escapeHtml(entry.at.slice(0, 10))}: ${Math.round(entry.previousConfidence * 100)}% to ${Math.round(entry.newConfidence * 100)}%, ${escapeHtml(entry.source)} ${entry.direction === "supports" ? "supports" : "counts against"} it</li>`).join("")}</ul>` : ""}</article>`).join("") || `<p class="lv-muted">State what you believe to be true, then record evidence for and against it.</p>`}
    ${form("belief", input("statement", "Add a belief to test", "", "required"), "Add belief", { campaignId: campaign.id })}
    <h4>Evidence</h4>${own("evidence").map((entry) => `<article class="lv-card"><p>${escapeHtml(entry.statement)}</p><p class="lv-muted">${escapeHtml(entry.standing)} · ${escapeHtml(entry.kind)} · ${/^https?:/.test(entry.url) ? `<a href="${escapeHtml(entry.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(entry.source)}</a>` : escapeHtml(entry.source)}${entry.date ? ` · ${escapeHtml(entry.date)}` : ""}${entry.uncertainty ? `<br>Uncertain: ${escapeHtml(entry.uncertainty)}` : ""}</p></article>`).join("") || `<p class="lv-muted">None yet.</p>`}
    ${more("Record evidence", form("evidence", [area("statement", "What does the source say?", view.evidence?.quote, "required"), input("source", "Source", view.evidence?.title, "required"), input("url", "Link", view.evidence?.url, 'type="url"'), input("date", "Date of the source", "", 'type="date"'),
      select("kind", "Kind of source", view.state.options.evidenceKinds.map((kind) => [kind, kind]), view.evidence?.kind), select("standing", "This is a", view.state.options.standings.map((standing) => [standing, standing])), input("uncertainty", "What is uncertain about it?"), beliefPicks(campaign)].join(""), "Record evidence", { campaignId: campaign.id }), Boolean(view.evidence))}`;

  const lettersSection = (campaign, own) => `${campaign.threads.map((thread) => `<article class="lv-card"><div class="lv-head"><strong>${escapeHtml(officeOf(thread.officeId)?.name)}</strong><span class="lv-tag">${readable(thread.state)}</span></div><p class="lv-muted">${thread.lettersSent} sent, ${thread.responses} received${thread.nextOn ? ` · next step ${escapeHtml(thread.nextOn)}` : ""}</p>${thread.action ? `<p>${escapeHtml(thread.action.text)}</p>` : ""}</article>`).join("")}
    ${officeOptions().length ? more("Draft a letter", form("letter-draft", select("officeId", "To", officeOptions()) + select("escalatedFrom", "Escalating from (if another office did not answer)", [["", "Not an escalation"], ...campaign.threads.map((thread) => [thread.officeId, officeOf(thread.officeId)?.name])]), "Draft letter", { campaignId: campaign.id }), !own("letters").length) : `<p>Add an office first. ${`<button type="button" class="lv-button" data-page="offices">Offices</button>`}</p>`}
    ${own("letters").slice().reverse().map((letter) => {
      const head = `${escapeHtml(letter.subject)} <span class="lv-muted">${escapeHtml(officeOf(letter.officeId)?.name)} · ${readable(letter.kind)} · ${escapeHtml(letter.status)}${letter.sentOn ? ` ${escapeHtml(letter.sentOn)}` : ""}${letter.preparedBy === "lexvox" ? " · prepared by LexVox" : ""}</span>`;
      const leftOut = letter.leftOut?.length && !letter.sentOn ? `<div class="lv-warn"><strong>Recorded but left out of this letter</strong><ul>${letter.leftOut.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}</ul></div>` : "";
      if (letter.status === "draft") return more(head, `${leftOut}${form("letter-edit", input("subject", "Subject", letter.subject, "required") + `<label>Letter<textarea name="body" rows="22" required>${escapeHtml(letter.body)}</textarea></label>`, "Save changes", { id: letter.id })}<div class="lv-row">${button("letter-approve", letter.id, "Approve this text", true)}${button("letter-cancel", letter.id, "Cancel letter")}</div>`, true);
      if (letter.status === "sending") return more(head, `<p>Being sent now.</p><pre>${escapeHtml(letter.body)}</pre>`);
      if (letter.status === "unconfirmed") return more(head, `<p class="lv-warn">The connection was lost while this was being sent. Look in your Sent folder.</p>${form("letter-sent", input("sentOn", "Date sent", view.state.today, 'type="date" required'), "It was sent", { id: letter.id })}${button("letter-not-sent", letter.id, "It was not sent")}`, true);
      if (letter.status === "approved" && letter.approval.to && view.state.mail.configured) return more(head, `<p>Approved. It will go from <strong>${escapeHtml(view.state.mail.email)}</strong> to <strong>${escapeHtml(letter.approval.to)}</strong>.</p><pre>${escapeHtml(letter.body)}</pre><div class="lv-row">${button("letter-send", letter.id, "Send now", true)}${button("copy", letter.id, "Copy letter")}${button("letter-cancel", letter.id, "Cancel letter")}</div>${more("Sent it another way?", form("letter-sent", input("sentOn", "Date sent", view.state.today, 'type="date" required'), "Record as sent", { id: letter.id }))}`, true);
      if (letter.status === "approved") return more(head, `<p>Approved. Send it yourself to <strong>${escapeHtml(officeOf(letter.officeId)?.channel)}</strong>, then record the date.</p><pre>${escapeHtml(letter.body)}</pre>${button("copy", letter.id, "Copy letter")} ${officeOf(letter.officeId)?.channel.includes("@") ? button("mail", letter.id, "Open in email app") : ""}${form("letter-sent", input("sentOn", "Date sent", view.state.today, 'type="date" required'), "Record as sent", { id: letter.id })}${button("letter-cancel", letter.id, "Cancel letter")}`, true);
      return more(head, `<pre>${escapeHtml(letter.body)}</pre>`);
    }).join("")}`;

  function repliesSection(campaign, own) {
    const questions = own("questions").filter((question) => ["open", "partial"].includes(question.status));
    const mails = view.state.inbox.filter((mail) => !mail.campaignId || mail.campaignId === campaign.id);
    const reply = mails.find((mail) => mail.id === view.reply);
    return `${mails.length ? `<h4>From your mailbox</h4>${mails.map((mail) => `<article class="lv-card"><div class="lv-head"><strong>${escapeHtml(mail.subject)}</strong><span class="lv-muted">${escapeHtml(mail.receivedOn)}</span></div><p class="lv-muted">${escapeHtml(mail.from)} · matched by ${escapeHtml(mail.matchedBy)}${mail.attachments.length ? ` · attachments to read in your mail app: ${escapeHtml(mail.attachments.join(", "))}` : ""}</p><pre>${escapeHtml(mail.text)}</pre><div class="lv-row">${button("mail-assess", mail.id, "Assess this reply", true)}${button("mail-dismiss", mail.id, "Not a reply")}</div></article>`).join("")}` : ""}<h4>Commitments</h4>${own("commitments").map((entry) => `<article class="lv-card"><div class="lv-head"><span>${escapeHtml(entry.text)}</span><span class="lv-tag">${readable(entry.status)}</span></div><p class="lv-muted">${escapeHtml(entry.responsible)} · ${entry.dueOn ? `due ${escapeHtml(entry.dueOn)}` : "no date given"}${entry.proof ? `<br>${escapeHtml(entry.proof)}` : ""}</p>${entry.status === "outstanding" ? form("commitment-settle", select("status", "Outcome", [["fulfilled", "Kept"], ["not-fulfilled", "Not kept"], ["withdrawn", "Withdrawn by the office"]]) + input("proof", "What shows this?", "", "required"), "Record outcome", { id: entry.id }) : ""}</article>`).join("") || `<p class="lv-muted">None yet.</p>`}
    <h4>Replies</h4>${own("responses").slice().reverse().map((entry) => more(`${escapeHtml(officeOf(entry.officeId)?.name)} <span class="lv-muted">${escapeHtml(entry.receivedOn)} · ${escapeHtml(entry.class)}</span>`, `<pre>${escapeHtml(entry.text)}</pre>`)).join("") || `<p class="lv-muted">None yet.</p>`}
    ${view.state.offices.length ? more("Record a reply", form("response", [select("officeId", "From", view.state.offices.map((office) => [office.id, office.name]), reply?.officeId), input("receivedOn", "Date received", reply?.receivedOn ?? view.state.today, 'type="date" required'), `<label>Paste the reply<textarea name="text" rows="10" required>${escapeHtml(reply?.text ?? "")}</textarea></label>${questions.length ? `<div class="lv-row"><button type="button" class="lv-button" data-action="read-reply">Suggest an assessment</button><span class="lv-muted" data-reading>A local model reads the reply. Check its suggestions before recording.</span></div>` : ""}`,
      select("class", "What kind of reply is it?", [["acknowledgement", "Acknowledgement only"], ["substantive", "Substantive"], ["partial", "Partial"], ["generic", "Generic political statement"], ["referral", "Referral elsewhere"], ["commitment", "Commitment"], ["refusal", "Refusal"], ["contradictory", "Contradicts earlier information"]]),
      ...questions.map((question) => `<fieldset><legend>${escapeHtml(question.text)}</legend>${select(`result:${question.id}`, "Did it answer this?", [["unanswered", "Not answered"], ["partial", "Partly"], ["answered", "Answered"]])}${input(`quote:${question.id}`, "The words that answer it, copied exactly")}</fieldset>`),
      area("commitment", "Anything the office committed to"), input("responsible", "Who is responsible for it"), input("dueOn", "By when", "", 'type="date"'), beliefPicks(campaign)].join(""), "Record reply", { campaignId: campaign.id, ...(reply ? { mailId: reply.id } : {}) }), Boolean(reply)) : ""}`;
  }
  const pagesSection = (campaign, own) => `<p class="lv-muted">Each page is read once a day while LexVox is running. Useful for consultations, media releases and committee pages.</p>
    ${own("pages").map((page) => `<article class="lv-card"><div class="lv-head"><a href="${escapeHtml(page.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(page.label)}</a><span class="lv-muted">${page.checkedOn ? `read ${escapeHtml(page.checkedOn)}` : "not read yet"}</span></div>
      ${page.error ? `<p class="lv-warn">Could not be read: ${escapeHtml(page.error)}</p>` : ""}
      ${page.change ? `${[["Added", page.change.added], ["Removed", page.change.removed]].filter(([, lines]) => lines.length).map(([title, lines]) => `<strong>${title}</strong><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`).join("")}` : page.checkedOn ? `<p class="lv-muted">No unread changes.</p>` : ""}
      <div class="lv-row">${page.change ? button("page-seen", page.id, "Mark as read", true) : ""}${button("page-check", page.id, "Check now")}${button("page-unwatch", page.id, "Stop watching")}</div></article>`).join("")}
    ${more("Watch a page", form("page-watch", input("label", "What is it?", "", "required") + input("url", "Address", "", 'type="url" required'), "Watch page", { campaignId: campaign.id }), !own("pages").length)}`;
  const historySection = (campaign, own) => `<div class="lv-row">${button("record-export", campaign.id, "Download the full record")}<span class="lv-muted">Letters, replies, questions, commitments and evidence in one file. It includes full letters, so check it before sharing.</span></div><ul class="lv-log">${own("log").slice().reverse().map((entry) => `<li><time>${escapeHtml(new Date(entry.at).toLocaleString())}</time> <strong>${readable(entry.event)}</strong> ${escapeHtml(entry.detail)}</li>`).join("")}</ul>`;

  function formBody(element) {
    const data = Object.fromEntries(new FormData(element));
    const body = { supports: [], contradicts: [], findings: [] };
    for (const [name, value] of Object.entries(data)) {
      const [kind, id] = name.split(":");
      if (!id) body[name] = value;
      else if (kind === "belief" && value) body[value].push(id);
      else if (kind === "result") body.findings.push({ questionId: id, result: value, quote: data[`quote:${id}`] });
    }
    if (element.dataset.form === "principal") body.discloseAi = data.discloseAi === "on";
    return body;
  }

  // Fills the form in; the principal still checks and records it.
  async function suggest(target) {
    const element = target.closest("form");
    const status = element.querySelector("[data-reading]");
    target.disabled = true;
    status.textContent = "Reading the reply…";
    try {
      const { result } = await request("reply-read", { campaignId: element.elements.campaignId.value, text: element.elements.text.value });
      element.elements.class.value = result.class;
      element.elements.commitment.value = result.commitment;
      for (const finding of result.findings) {
        element.elements[`result:${finding.questionId}`].value = finding.result;
        element.elements[`quote:${finding.questionId}`].value = finding.quote;
      }
      status.textContent = `Suggested below. Check it before recording.${result.dropped ? ` ${result.dropped} suggestion${result.dropped === 1 ? " was" : "s were"} dropped because the quoted words are not in the reply.` : ""}`;
    } catch (error) { status.textContent = error.message; } finally { target.disabled = false; }
  }

  root.addEventListener("submit", async (event) => {
    const search = event.target.closest("[data-search]");
    if (search) {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(search)), submit = search.querySelector("button");
      submit.disabled = true; submit.textContent = "Searching…";
      try { view.search = { campaignId: data.campaignId, ...(await request("web-search", data)).result }; render(); }
      catch (error) { notice(error.message, true); submit.disabled = false; submit.textContent = "Search"; }
      return;
    }
    const element = event.target.closest("[data-form]");
    if (!element) return;
    event.preventDefault();
    const action = element.dataset.form;
    if (action === "mail-account") notice("Testing the connection…");
    const body = formBody(element), idea = body.idea;
    delete body.idea;
    const result = await act(action, body, action === "topic-research" ? "Research started" : "");
    if (result && action === "evidence" && view.evidence) { const { findingId } = view.evidence; view.evidence = null; if (findingId) await act("finding-settle", { id: findingId }, "Recorded"); else render(); }
    if (result && action === "response") view.reply = null;
    if (result && action === "question" && idea !== undefined) { view.ideas.ideas.splice(Number(idea), 1); render(); }
    if (action === "campaign" && result && view.page === "new") { view.page = result.id; view.section = "brief"; render(); }
  });
  root.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-page], [data-section], [data-action]");
    if (!target) return;
    if (target.dataset.action) {
      const { action, id } = target.dataset;
      if (action === "reload") return load();
      if (action === "copy") {
        const letter = view.state.letters.find((entry) => entry.id === id);
        try { await navigator.clipboard.writeText(`${letter.subject}\n\n${letter.body}`); notice("Copied"); } catch { notice("Copying was blocked; select the text instead", true); }
        return;
      }
      if (action === "finding-use") {
        const { quote, url, title, kind } = view.state.studies.flatMap((study) => study.findings).find((entry) => entry.id === id);
        view.evidence = { quote, url, title, kind, findingId: id }; view.section = "evidence"; render();
        root.querySelector('[data-form="evidence"] textarea').focus();
        return;
      }
      if (action === "idea-dismiss") { view.ideas.ideas.splice(Number(id), 1); render(); return; }
      if (action === "question-ideas") {
        target.disabled = true; target.textContent = "Reading your evidence…";
        try { view.ideas = { campaignId: id, ...(await request(action, { id })).result }; render(); }
        catch (error) { notice(error.message, true); target.disabled = false; target.textContent = "Suggest questions from my evidence"; }
        return;
      }
      if (action.startsWith("result-")) {
        const found = view.search.results[Number(id)];
        if (action === "result-watch") return act("page-watch", { campaignId: view.search.campaignId, label: found.title, url: found.url }, "Watching this page");
        if (action === "result-evidence") { view.evidence = found; view.section = "evidence"; render(); root.querySelector('[data-form="evidence"] textarea').focus(); return; }
        target.disabled = true; target.textContent = "Reading…";
        try { found.text = (await request("web-read", { url: found.url, query: view.search.query })).result.text || "The page has no readable text."; render(); }
        catch (error) { notice(error.message, true); target.disabled = false; target.textContent = "Read here"; }
        return;
      }
      if (action === "mail-assess") { view.reply = id; render(); root.querySelector('[data-form="response"]').scrollIntoView({ block: "center" }); return; }
      if (action === "mail-check") { notice("Checking…"); const done = await act("mail-check", {}, "Checked"); if (done) notice(done.found ? `${done.found} new repl${done.found === 1 ? "y" : "ies"} found` : "No new replies"); return; }
      if (action === "letter-send") {
        const letter = view.state.letters.find((entry) => entry.id === id);
        if (!confirm(`Send this letter to ${letter.approval.to} now?`)) return;
        target.disabled = true; target.textContent = "Sending…";
        if (!await act("letter-send", { id }, "Sent")) await load();
        return;
      }
      if (action === "mail") {
        const letter = view.state.letters.find((entry) => entry.id === id);
        const to = officeOf(letter.officeId).channel.match(/[^\s<>,;]+@[^\s<>,;]+/)[0];
        const start = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(letter.subject)}`;
        const full = `${start}&body=${encodeURIComponent(letter.body.replace(/\n/g, "\r\n"))}`;
        // Windows cuts long mail links short, so a long letter is pasted instead.
        if (full.length <= 1900) { location.href = full; return; }
        try { await navigator.clipboard.writeText(letter.body); } catch { notice("Copying was blocked; use Copy letter first", true); return; }
        location.href = start;
        notice("The letter is copied. Paste it into the email.");
        return;
      }
      if (action === "record-export") {
        try {
          const { result } = await request(action, { id });
          const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob([result.text], { type: "text/markdown" })), download: result.name });
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
        } catch (error) { notice(error.message, true); }
        return;
      }
      if (action === "read-reply") return suggest(target);
      if (action === "letter-approve") {
        // Approve what is on the screen, not an older saved version.
        const body = formBody(target.closest("details").querySelector('[data-form="letter-edit"]'));
        if (!await act("letter-edit", body)) return;
        return act("letter-approve", { id }, "Approved. It is ready for you to send.");
      }
      return act(action, { id });
    }
    if (target.dataset.page) view.page = target.dataset.page;
    if (target.dataset.section) view.section = target.dataset.section;
    else if (target.dataset.page) view.section = "brief";
    if (target.classList.contains("lv-nav")) return load();
    render();
  });
  await load();
}

function injectStyles() {
  if (document.getElementById("lv-styles")) return;
  const style = document.createElement("style");
  style.id = "lv-styles";
  style.textContent = `
.lv { color: var(--ink, #f3f0ff); font-size: 14px; line-height: 1.55; }
.lv-layout { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 24px; align-items: start; }
.lv nav { display: grid; gap: 6px; }
.lv main { min-width: 0; max-width: 820px; }
.lv h3 { margin: 0 0 12px; font-size: 19px; } .lv h4 { margin: 24px 0 10px; font-size: 15px; }
.lv-nav { display: grid; padding: 10px 12px; text-align: left; border: 1px solid transparent; border-radius: 10px; background: none; cursor: pointer; }
.lv-nav small, .lv-muted { color: var(--muted, #9e9ab4); font-size: 12px; font-weight: 400; }
.lv-nav:hover { background: rgba(255,255,255,.05); } .lv-nav.active { border-color: var(--line, #444); background: rgba(255,255,255,.07); }
.lv-card { margin: 0 0 10px; padding: 14px 16px; border: 1px solid var(--line, #444); border-radius: 12px; background: rgba(255,255,255,.03); overflow-wrap: anywhere; }
.lv-card p { margin: 0 0 8px; } .lv-card p:last-child { margin: 0; } .lv-card summary { cursor: pointer; font-weight: 600; }
.lv-card[open] summary { margin-bottom: 12px; } .lv-card ul { margin: 6px 0 0; padding-left: 20px; }
.lv-warn { color: var(--gold, #f5cd78); } .lv a { color: var(--cyan, #75e6dc); }
.lv-head { display: flex; justify-content: space-between; align-items: baseline; gap: 14px; }
.lv-row, .lv-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 10px 0; }
.lv-tag { flex: none; padding: 1px 9px; border: 1px solid var(--line, #444); border-radius: 999px; font-size: 12px; }
.lv form { display: grid; gap: 12px; margin: 8px 0 14px; } .lv form .lv-row { margin: 0; }
.lv label { display: grid; gap: 5px; color: var(--muted, #9e9ab4); font-size: 12px; }
.lv .lv-check { display: flex; align-items: center; }
.lv input:not([type=checkbox]), .lv textarea, .lv select { width: 100%; padding: 9px 11px; color: var(--ink, #f3f0ff); font-size: 14px; border: 1px solid var(--line, #444); border-radius: 8px; background: #11121f; }
.lv textarea { resize: vertical; line-height: 1.5; } .lv fieldset { display: grid; gap: 10px; border: 1px solid var(--line, #444); border-radius: 8px; }
.lv-button { padding: 7px 13px; border: 1px solid var(--line, #444); border-radius: 8px; background: rgba(255,255,255,.05); cursor: pointer; font-size: 13px; }
.lv-button:hover, .lv-button.active { background: rgba(255,255,255,.12); } .lv-main-button { border-color: var(--cyan, #75e6dc); }
.lv .lv-page { max-height: 320px; overflow: auto; }
.lv pre { margin: 0 0 12px; white-space: pre-wrap; font: inherit; } .lv blockquote { margin: 8px 0; padding-left: 12px; border-left: 2px solid var(--line, #444); }
.lv-results { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; margin: 0; } .lv-results dt { color: var(--muted, #9e9ab4); font-size: 12px; } .lv-results dd { margin: 0; font-size: 20px; }
.lv-log { padding: 0; list-style: none; } .lv-log li { padding: 7px 0; border-bottom: 1px solid var(--line, #444); overflow-wrap: anywhere; } .lv-log time { color: var(--muted, #9e9ab4); font-size: 12px; }
@media (max-width: 800px) { .lv-layout { grid-template-columns: 1fr; } }`;
  document.head.append(style);
}
