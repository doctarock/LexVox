// One campaign's record as a document, for an MP, committee, ombudsman or the
// principal's own files. It is the ledger set out in order, not an argument.

const line = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const quote = (text) => text.split("\n").map((row) => `> ${row}`).join("\n");

export function campaignRecord(view, campaign) {
  const own = (kind) => view[kind].filter((entry) => entry.campaignId === campaign.id);
  const office = (id) => view.offices.find((entry) => entry.id === id)?.name ?? "Unknown office";
  const section = (title, rows, none) => `## ${title}\n\n${rows.length ? rows.join("\n") : none}`;
  const sent = own("letters").filter((letter) => letter.status === "sent"), replies = own("responses");
  const items = [...sent.map((letter) => ({ at: letter.at, letter })), ...replies.map((reply) => ({ at: reply.at, reply }))].sort((a, b) => a.at.localeCompare(b.at));
  const result = { answered: "Answered", partial: "Partly answered", open: "Not answered", withdrawn: "Withdrawn" };
  return `${[
    `# ${line(campaign.title)}`,
    `Record prepared ${view.today}${view.principal ? ` for ${view.principal.name}` : ""}. Status: ${campaign.status}.${campaign.outcome ? ` Outcome: ${line(campaign.outcome)}` : ""}`,
    `**Concern:** ${line(campaign.concern)}`,
    `**Position:** ${line(campaign.position)}`,
    ...(campaign.requestedOutcome ? [`**Requested outcome:** ${line(campaign.requestedOutcome)}`] : []),
    section("Chronology", items.map(({ letter, reply }, index) => letter
      ? `${index + 1}. ${letter.sentOn}: letter to ${office(letter.officeId)}, "${line(letter.subject)}"`
      : `${index + 1}. ${reply.receivedOn}: reply from ${office(reply.officeId)} (${reply.class})`), "No correspondence yet."),
    section("Questions", own("questions").map((question) => {
      const answer = question.findings.filter((finding) => finding.quote).at(-1);
      return `- **${result[question.status]}:** ${line(question.text)}${answer ? `\n  Reply: "${line(answer.quote)}"` : ""}`;
    }), "None recorded."),
    section("Commitments", own("commitments").map((entry) => `- **${entry.status.replaceAll("-", " ")}:** ${line(entry.text)} (${line(entry.responsible)}${entry.dueOn ? `, due ${entry.dueOn}` : ", no date given"})${entry.proof ? `. ${line(entry.proof)}` : ""}`), "None recorded."),
    section("Evidence", own("evidence").map((entry) => `- [${entry.standing}] ${line(entry.statement)} (${line(entry.source)}${entry.date ? `, ${entry.date}` : ""}${entry.url ? `, <${entry.url}>` : ""})${entry.relations.some((relation) => relation.direction === "contradicts") ? " Counts against a stated belief." : ""}${entry.uncertainty ? ` Uncertain: ${line(entry.uncertainty)}` : ""}`), "None recorded."),
    section("Correspondence in full", items.map(({ letter, reply }) => letter
      ? `### ${letter.sentOn}: to ${office(letter.officeId)}\n\n**${line(letter.subject)}**\n\n${quote(letter.body)}\n`
      : `### ${reply.receivedOn}: from ${office(reply.officeId)}\n\n${quote(reply.text)}\n`), "None yet.")
  ].join("\n\n")}\n`;
}
