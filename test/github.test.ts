import { generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { appJwt, GitHubError, RepoClient } from "../src/github";

describe("App authentication", () => {
  it("signs a valid RS256 JWT from a GitHub-style PKCS#1 key", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    expect(pkcs1).toContain("BEGIN RSA PRIVATE KEY");
    const now = Date.parse("2026-12-15T21:00:00Z");
    const jwt = await appJwt("6174902", pkcs1, now);
    const [h, p, sig] = jwt.split(".");
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(payload.iss).toBe("6174902");
    expect(payload.exp - payload.iat).toBe(540);
    expect(payload.iat).toBe(now / 1000 - 60);
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${p}`);
    expect(v.verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
  });

  it("also accepts a PKCS#8 key", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect((await appJwt("1", pkcs8)).split(".")).toHaveLength(3);
  });
});

function fakeFetch(routes: Record<string, (init?: RequestInit) => Response>) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    const key = `${method} ${url.replace("https://api.github.com", "")}`;
    const handler = routes[key];
    if (!handler) return new Response("not found", { status: 404 });
    return handler(init);
  };
  return { f, calls };
}

describe("RepoClient", () => {
  it("prefers a repo variable over an org variable", async () => {
    const { f } = fakeFetch({
      "GET /repos/o/r/actions/variables/SCHEDULED_SYNC": () => Response.json({ value: "false" }),
    });
    expect(await new RepoClient("t", f).getVariable("o/r", "SCHEDULED_SYNC")).toBe("false");
  });

  it("falls back to org variables, and to null when unset", async () => {
    const { f } = fakeFetch({
      "GET /repos/o/r/actions/organization-variables?per_page=30": () =>
        Response.json({ variables: [{ name: "ENABLE_NUKE_CERTS", value: "true" }, { name: "SCHEDULED_BUILD", value: "false" }] }),
    });
    const c = new RepoClient("t", f);
    expect(await c.getVariable("o/r", "SCHEDULED_BUILD")).toBe("false");
    expect(await c.getVariable("o/r", "SCHEDULED_SYNC")).toBeNull();
  });

  it("reads no organization variables as not set for a repo under a personal account", async () => {
    const { f } = fakeFetch({
      "GET /repos/o/r/actions/organization-variables?per_page=30": () => new Response("forbidden", { status: 403 }),
    });
    expect(await new RepoClient("t", f).getVariable("o/r", "SCHEDULED_BUILD")).toBeNull();
    const none = fakeFetch({});
    expect(await new RepoClient("t", none.f).getVariable("o/r", "SCHEDULED_BUILD")).toBeNull();
  });

  it("lists successful runs on every branch", async () => {
    const { f, calls } = fakeFetch({
      "GET /repos/o/r/actions/workflows/9/runs?status=success&per_page=50": () => Response.json({ workflow_runs: [{ id: 1 }] }),
    });
    expect((await new RepoClient("t", f).listSuccessfulRuns("o/r", 9)).map((r) => r.id)).toEqual([1]);
    expect(calls[0]!.url).not.toContain("branch=");
  });

  it("compares the fork against upstream from the fork's side", async () => {
    const { f, calls } = fakeFetch({
      "GET /repos/o/Trio/compare/main...nightscout:main": () => Response.json({ ahead_by: 4 }),
    });
    expect(await new RepoClient("t", f).upstreamAhead("o/Trio", "main", "nightscout")).toBe(4);
    expect(calls[0]!.url).toContain("/compare/main...nightscout:main");
  });

  it("returns the run ID from a dispatch when GitHub reports it", async () => {
    const { f } = fakeFetch({
      "POST /repos/o/r/actions/workflows/9/dispatches": () => Response.json({ workflow_run_id: 555 }),
    });
    expect(await new RepoClient("t", f).dispatch("o/r", 9, "main")).toBe(555);
  });

  it("retries a 422 dispatch once without the run-details flag", async () => {
    let n = 0;
    const { f, calls } = fakeFetch({
      "POST /repos/o/r/actions/workflows/9/dispatches": () => (n++ === 0 ? new Response("bad key", { status: 422 }) : new Response(null, { status: 204 })),
    });
    expect(await new RepoClient("t", f).dispatch("o/r", 9, "main")).toBeNull();
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ ref: "main" });
  });

  it("surfaces GitHub errors with their status", async () => {
    const { f } = fakeFetch({});
    await expect(new RepoClient("t", f).getRepo("o/r")).rejects.toBeInstanceOf(GitHubError);
  });
});

describe("calling fetch the way Cloudflare Workers requires", () => {
  // Like the Workers runtime: fetch throws if it's called as a method of another object.
  function strictFetch(this: unknown, input: string, init?: RequestInit): Promise<Response> {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    if (input.includes("/actions/jobs/")) return Promise.resolve(new Response(null, { status: 302, headers: { location: "https://blob.example/log" } }));
    if (input === "https://blob.example/log") {
      expect((init?.headers as Record<string, string>).Range).toMatch(/^bytes=-/);
      return Promise.resolve(new Response("##[error]\u274C Assign the Trio App Group"));
    }
    if (input.startsWith("https://raw.githubusercontent.com/")) return Promise.resolve(new Response("on:\n  workflow_dispatch:\n"));
    return Promise.resolve(new Response("{}"));
  }

  it("reads a job log and a workflow file without a bound this", async () => {
    const c = new RepoClient("t", strictFetch as never);
    expect(await c.jobLogTail("a/Trio", 1, 4 * 1024 * 1024)).toContain("Assign the Trio App Group");
    expect(await c.workflowSource("a/Trio", "main", ".github/workflows/build_trio.yml")).toContain("workflow_dispatch");
  });
});
