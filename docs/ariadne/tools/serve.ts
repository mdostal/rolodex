// Starts the rolodex shell with made-up sample data, so `ariadne pages` can
// measure its screens. It never opens your own rolodex, keychain or Google
// account.
//
//   node --experimental-sqlite --import tsx docs/ariadne/tools/serve.ts <kind> <port>
//
// full           an address book in use, with every settings section showing
// empty          set up, but with nobody in it yet
// failing        the same app with an API that always fails
// setup          first run: the setup steps, with a working keychain
// setup-choice   first run on a machine that also has Portunus
// setup-blocked  first run without a working keychain
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

const KINDS = ["full", "empty", "failing", "setup", "setup-choice", "setup-blocked"];
const kind = process.argv[2] ?? "";
const port = Number(process.argv[3]);
if (!KINDS.includes(kind) || !port) {
  console.error(`usage: serve.ts <${KINDS.join("|")}> <port>`);
  process.exit(2);
}

const home = mkdtempSync(path.join(os.tmpdir(), "rolodex-ariadne-"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

// Keep only what node itself needs: no tokens, no addresses of real services.
for (const name of Object.keys(process.env)) if (name !== "PATH") delete process.env[name];
Object.assign(process.env, { HOME: home, TZ: "UTC" });

const { createRolodexServer } = await import("../../../src/shell/server.js");
const { Store } = await import("../../../src/lib/store.js");
const { localStore } = await import("../../../src/lib/local-scope.js");

const setup = kind.startsWith("setup");
const store = new Store(path.join(home, "rolodex.db"));
if (kind === "full") fill(localStore(store));

const kept = new Map<string, string>();
if (!setup) kept.set("wizard.completed", "2026-12-01T09:00:00Z");
if (kind === "full") {
  kept.set("google.oauth.client", '{"clientId":"sample","clientSecret":"sample"}');
  kept.set("google.oauth.token", '{"sample":true}');
}
const secrets = {
  get: async (key: string) => kept.get(key),
  set: async (key: string, value: string) => { kept.set(key, value); },
  delete: async (key: string) => { kept.delete(key); },
};
const missing = async (): Promise<never> => { throw new Error("no keychain here"); };
const noSecrets = { get: missing, set: missing, delete: missing };

const app = createRolodexServer({
  store,
  secrets,
  // Never the real keychain: a stand-in that works, or one that is missing.
  secretsCapabilityFactory: () => kind === "setup-blocked" ? noSecrets : secrets,
  homeDir: home,
  wizardHtmlPath: setup && kind !== "setup-blocked" ? wizardWithKeychain() : undefined,
  isPortunusAvailable: async () => kind === "full" || kind === "setup-choice",
  autostart: { isSupported: kind === "full", getEnabled: () => true, setEnabled: () => {} },
});

if (kind === "failing") {
  createServer((req, res) => {
    if (req.url?.startsWith("/api/")) {
      res.writeHead(500, { "content-type": "application/json" }).end('{"error":"sample failure"}');
    } else {
      app.emit("request", req, res);
    }
  }).listen(port, "127.0.0.1");
} else {
  app.listen(port, "127.0.0.1");
}

// The keychain check is a POST, and `ariadne pages` lets no page send one, so
// the steps after it would be out of reach. This copy of the setup page
// answers that one request itself; the rest of the page is the shipped file.
function wizardWithKeychain(): string {
  const shipped = readFileSync(new URL("../../../src/shell/wizard.html", import.meta.url), "utf8");
  const answer = `<script>{
  const real = window.fetch;
  window.fetch = (url, options) => {
    if (url === "/api/wizard/secrets-check") return Promise.resolve(Response.json({ ok: true, backend: "macOS Keychain" }));
    if (url === "/api/wizard/secrets-backend-choice") return Promise.resolve(Response.json({ backend: "keychain" }));
    return real(url, options);
  };
}</script>`;
  const file = path.join(home, "wizard.html");
  writeFileSync(file, shipped.replace("<head>", `<head>${answer}`));
  return file;
}

function fill(book: ReturnType<typeof localStore>): void {
  const added = "2026-11-02T09:00:00Z";
  const changed = "2026-12-01T09:00:00Z";
  const person = { createdAt: added, updatedAt: changed };
  book.upsert({
    ...person, id: "sample-alex", name: "Alex Example", org: "Harbor Club", role: "Events lead",
    email: "alex@example.com", emails: ["alex@example.com", "events@example.com"],
    phone: "+1 555 0100", phones: ["+1 555 0100"],
    handles: [{ kind: "site", value: "https://example.com/alex" }],
    what: "Runs the summer regatta and its volunteer team.",
    angle: "Could host the sign-up form we are building.",
    verdict: "strong", nextStep: "Send the draft programme", tags: ["events", "sailing"],
  });
  book.upsert({
    ...person, id: "sample-morgan", name: "Morgan Sample", org: "Paper Atlas", role: "Editor",
    email: "morgan@example.com", what: "Edits a small map magazine.",
    verdict: "watch", nextStep: "Ask about the spring issue", tags: ["print"],
  });
  book.upsert({
    ...person, id: "sample-robin", name: "Robin Placeholder", org: "Harbor Club",
    email: "robin@example.com", verdict: "referral-only", nextStep: "Introduce to Morgan",
  });
  book.upsert({ ...person, id: "sample-sam", name: "Sam Specimen", role: "Printer", verdict: "pass", tags: ["print"] });
  book.upsert({ ...person, id: "sample-new", name: "Jo Newcomer", verdict: "none" });

  const calls = [
    ["2026-11-04T10:00:00Z", "email", "Sent the first sketch of the form."],
    ["2026-11-09T10:00:00Z", "call", "Talked through who signs up and when."],
    ["2026-11-14T10:00:00Z", "meeting", "Walked the harbour and picked the check-in spot."],
    ["2026-11-19T10:00:00Z", "dm", "Shared last year's volunteer list."],
    ["2026-11-23T10:00:00Z", "other", "Left a printed programme at the desk."],
    ["2026-11-27T10:00:00Z", "email", "Asked for the opening hours."],
    ["2026-12-01T10:00:00Z", "call", "Agreed to send the draft programme."],
  ];
  for (const [i, [at, channel, note]] of calls.entries()) {
    book.logInteraction({
      id: `sample-call-${i}`, contactId: "sample-alex", at: at!, channel, note: note!,
      ...(i === calls.length - 1 ? { followUpAt: "2026-12-08T10:00:00Z" } : {}),
    });
  }

  book.upsertEvent({
    id: "sample-event", kind: "meetup", title: "Autumn makers evening", at: "2026-11-02T18:00:00Z",
    where: "Harbor Club, main hall", url: "https://example.com/makers", note: "Short talks, then tea.",
    attendees: [
      { contactId: "sample-alex", role: "host" },
      { contactId: "sample-morgan", role: "speaker" },
    ],
  });
  book.upsertIntro({
    id: "sample-intro", introducer: "sample-alex", a: "sample-morgan", b: "sample-robin",
    at: "2026-11-03T09:00:00Z", where: { url: "https://example.com/thread" },
    note: "Both print their own programmes.", status: "made",
  });
}
