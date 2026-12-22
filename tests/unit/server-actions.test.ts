// The site's two server actions with next/headers and fetch stubbed: the /contact form (checks
// again on the server, honeypot, brake, forward with the bearer token, a failure keeps what was
// typed, no personal data in the log) and the /login lookup. Plus the pure rate limiter under both.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientAddress, hit, sweep, waitText, type Window } from "@/features/security/rate-limit";

const mem = vi.hoisted(() => ({ ip: "198.51.100.1" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": `${mem.ip}, 10.0.0.2` }) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const { requestPilot } = await import("@/server/actions/pilot");
const { findCompany } = await import("@/server/actions/login");

const fetchMock = vi.fn<typeof fetch>();
const info = vi.spyOn(console, "info").mockImplementation(() => {});
vi.spyOn(console, "warn").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

let run = 0;
beforeEach(() => {
  run++;
  mem.ip = `198.51.100.${run}`;
  fetchMock.mockReset();
  info.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("PILOT_INTAKE_URL", "https://admin.example/api/pilot-requests");
  vi.stubEnv("PILOT_INTAKE_TOKEN", "test-intake-token");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const good = { name: "P. Meier", company: "Globex AG", email: "p.meier@globex.test", decision: "approving a tool under 5k", council: "yes", message: "" };
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const pilot = (fields: Record<string, string> = good) => requestPilot({ status: "idle" }, form(fields));

describe("requestPilot: the /contact form", () => {
  it("forwards a real request with the bearer token and the visitor's address, and logs no personal data", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    expect(await pilot()).toEqual({ status: "sent", email: good.email });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://admin.example/api/pilot-requests");
    const h = init?.headers as Record<string, string>;
    expect(h.authorization).toBe("Bearer test-intake-token");
    expect(h["x-visitor-address"]).toBe(mem.ip);
    expect(JSON.parse(String(init?.body))).toMatchObject({ email: good.email, company: good.company });
    const logged = info.mock.calls.flat().join(" ");
    expect(logged).not.toContain(good.email);
    expect(logged).not.toContain(good.company);
    expect(logged).not.toContain(good.name);
  });

  it("checks again on the server: an invalid request comes back with its errors and is not sent", async () => {
    const r = await pilot({ ...good, email: "not-an-address" });
    expect(r).toMatchObject({ status: "invalid", errors: { email: expect.any(String) } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("tells a bot that filled the honeypot 'sent', and forwards nothing", async () => {
    expect(await pilot({ ...good, website: "https://spam.example" })).toEqual({ status: "sent", email: good.email });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to the visitor's mail program when no intake is configured", async () => {
    vi.stubEnv("PILOT_INTAKE_TOKEN", "");
    const r = await pilot();
    expect(r.status).toBe("mailto");
    expect((r as { href: string }).href).toMatch(/^mailto:/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps what was typed when admin refuses or does not answer", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect(await pilot()).toEqual({ status: "failed", values: expect.objectContaining({ email: good.email }) });
    fetchMock.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    expect(await pilot()).toEqual({ status: "failed", values: expect.objectContaining({ email: good.email }) });
  });

  it("brakes one address after 5 requests an hour, before anything is sent", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    for (let i = 0; i < 5; i++) expect((await pilot()).status).toBe("sent");
    expect((await pilot()).status).toBe("failed");
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe("findCompany: the /login lookup", () => {
  const find = (company: string) => findCompany({ status: "idle" }, form({ company })).catch((e: Error) => e.message);

  it("sends someone to their company's login when its address answers 200", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    expect(await find("https://Acme.sellux.ch/whatever")).toBe("REDIRECT https://acme.sellux.ch/login");
    expect(fetchMock.mock.calls[0][0]).toBe("https://acme.sellux.ch/login");
  });

  it("says so when nothing answers there, and never asks for a reserved or empty name", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    expect(await find("globex")).toMatchObject({ status: "invalid", error: expect.stringContaining("globex.sellux.ch") });
    expect(await find("admin")).toMatchObject({ status: "invalid" });
    expect(await find("")).toMatchObject({ status: "invalid" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("brakes guessing after 20 lookups from one address", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    for (let i = 0; i < 20; i++) await find(`company${i}`);
    expect(await find("company-21")).toMatchObject({ status: "invalid", error: expect.stringMatching(/^Too many attempts/) });
    expect(fetchMock).toHaveBeenCalledTimes(20);
  });
});

describe("rate-limit (pure)", () => {
  const rule = { limit: 3, windowMs: 60_000 };

  it("allows the limit in a window, then says how long to wait; a new window starts fresh", () => {
    const store = new Map<string, Window>();
    expect(hit(store, "k", rule, 0)).toEqual({ ok: true, remaining: 2 });
    hit(store, "k", rule, 0);
    expect(hit(store, "k", rule, 0)).toEqual({ ok: true, remaining: 0 });
    expect(hit(store, "k", rule, 30_000)).toEqual({ ok: false, retryAfterSeconds: 30 });
    expect(hit(store, "k", rule, 60_000)).toEqual({ ok: true, remaining: 2 });
  });

  it("sweep drops only expired windows", () => {
    const store = new Map<string, Window>([["old", { count: 1, resetAt: 10 }], ["live", { count: 1, resetAt: 100 }]]);
    sweep(store, 50);
    expect([...store.keys()]).toEqual(["live"]);
  });

  it("waitText and clientAddress", () => {
    expect(waitText(1)).toBe("1 second");
    expect(waitText(59)).toBe("59 seconds");
    expect(waitText(61)).toBe("2 minutes");
    expect(clientAddress("203.0.113.9, 10.0.0.1", "10.0.0.1")).toBe("203.0.113.9");
    expect(clientAddress(null, " 203.0.113.8 ")).toBe("203.0.113.8");
    expect(clientAddress(null, null)).toBe("unknown");
  });
});
