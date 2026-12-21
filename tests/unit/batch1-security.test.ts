import test from "node:test";
import assert from "node:assert/strict";
import { verifySameOrigin } from "../../src/lib/csrf";
import { sanitizeFormulaInjection } from "../../src/lib/import-engine";

function makeReq(headers: Record<string, string>) {
  return new Request("https://www.thabaal.in/api/upload", {
    method: "POST",
    headers,
  });
}

test("CSRF production allowlist blocks spoofed Host matching Origin", () => {
  const prevEnv = process.env.NODE_ENV;
  const prevExtra = process.env.ALLOWED_APP_ORIGINS;
  const prevHosts = process.env.ALLOWED_APP_HOSTS;
  try {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    delete process.env.ALLOWED_APP_ORIGINS;
    delete process.env.ALLOWED_APP_HOSTS;

    // Matching attacker Host + Origin must be REJECTED
    const spoofed = verifySameOrigin(
      makeReq({
        host: "evil.example.com",
        origin: "https://evil.example.com",
        cookie: "wp_session=abc",
      }),
    );
    assert.equal(spoofed.ok, false);

    // Matching attacker Host + Referer must be REJECTED
    const spoofedRef = verifySameOrigin(
      makeReq({
        host: "evil.example.com",
        referer: "https://evil.example.com/attack",
        cookie: "wp_session=abc",
      }),
    );
    assert.equal(spoofedRef.ok, false);

    // Canonical HTTPS origin allowed
    const canon = verifySameOrigin(
      makeReq({
        host: "www.thabaal.in",
        origin: "https://www.thabaal.in",
        cookie: "wp_session=abc",
      }),
    );
    assert.equal(canon.ok, true);

    // Downgraded HTTP on canonical host rejected in production
    const httpDown = verifySameOrigin(
      makeReq({
        host: "www.thabaal.in",
        origin: "http://www.thabaal.in",
        cookie: "wp_session=abc",
      }),
    );
    assert.equal(httpDown.ok, false);

    // Explicit ALLOWED_APP_ORIGINS allows staging/QA origin only
    process.env.ALLOWED_APP_ORIGINS = "https://staging.thabaal.in, http://localhost:3200";
    assert.equal(
      verifySameOrigin(makeReq({ origin: "https://staging.thabaal.in", cookie: "wp_session=abc" })).ok,
      true,
    );
    assert.equal(
      verifySameOrigin(makeReq({ origin: "http://localhost:3200", cookie: "wp_session=abc" })).ok,
      true,
    );
    assert.equal(
      verifySameOrigin(makeReq({ origin: "http://localhost:3201", cookie: "wp_session=abc" })).ok,
      false,
    );
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = prevEnv;
    if (prevExtra === undefined) delete process.env.ALLOWED_APP_ORIGINS;
    else process.env.ALLOWED_APP_ORIGINS = prevExtra;
    if (prevHosts === undefined) delete process.env.ALLOWED_APP_HOSTS;
    else process.env.ALLOWED_APP_HOSTS = prevHosts;
  }
});

test("CSV formula injection sanitizer neutralizes formulas while keeping phones and numbers", () => {
  assert.equal(sanitizeFormulaInjection("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(sanitizeFormulaInjection("  =cmd|' /C calc'!A0"), "'=cmd|' /C calc'!A0");
  assert.equal(sanitizeFormulaInjection("@HYPERLINK(\"https://evil.example\")"), "'@HYPERLINK(\"https://evil.example\")");
  assert.equal(sanitizeFormulaInjection("+919990001007"), "+919990001007");
  assert.equal(sanitizeFormulaInjection("-15.50"), "-15.50");
  assert.equal(sanitizeFormulaInjection("Normal note"), "Normal note");
});
