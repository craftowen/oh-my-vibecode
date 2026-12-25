import { describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { buildAuth } from "../app/lib/auth.server";
import { deviceLabel } from "../app/lib/device-label";
import { formPost, signUp } from "./helpers";

const page = async (path: string, cookie = "") =>
  (await SELF.fetch(`http://localhost${path}`, { headers: { Cookie: cookie } })).text();

/** The real env with D1 wrapped to record every statement it prepares. */
function recordingEnv() {
  const statements: string[] = [];
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          statements.push(sql);
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { statements, env: { ...env, DB } as Env };
}

describe("static landing page", () => {
  it("ships no JavaScript and needs no second request to paint", async () => {
    const html = await page("/");
    expect(html).toContain("The starter your agent can actually finish.");
    expect(html).not.toContain("modulepreload");
    expect(html).not.toContain("/assets/");
    expect(html).not.toContain("__reactRouterContext");
    expect(html).toContain("<style>");
    expect(html).toMatch(/<script type="speculationrules" nonce="[^"]+">/);
  });

  it("keeps the app scripts on interactive pages", async () => {
    const html = await page("/login");
    expect(html).toContain("modulepreload");
    expect(html).toContain("__reactRouterContext");
    expect(html).not.toContain("speculationrules");
  });
});

describe("D1 work per signed-in request", () => {
  it("loads the session and its user in one query", async () => {
    const cookie = await signUp("one-query@example.com");
    const recording = recordingEnv();
    const session = await buildAuth(recording.env).api.getSession({
      headers: new Headers({ Cookie: cookie }),
    });
    expect(session?.user.email).toBe("one-query@example.com");
    expect(session?.user.createdAt).toBeInstanceOf(Date);
    expect(recording.statements).toHaveLength(1);
  });

  // The dashboard counted every live session of every user, on every poll.
  it("counts one user's sessions without reading anybody else's", async () => {
    await signUp("row-budget@example.com");
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
       INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
       SELECT 'crowd-' || i, 'Crowd', 'crowd-' || i || '@example.com', 0, 0, 0 FROM n`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt)
       SELECT 'crowd-session-' || id, 'crowd-token-' || id, id, 9999999999, 0, 0
       FROM "user" WHERE id LIKE 'crowd-%'`,
    ).run();
    const owner = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
      .bind("row-budget@example.com").first<{ id: string }>();
    const result = await env.DB.prepare(
      'SELECT count(*) AS value FROM session WHERE userId = ? AND expiresAt > ?',
    ).bind(owner!.id, 1_000).all<{ value: number }>();
    expect(result.results).toEqual([{ value: 1 }]);
    expect(result.meta.rows_read).toBeLessThanOrEqual(4);
  });
});

describe("device sessions", () => {
  // Regression: the settings loader returned every session's bearer token.
  it("never puts a session token in the page", async () => {
    const cookie = await signUp("no-token@example.com");
    const { results } = await env.DB.prepare(
      'SELECT s.token FROM session s JOIN "user" u ON u.id = s.userId WHERE u.email = ?',
    ).bind("no-token@example.com").all<{ token: string }>();
    expect(results).toHaveLength(1);
    const html = await page("/settings", cookie);
    expect(html).toContain("This device");
    expect(html).not.toContain(results[0].token);
  });

  it("cannot sign out another account's device", async () => {
    const victim = await signUp("revoke-victim@example.com");
    const attacker = await signUp("revoke-attacker@example.com");
    const row = await env.DB.prepare(
      'SELECT s.id FROM session s JOIN "user" u ON u.id = s.userId WHERE u.email = ?',
    ).bind("revoke-victim@example.com").first<{ id: string }>();
    await SELF.fetch(
      formPost("/settings", { intent: "revoke-session", sessionId: row!.id }, attacker),
    );
    const still = await SELF.fetch("http://localhost/dashboard", {
      headers: { Cookie: victim },
      redirect: "manual",
    });
    expect(still.status).toBe(200);
  });

  it("names devices the way people do", () => {
    const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)";
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
    expect(deviceLabel(`${mac} Chrome/140.0.0.0 Safari/537.36`)).toBe("Chrome on macOS");
    expect(deviceLabel(`${mac} Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0`)).toBe("Edge on macOS");
    expect(deviceLabel(`${iphone} Version/18.5 Mobile/15E148 Safari/604.1`)).toBe("Safari on iPhone");
    expect(deviceLabel(`${iphone} CriOS/140.0 Mobile/15E148 Safari/604.1`)).toBe("Chrome on iPhone");
    expect(deviceLabel("curl/8.7.1")).toBe("curl/8.7.1");
    expect(deviceLabel(null)).toBe("Unknown device");
  });
});
