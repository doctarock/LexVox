// Turns "start a campaign about…" or "save that question" in chat into
// proposals. A proposal is not a record: it waits until the principal edits
// and accepts it. What the model writes must come from the conversation.

// Asked for in so many words, so ordinary talk costs no extra model call.
const ASKED = /\b(?:add|save|record|log|start|create|begin|open|set up|note down|make)\b[^.?!\n]{0,80}\b(?:campaigns?|questions?|evidence|beliefs?|ledger|records?)\b/i;
export const asksToSave = (message) => ASKED.test(message);
const ASKED_NEW = /\b(?:start|create|begin|open|set up|make|add|new)\b[^.?!\n]{0,40}\bcampaign\b/i;
const EXISTING = /\b(?:to|in|for|under|on)\s+(?:the|that|this|my|our)\b[^.?!\n]{0,60}\bcampaign\b/i;
// "Add a question to that campaign" is not a request for a new one.
export const asksForNew = (message) => ASKED_NEW.test(message) && !EXISTING.test(message);
export const NEW = "a new campaign";

const words = (text) => String(text ?? "").toLowerCase().match(/[a-z0-9$%]{4,}/g) ?? [];
// Most of the words must have been said; small changes of wording are allowed.
export function grounded(text, conversation) {
  const said = new Set(words(conversation)), used = words(text);
  return used.length > 0 && used.filter((word) => said.has(word)).length / used.length >= 0.7;
}

export function intakeRequest(message, history, campaigns) {
  const text = { type: "string" };
  return {
    instruction: `The user of an advocacy record asked for something to be saved. Copy out only what they asked to save, in their own words. Leave out anything they did not say; use "" or [] when there is nothing.

${history ? `EARLIER IN THE CONVERSATION:\n"""\n${history}\n"""\n\n` : ""}USER'S MESSAGE:
"""
${message}
"""

campaign: the one it belongs to.
newCampaign (only for ${NEW}): title = a short plain name for the issue; concern = the problem they described; position = what they say should happen, or "" if they did not say.
questions: questions they want an office to answer. beliefs: claims they want tested against evidence. evidence: facts they report from a source; statement = the fact, source = the source they named, url = a link they gave or "".`,
    contract: {
      name: "ledger-intake",
      required: ["campaign", "newCampaign", "questions", "beliefs", "evidence"],
      properties: {
        campaign: { type: "string", enum: campaigns },
        newCampaign: { type: "object", required: ["title", "concern", "position"], properties: { title: text, concern: text, position: text } },
        questions: { type: "array", items: text },
        beliefs: { type: "array", items: text },
        evidence: { type: "array", items: { type: "object", required: ["statement", "source", "url"], properties: { statement: text, source: text, url: text } } }
      },
      additionalProperties: false
    }
  };
}

export function checkIntake(result, conversation) {
  const said = conversation.toLowerCase();
  const kept = (text) => typeof text === "string" && grounded(text, conversation) ? text.trim() : "";
  const exact = (text) => typeof text === "string" && text.trim() && said.includes(text.trim().toLowerCase()) ? text.trim() : "";
  const list = (value) => [...new Set((Array.isArray(value) ? value : []).map(kept).filter(Boolean))].slice(0, 10);
  const fresh = result?.newCampaign ?? {};
  return {
    isNew: result?.campaign === NEW,
    campaign: String(result?.campaign ?? ""),
    newCampaign: { title: String(fresh.title ?? "").trim().slice(0, 200), concern: kept(fresh.concern), position: kept(fresh.position) },
    questions: list(result?.questions), beliefs: list(result?.beliefs),
    evidence: (Array.isArray(result?.evidence) ? result.evidence : []).map((entry) => ({ statement: kept(entry?.statement), source: exact(entry?.source), url: exact(entry?.url) })).filter((entry) => entry.statement).slice(0, 10)
  };
}
