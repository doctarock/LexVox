# LexVox

A political advocacy and government accountability agent. It runs on [Speck](docs/SPECK.md), copied into this
repository, with its own data and port. The charter it was built from is in [docs/CHARTER.md](docs/CHARTER.md).

> "With the greatest respect, that still doesn't answer my question."

**Status:** early, and being built in public. Sending and receiving email has been tested only against a local test
server, never a real mailbox. Topic research finds useful official sources, but often mislabels which side a passage
supports and rarely finds the opposing case. Your campaigns, letters and passwords stay in folders Git ignores.

## Start

Needs Node.js 22 and Ollama with `qwen3:8b`.

```powershell
git clone https://github.com/doctarock/LexVox.git
cd LexVox
npm install
npm run build
ollama pull qwen3:8b
mkdir data/genesis-runtime
cp config/model-processors.example.json data/genesis-runtime/model-processors.json
npm start        # http://127.0.0.1:4320
```

Models are set in `data/genesis-runtime/model-processors.json`, or in the app under System. Without that file LexVox
starts, but has no model to work with.

## Using it

Open **Campaigns** in the left rail.

1. **Your details:** the name letters are signed with. Add an electorate only if you live in it.
2. **New campaign:** the concern, your position and what you want done.
3. **Offices:** who is responsible, and the official page where you confirmed the contact.
4. **Brief** and **Evidence & beliefs:** specific questions, and evidence for and against what you believe.
   **Suggest questions from my evidence** asks the local model for some; you edit and add the ones you want.
5. **Letters:** draft, edit and approve, then press **Send now**. Without an email account, send it yourself and
   record the date.
6. **Replies & commitments:** paste each reply and mark which questions it answered. **Suggest an assessment** asks
   the local model for a first reading; suggested quotes that are not in the reply are dropped.
7. **Watched pages:** official pages to check for changes.

**What's due** lists the next steps. **History** has a button to download a campaign's full record.

The chat box answers from the ledger. Ask it to save something ("start a campaign about…", "add that question to…")
and it puts a proposal under **What's due** for you to edit and accept. Nothing is recorded until you do.

## Web search

Set the browser service's address in System → Web, or in `data/genesis-runtime/playwright-browser.json`. The
**Research** tab lists federal ministers and searches federal and Victorian legislation, the Productivity Commission, the
Australian Institute of Health and Welfare, Parliament (which may refuse), and the Victorian and NSW Government sites,
with their own search pages. The service's general web search mostly returned unrelated pages when tested, so its results
are shown only when they match the query. In chat, asking to look something up does the same and lists the pages read.
Searches go to outside sites; your name and reply address are removed from those made from chat.

## Topic research

**Research this topic**, in a campaign's Research tab, makes up to nine searches from the brief, starting with ones
meant to find the case against your position. Results depend on plain wording:
if they miss, put the terms officials use in **Also search for**. It reads up to eight pages and lists passages for, against and as
background. Run it again at any time; passages you have used or dismissed do not come back.

- Every passage is checked to be on the page word for word. Anything else the model offers is dropped and counted.
- Whether a passage helps or hurts your position is the model's opinion. Read the page before relying on it.
- Nothing becomes evidence until you press **Use as evidence** and record it.
- Keywords from the campaign go to outside sites, so keep private details out of the brief. Your name and reply
  address are removed. What was searched is listed with the results and in History.

## Email

Connect an account under **Your details**. Both sign-ins are tested before it is saved. Gmail needs an app password.

- **Sending** happens only when you press **Send now** on an approved letter, and goes to the address you approved.
- If the connection drops while sending, the letter is marked as in doubt and you are asked to check your Sent folder.
  It is never sent again on a guess.
- **Receiving** opens the inbox read-only at start-up and every 15 minutes. A message is opened only if it answers one
  of your letters or comes from the address or domain of an office you wrote to. Attachments are named, not saved.
- The password is encrypted with a key kept on this computer, in `data/genesis-runtime/secrets`. Anyone who can read
  that folder can recover it. It is not included in backups.

## How it works

| Part | Where |
|---|---|
| Ledger, follow-up timing and approval rules | `plugins/lexvox/lib/lexvox-domain.js` |
| Topic research | `plugins/lexvox/lib/topic-research.js` |
| Suggested questions | `plugins/lexvox/lib/question-ideas.js` |
| Letter wording | `plugins/lexvox/lib/letters.js` |
| Campaigns tab | `plugins/lexvox/ui/lexvox-ui.js` |
| Identity, ledger notes and reply checks in chat | `src/speck/components/lexvox.ts` |

- **Beliefs, evidence and commitments** are held by Speck, one worker per campaign. Its belief revision sets each
  belief's confidence and keeps every change with the evidence that caused it.
- **Follow-ups** are due 10 business days after the first unanswered letter and 12 after later ones, or after the
  office's own response standard. Three unanswered letters, three non-answers or a refusal call for escalation.
  Weekends and national public holidays are skipped; state holidays are not.
- **Reflection** runs at start-up and hourly while LexVox is running. It drafts letters that have become due and
  reads each watched page once a day. Pages that only show their text in a browser cannot be watched.

## Rules kept in code

- No model, chat message or scheduled job can approve or send a letter.
- Chat can only propose. A proposal must be made of words from the conversation, and only you can accept it.
- Approval covers the exact text. Editing the letter or changing the campaign's position withdraws it.
- Letters are assembled from recorded facts that have a source link. Anything left out is listed before approval.
- A letter cannot call you a constituent unless an electorate is saved.
- A question counts as answered only with a quote found in the reply.
- An office that asks for no more letters gets none, in any campaign.
- Chat replies are checked for addresses, links, laws and office-holders that are not in the records, and for claims
  of sending. This is pattern matching: treat any name or fact in chat as unchecked unless it is in the ledger.

## Not built

- Finding new parliamentary or legislative developments beyond the pages you choose to watch.
- A dependable search of the whole web, or of sites that refuse automated reading.
- Attachments, in either direction.

## Development

`npm test` builds and runs the suite. After reviewing a change to a plugin's entry file, run `npm run trust:lock`.

## Backup and restore

`npm run backup` copies the ledger, Speck's database and the conversations into `backups/<date>`; add `-- <folder>` to
put it elsewhere. `backups/` is on the same disk and is ignored by Git, so keep a copy somewhere else.

To restore, stop LexVox, then copy `lexvox.json` to `plugins/.runtime/data/lexvox/`, and `speck.sqlite` and `sessions`
to `data/`. Remove `data/speck.sqlite-wal` and `data/speck.sqlite-shm` first, or old changes may be applied to the
restored database.
