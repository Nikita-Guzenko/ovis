import { afterAll, describe, expect, it } from "bun:test";
import { handleReadAloudRequest, ReadAloudService } from "./read-aloud.ts";

const service = new ReadAloudService();
// Real HTTP boundary, independent ephemeral port, no user's herdr or device state.
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 255, fetch: (request) => handleReadAloudRequest(request, service) });
const endpoint = `http://127.0.0.1:${server.port}/api/read-aloud`;
const post = (body: unknown) => fetch(endpoint, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
afterAll(() => { service.stop(); server.stop(true); });

describe("local Lewis speech HTTP", () => {
  it("rejects malformed, missing and oversized text before inference", async () => {
    expect((await fetch(endpoint, { method: "POST", body: "{" })).status).toBe(400);
    for (const body of [null, [], {}, { text: 4 }, { text: "  " }]) expect((await post(body)).status).toBe(400);
    expect((await post({ text: "a".repeat(12_001) })).status).toBe(413);
    expect((await post({ text: "a".repeat(90_000) })).status).toBe(413);
    expect((await fetch(endpoint, { method: "DELETE" })).status).toBe(405);
  });
  it("reports the exact configured voice without loading the model", async () => {
    const response = await fetch(endpoint);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ available: service.available(), voice: "bm_lewis", language: "en-gb" });
  });
  it("fails clearly if the local runtime is absent", async () => {
    const missing = new ReadAloudService({ OVIS_KOKORO_PYTHON: "/nonexistent/ovis-python" });
    const response = await handleReadAloudRequest(new Request(endpoint, { method: "POST", body: JSON.stringify({ text: "Hello." }) }), missing);
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("speech_unavailable");
    missing.stop();
  });
  const real = process.env["OVIS_TEST_KOKORO"] === "1" ? it : it.skip;
  real("returns real non-silent 24 kHz PCM16 Lewis WAV; bounds concurrent requests", async () => {
    expect(service.available()).toBe(true);
    const requests = Array.from({ length: 4 }, (_, i) => post({ text: `Hello User. This is Lewis, reading reply ${i + 1}.` }));
    const responses = await Promise.all(requests);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 429, 429]);
    for (const response of responses.filter((r) => r.status === 200)) {
      expect(response.headers.get("content-type")).toBe("audio/wav");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-voice")).toBe("bm_lewis");
      const wav = Buffer.from(await response.arrayBuffer());
      expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
      expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
      expect(wav.readUInt16LE(20)).toBe(1);
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readUInt32LE(24)).toBe(24_000);
      expect(wav.readUInt16LE(34)).toBe(16);
      expect(wav.length).toBeGreaterThan(24_000);
      let peak = 0;
      for (let i = 44; i + 1 < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
      expect(peak).toBeGreaterThan(1000);
    }
  }, 120_000);
});
