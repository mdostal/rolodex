import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "./store.js";
import { localStore } from "./local-scope.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "rolodex-followups-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const card = { id: "", name: "Ada", verdict: "none" as const, createdAt: "", updatedAt: "" };

describe("follow-ups that come due (PANT-2861)", () => {
  it("fires an item once across two stores sharing one database", () => {
    const file = path.join(dir, "rolodex.db");
    const one = localStore(new Store(file));
    const two = localStore(new Store(file));
    const ada = one.upsert({ ...card });
    one.logInteraction({ id: "i1", contactId: ada.id, at: "2026-12-16T10:00:00Z", note: "sent deck", followUpAt: "2026-12-18T09:00:00Z" });
    const now = "2026-12-18T12:00:00Z";

    expect(one.followupsDue(now)).toEqual([
      { id: "interaction:i1", kind: "interaction", contactId: ada.id, interactionId: "i1", dueAt: "2026-12-18T09:00:00Z", summary: "sent deck" },
    ]);
    expect(two.claimFollowups(now)).toHaveLength(1);
    expect(one.claimFollowups(now)).toEqual([]);
    expect(one.followupsDue(now)[0]!.notifiedAt).toBe(now);
  });

  it("compares due times as instants and leaves future items off the list", () => {
    const s = localStore(new Store(path.join(dir, "rolodex.db")));
    const ada = s.upsert({ ...card });
    const bo = s.upsert({ ...card, name: "Bo" });
    // 08:00 at UTC-5 is 13:00Z: after noon UTC, so not yet due.
    s.logInteraction({ id: "late", contactId: ada.id, at: "2026-12-01T00:00:00Z", note: "a", followUpAt: "2026-12-18T08:00:00-05:00" });
    s.logInteraction({ id: "early", contactId: bo.id, at: "2026-12-01T00:00:00Z", note: "b", followUpAt: "2026-12-18T11:00:00+01:00" });
    expect(s.followupsDue("2026-12-18T12:00:00Z").map(f => f.id)).toEqual(["interaction:early"]);
    expect(s.followupsDue("2026-12-18T13:00:00Z").map(f => f.id)).toEqual(["interaction:early", "interaction:late"]);
  });
});
