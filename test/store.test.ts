// What a repo's row in D1 says about it.
import { describe, expect, it } from "vitest";
import { makeD1 } from "./d1-shim";
import { APPS } from "../src/apps";
import { saveRepo } from "../src/store";
import { initialState, type RepoState } from "../src/state";

const trio = APPS.find((a) => a.key === "trio")!;
const NOW = Date.parse("2026-12-24T20:00:00Z");
const base = initialState({ repoId: 7, fullName: "x/Trio", installationId: 1, app: trio, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now: NOW });
const run = { id: 5, url: "https://gh/run/5", startedBy: "guardian" as const, retries: 0, firstSeenAt: NOW };

describe("waiting_mac", () => {
  const saved = async (s: RepoState) => {
    const db = makeD1();
    await saveRepo(db, s, NOW);
    return (await db.prepare("SELECT status, waiting_mac FROM repos WHERE repo_id = 7").first<{ status: string; waiting_mac: number }>())!;
  };

  it("is set while the build has no Mac, and between tries", async () => {
    expect(await saved({ ...base, phase: "following", run: { ...run, mac: false } })).toEqual({ status: "building", waiting_mac: 1 });
    expect(await saved({ ...base, phase: "retry_wait", run: { ...run, retryAt: NOW + 600_000 } })).toEqual({ status: "building", waiting_mac: 1 });
  });

  it("is clear once a Mac has it, before Guardian has looked, and when nothing is building", async () => {
    expect(await saved({ ...base, phase: "following", run: { ...run, mac: true } })).toEqual({ status: "building", waiting_mac: 0 });
    expect(await saved({ ...base, phase: "following", run })).toEqual({ status: "building", waiting_mac: 0 });
    expect(await saved({ ...base, phase: "idle" })).toEqual({ status: "protected", waiting_mac: 0 });
  });
});

describe("failure_cause", () => {
  const failure = { job: "Build", step: "x", cause: "Apple doesn't see an active membership.", fix: ["Renew it."], excerpt: null, runUrl: "https://gh/run/4" };
  it("stays on the row while a retry waits for a Mac, until a build lands", async () => {
    const db = makeD1();
    await saveRepo(db, { ...base, phase: "following", run: { ...run, mac: false }, failure }, NOW);
    expect((await db.prepare("SELECT failure_cause FROM repos WHERE repo_id = 7").first<{ failure_cause: string | null }>())?.failure_cause).toBe("Apple doesn't see an active membership.");
    await saveRepo(db, { ...base, phase: "idle", failure: undefined }, NOW);
    expect((await db.prepare("SELECT failure_cause FROM repos WHERE repo_id = 7").first<{ failure_cause: string | null }>())?.failure_cause).toBeNull();
  });
});
