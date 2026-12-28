// Letters are assembled only from the campaign's own records, so a draft
// cannot contain a statistic, quotation or commitment nobody recorded.
// The principal may edit a draft freely before approving it.

const longDate = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const sentence = (text) => /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
const numbered = (questions) => questions.map((question, index) => `${index + 1}. ${question.text}`).join("\n");
const cite = (entry) => `- ${sentence(entry.statement)} (Source: ${entry.source}${entry.date ? `, ${longDate(entry.date)}` : ""}${entry.url ? `, ${entry.url}` : ""})`;

// How a reply of each class is met before the question is put again.
const OPENINGS = {
  substantive: "Thank you for your considered response. I would be grateful for your help with the points that remain open.",
  partial: "Thank you for your response. I appreciate you taking the time to address part of this matter. However, I note that the points below remain unanswered.",
  generic: "Thank you for outlining the broader position. I am particularly interested in how that position translates into action on the specific issue raised.",
  referral: "Thank you for identifying the alternative office. Before I redirect this enquiry, could you clarify which specific authority or responsibility prevents your office from addressing the matter directly?",
  commitment: "Thank you for the commitment made in your response. Could you please provide an indicative timeframe and identify the office responsible for reporting back?",
  refusal: "Thank you for setting out your office's decision. Could you please provide the reasons for it in writing, and advise what avenue of review is available?",
  contradictory: "Thank you for your response. It appears to differ from information previously provided, and I would be grateful for your clarification of the current position.",
  acknowledgement: "Thank you for acknowledging my correspondence. I look forward to a response to the questions it raised."
};

function signOff(principal) {
  return [
    "Yours sincerely,", "",
    principal.name,
    ...(principal.electorate ? [`Constituent, ${principal.electorate}`] : []),
    ...(principal.replyTo ? [principal.replyTo] : []),
    ...(principal.discloseAi ? ["", `This letter was prepared with AI assistance and approved by ${principal.name}.`] : [])
  ].join("\n");
}

export function composeLetter({ kind, principal, campaign, office, questions, evidence, previous, response, history = [], commitments = [] }) {
  const parts = [`Dear ${office.salutation || office.name},`];
  let subject = campaign.title;
  const ask = questions.length
    ? `To make this as straightforward as possible, could you please respond to the following:\n\n${numbered(questions)}`
    : "";

  if (kind === "initial" || kind === "escalation") {
    parts.push(`I am writing about ${campaign.title}. ${sentence(campaign.concern)}`);
    if (office.authority) parts.push(`I am raising this with you because of your responsibility in this area: ${sentence(office.authority)}`);
    if (kind === "escalation" && history.length) {
      parts.push(`I have already sought an answer elsewhere:\n\n${history.map((line) => `- ${line}`).join("\n")}\n\nThe matter remains unresolved, and I would be grateful for your assistance.`);
    }
    if (evidence.length) parts.push(`The relevant facts, as I understand them, are:\n\n${evidence.map(cite).join("\n")}\n\nIf any of this is incorrect, I would welcome the correction.`);
    parts.push(`My position is this: ${sentence(campaign.position)}`);
    if (campaign.requestedOutcome) parts.push(`I respectfully ask for the following: ${sentence(campaign.requestedOutcome)}`);
    if (ask) parts.push(ask);
    parts.push("I would appreciate a written response. If another office is responsible for any part of this, please let me know which office and on what basis.");
  } else {
    subject = previous?.subject ? `Re: ${previous.subject.replace(/^(Re:\s*)+/i, "")}` : `Re: ${campaign.title}`;
    if (previous) parts.push(`I refer to my letter of ${longDate(previous.sentOn)} about ${campaign.title}${response ? `, and to your response of ${longDate(response.receivedOn)}` : ""}.`);
    parts.push(response ? OPENINGS[response.class]
      : "I have not yet received a substantive response to it. I appreciate the many demands on your office, and I would be grateful for your attention to this matter.");
    if (commitments.length) parts.push(`Your office has previously committed to the following:\n\n${commitments.map((entry) => `- ${sentence(entry.text)}${entry.dueOn ? ` (by ${longDate(entry.dueOn)})` : ""}`).join("\n")}\n\nCould you please advise the current status, the expected completion date and the officer responsible?`);
    if (ask) parts.push(ask);
    parts.push("If a full answer is not yet available, could you please let me know when I might expect one, and who is responsible for providing it?");
  }
  parts.push("Thank you for your time and consideration.", signOff(principal));
  return { subject, body: parts.join("\n\n") };
}
