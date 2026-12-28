import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildBriefing } from "./lib/briefing.js";
import { createLexVoxDomain } from "./lib/lexvox-domain.js";
import { createMailroom } from "./lib/mailroom.js";
import { assertPublic, readPage } from "./lib/public-page.js";
import { createResearch } from "./lib/web-research.js";

const ID = "lexvox";
const API = `/api/plugins/${ID}`;
const UI_URL = `/plugins/${ID}/ui.js`;
const UI_PATH = fileURLToPath(new URL("./ui/lexvox-ui.js", import.meta.url));
const REFLECT_EVERY = 60 * 60 * 1_000;
const HOST = ["speck:worker-create", "speck:evidence-record", "speck:hypothesis-propose", "speck:hypothesis-rank", "speck:commitment-create", "speck:commitment-update", "speck:model-infer", "speck:web-search", "speck:web-read", "speck:secret-get", "speck:secret-set", "speck:secret-delete"];
const MAIL_EVERY = 15 * 60 * 1_000;

// What the principal's interface may do. No worker tool is registered, so a
// model has no path to any of these, approval included. Chat can only add to
// the tray of proposals (lexvox:propose), which the principal accepts here.
const ACTIONS = {
  "principal": "savePrincipal", "campaign": "saveCampaign", "campaign-status": "setCampaignStatus",
  "office": "saveOffice", "office-cease": "ceaseContact", "question": "addQuestion", "question-withdraw": "withdrawQuestion", "question-ideas": "suggestQuestions",
  "belief": "addBelief", "evidence": "addEvidence",
  "letter-draft": "draftLetter", "letter-edit": "editLetter", "letter-approve": "approveLetter", "letter-sent": "markSent", "letter-cancel": "cancelLetter",
  "letter-not-sent": "notSent", "mail-dismiss": "dismissMail",
  "response": "recordResponse", "reply-read": "readReply", "commitment-settle": "settleCommitment",
  "proposal-accept": "acceptProposal", "proposal-dismiss": "dismissProposal", "record-export": "exportRecord",
  "page-watch": "watchPage", "page-unwatch": "unwatchPage", "page-seen": "pageSeen", "page-check": "checkPages", "reflect": "reflect",
  "topic-research": "startStudy", "finding-settle": "settleFinding"
};

function speckFrom(api) {
  const call = (name, input) => {
    const capability = api.getCapability(name);
    if (typeof capability !== "function") throw new Error(`Speck does not provide ${name}`);
    return capability(input);
  };
  const actor = { kind: "user", source: "lexvox" };
  return {
    createWorker: (objective, constraints) => call("speck:worker-create", { objective, constraints }),
    recordEvidence: (workerId, content, source, reliability, relations) => call("speck:evidence-record", { workerId, content, source, reliability, relations: relations.map(({ hypothesisId, direction }) => ({ hypothesisId, direction })), actor }),
    proposeBelief: (workerId, content) => call("speck:hypothesis-propose", { workerId, content, actor }),
    rankBeliefs: (workerId) => call("speck:hypothesis-rank", { workerId }),
    createCommitment: (workerId, content) => call("speck:commitment-create", { workerId, content, actor }),
    judge: async (workerId, request) => (await call("speck:model-infer", { workerId, specialty: "general", contextScope: "minimal", temperature: 0, tokenBudget: 4_096, ...request })).response.structured,
    updateCommitment: (workerId, commitmentId, status) => call("speck:commitment-update", { workerId, commitmentId, status, actor })
  };
}

const MAIL_ACTIONS = { "letter-send": "send", "mail-check": "check", "mail-account": "saveAccount", "mail-remove": "removeAccount" };
const WEB_ACTIONS = { "web-search": "search", "web-read": "read" };

function servicesFrom(api) {
  const call = (name, input) => {
    const capability = api.getCapability(name);
    if (typeof capability !== "function") throw new Error(`Speck does not provide ${name}`);
    return capability(input);
  };
  const web = createResearch({
    searchWeb: (query) => call("speck:web-search", { query }),
    readWeb: async (url) => { await assertPublic(url); return call("speck:web-read", { url }); }
  });
  return {
    web,
    // Pages that only show their text in a browser are read through the service.
    readPage: async (url) => {
      try { return await readPage(url); } catch (error) {
        if (!/no readable text|answered 403/.test(error.message)) throw error;
        const lines = (await web.read({ url, limit: 200_000 })).text.split("\n");
        if (!lines[0]) throw error;
        return [...new Set(lines)];
      }
    },
    secrets: { get: (handle) => call("speck:secret-get", { handle }), set: (handle, value) => call("speck:secret-set", { handle, value }), delete: (handle) => call("speck:secret-delete", { handle }) }
  };
}

export default function createLexVoxPlugin() {
  let domain = null;
  let timer = null;
  let mailTimer = null;
  let services = null;
  let mailroom = null;
  const domainFor = (api) => {
    services ||= servicesFrom(api);
    domain ||= createLexVoxDomain({ dataApi: api.data, speck: speckFrom(api), readPage: services.readPage, web: services.web });
    mailroom ||= createMailroom({ dataApi: api.data, secrets: services.secrets, ledger: domain });
    return domain;
  };
  return {
    id: ID,
    name: "LexVox",
    version: "0.1.0",
    description: "Advocacy campaigns: evidence, beliefs, letters, replies, commitments and follow-ups.",
    manifest: {
      schemaVersion: 1,
      permissions: { routes: true, uiPanels: true, data: true, tools: [], capabilities: ["lexvox:briefing", "lexvox:propose", "lexvox:research"], hooks: ["runtime:shutdown"], runtimeContext: [] },
      dependencies: { requiredCapabilities: HOST, optionalCapabilities: [] },
      security: { isolation: "inprocess" }
    },
    init(api) {
      const ledger = domainFor(api);
      api.provideCapability("lexvox:briefing", async () => buildBriefing(await ledger.overview()));
      api.provideCapability("lexvox:research", (input) => ledger.research(input));
      api.provideCapability("lexvox:propose", (input) => ledger.propose(input));
      api.registerUiPrimaryTab?.({ id: "campaigns", title: "Campaigns", order: 10, scriptUrl: UI_URL });
      api.addHook("runtime:shutdown", async (payload) => { clearInterval(timer); clearInterval(mailTimer); return payload; });
    },
    registerRoutes({ app, api }) {
      const ledger = domainFor(api);
      const route = (handler) => async (req, res) => {
        try { res.json({ ok: true, ...(await handler(req)) }); }
        catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
      };
      app.get(UI_URL, async (_req, res) => {
        try { res.type("text/javascript").set("cache-control", "no-cache").send(await fs.readFile(UI_PATH, "utf8")); }
        catch { res.status(404).type("text/plain").send("The LexVox interface is unavailable"); }
      });
      app.get(`${API}/state`, route(async () => ({ state: { ...await ledger.overview(), mail: await mailroom.status() } })));
      app.post(`${API}/:action`, route(async (req) => {
        const target = [[ACTIONS, ledger], [MAIL_ACTIONS, mailroom], [WEB_ACTIONS, services.web]].find(([actions]) => Object.hasOwn(actions, req.params.action));
        if (!target) throw new Error("Unknown action");
        return { result: await target[1][target[0][req.params.action]](req.body && typeof req.body === "object" ? req.body : {}) };
      }));
      const failed = (what) => (error) => api.broadcast?.(`[lexvox] ${what} failed: ${error.message}`);
      const reflect = async () => {
        await ledger.reflect().catch(failed("reflection"));
        await ledger.checkPages().catch(failed("page check"));
      };
      timer = setInterval(reflect, REFLECT_EVERY);
      timer.unref();
      void reflect();
      // Incoming mail only. Sending has no timer: it starts from the Send button.
      const checkMail = async () => { if ((await mailroom.status()).configured) await mailroom.check().catch(failed("mail check")); };
      mailTimer = setInterval(checkMail, MAIL_EVERY);
      mailTimer.unref();
      void ledger.recoverSends().then(checkMail).catch(failed("mail start-up"));
    }
  };
}
