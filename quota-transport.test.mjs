import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { createQuotaTransport } from "./quota-transport.mjs";

const URL = "https://example.test/quota";
function requestWithResponse(stdout, error = null) {
  const calls = [];
  const exec = (file, args, options, callback) => {
    const call = { file, args, options, input: "" };
    calls.push(call);
    return { stdin: new Writable({
      write(chunk, _encoding, next) { call.input += chunk.toString(); next(); },
      final(next) { callback(error, stdout, "FAKE-SECRET-STDERR"); next(); },
    }) };
  };
  return { request: createQuotaTransport(exec), calls };
}

test("metadata is opt-in and only Retry-After is requested from curl", async () => {
  const { request, calls } = requestWithResponse('{"safe":true}\n429\n12');
  const response = await request(URL, { responseMetadata: true, headers: ["Authorization: Bearer FAKE-REQUEST-TOKEN"] });
  assert.deepEqual(response, { status: 429, text: '{"safe":true}', errorKind: "rate_limit", retryAfterMs: 12000 });
  assert.ok(calls[0].args.includes("\n%{http_code}\n%header{retry-after}"));
  assert.ok(!JSON.stringify(calls[0].args).includes("FAKE-REQUEST-TOKEN"));
  assert.equal(calls[0].input, "Authorization: Bearer FAKE-REQUEST-TOKEN\n");
  assert.ok(!JSON.stringify(response).includes("FAKE-REQUEST-TOKEN"));
  const legacy = requestWithResponse("body\n429");
  assert.deepEqual(await legacy.request(URL), { status: 429, text: "body" });
  assert.ok(legacy.calls[0].args.includes("\n%{http_code}"));
});

test("429 supports HTTP dates, zero and past dates without leaking headers", async () => {
  const future = new Date(Date.now() + 120000).toUTCString();
  const before = Date.now();
  const { request } = requestWithResponse(`{}\n429\n${future}`);
  const result = await request(URL, { responseMetadata: true });
  assert.ok(result.retryAfterMs >= 118000 && result.retryAfterMs <= 120000, `${before}: ${result.retryAfterMs}`);
  for (const [value, expected] of [["0", 0], ["Sun, 06 Nov 1994 08:49:37 GMT", 0], ["Sunday, 06-Nov-94 08:49:37 GMT", 0], ["Sun Nov  6 08:49:37 1994", 0]]) {
    assert.equal((await requestWithResponse(`{}\n429\n${value}`).request(URL, { responseMetadata: true })).retryAfterMs, expected);
  }
  for (const value of ["", "-1", "1.5", "9999999999999999999999999", "FAKE-SECRET-HEADER", "0; Authorization: FAKE-TOKEN"]) {
    const response = await requestWithResponse(`{}\n429\n${value}`).request(URL, { responseMetadata: true });
    assert.deepEqual(response, { status: 429, text: "{}", errorKind: "rate_limit" });
    assert.ok(!JSON.stringify(response).includes("FAKE"));
  }
});

test("metadata classifies HTTP failures even when the body is not JSON", async () => {
  for (const [status, kind] of [[200, undefined], [302, "http"], [400, "http"], [401, "auth"], [403, "auth"], [429, "rate_limit"], [500, "server"], [503, "server"]]) {
    const result = await requestWithResponse(`<html>response</html>\n${status}\n10`).request(URL, { responseMetadata: true });
    assert.equal(result.status, status);
    assert.equal(result.errorKind, kind);
    assert.equal(result.retryAfterMs, status === 429 ? 10000 : undefined);
  }
});

test("metadata classifies sanitized transport failures without process output", async () => {
  for (const [error, kind] of [[{ code: 28 }, "timeout"], [{ killed: true }, "timeout"], [new Error("FAKE-SECRET-ERROR"), "network"]]) {
    const result = await requestWithResponse("FAKE-SECRET-STDOUT", error).request(URL, { responseMetadata: true });
    assert.deepEqual(result, { status: 0, text: "", timedOut: kind === "timeout", errorKind: kind });
  }
  const notSpawned = createQuotaTransport(() => { throw new Error("must not spawn"); });
  assert.deepEqual(await notSpawned(URL, { headers: ["Authorization: a\r\nFAKE: x"], responseMetadata: true }),
    { status: 0, text: "", timedOut: false, errorKind: "network" });
});
