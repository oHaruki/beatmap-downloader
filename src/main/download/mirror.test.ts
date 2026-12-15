import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { downloadFromMirrorToFile } from "./mirror.ts";

const archive = Buffer.from("UEsDBBQAAAAIAI82LF0W8Tk2FgAAABQAAAAHAAAAbWFwLm9zdcsvLlVIy8xJVUjLL8pNLFEoMzThAgBQSwECFAAUAAAACACPNixdFvE5NhYAAAAUAAAABwAAAAAAAAAAAAAAgAEAAAAAbWFwLm9zdVBLBQYAAAAAAQABADUAAAA7AAAAAAA=", "base64");

async function withDestination(run: (destination: string) => Promise<void>): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "beatmap-mirror-"));
  try {
    await run(path.join(directory, "map.osz.part"));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

describe("downloadFromMirrorToFile", () => {
  it("streams a zip response to disk and reports progress", () =>
    withDestination(async (destination) => {
      const progress: Array<[number, number | null]> = [];
      const result = await downloadFromMirrorToFile(
        123,
        destination,
        { onProgress: (received, total) => progress.push([received, total]) },
        {
          mirrors: ["https://mirror.test/{id}"],
          fetch: async () =>
            new Response(archive, { headers: { "content-length": String(archive.length) } }),
        },
      );

      assert.equal(result.mirror, "mirror.test");
      assert.deepEqual(await fs.readFile(destination), archive);
      assert.deepEqual(progress.at(-1), [archive.length, archive.length]);
    }));

  it("falls back after an invalid response and removes failed partials", () =>
    withDestination(async (destination) => {
      const requested: string[] = [];
      const result = await downloadFromMirrorToFile(
        456,
        destination,
        {},
        {
          mirrors: ["https://bad.test/{id}", "https://good.test/{id}"],
          fetch: async (input) => {
            const url = String(input);
            requested.push(url);
            return url.includes("bad.test")
              ? new Response("rate limited")
              : new Response(archive);
          },
        },
      );

      assert.equal(result.mirror, "good.test");
      assert.equal(requested.length, 2);
      assert.deepEqual(await fs.readFile(destination), archive);
    }));

  it("does not create a file when already cancelled", () =>
    withDestination(async (destination) => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        downloadFromMirrorToFile(
          789,
          destination,
          { signal: controller.signal },
          { mirrors: ["https://cancelled.test/{id}"], fetch: async () => new Response() },
        ),
        { name: "AbortError" },
      );
      await assert.rejects(fs.stat(destination), { code: "ENOENT" });
    }));

 it("rejects fake, truncated and corrupt archives without leaving files", () =>
   withDestination(async (destination) => {
     const corrupt = Buffer.from(archive);
     corrupt[40] ^= 0xff;
     for (const [index, bytes] of [Buffer.from("PK"), archive.subarray(0, 45), corrupt].entries()) {
       await assert.rejects(downloadFromMirrorToFile(1, destination, {}, {
         mirrors: [`https://invalid-${index}.test/{id}`], fetch: async () => new Response(bytes),
       }));
       await assert.rejects(fs.stat(destination), { code: "ENOENT" });
     }
   }));

 it("waits for rate limits, recovers, and bounds repeated failures", () =>
   withDestination(async (destination) => {
     let now = 0;
     let calls = 0;
     const waits: number[] = [];
     const deps = {
       mirrors: ["https://limited.test/{id}"], now: () => now,
       wait: async (ms: number) => { waits.push(ms); now += ms; },
       fetch: async () => ++calls === 1
         ? new Response("limited", { status: 429, headers: { "retry-after": "2" } })
         : new Response(archive),
     };
     const announced: number[] = [];
     await downloadFromMirrorToFile(1, destination, { onWaiting: (s) => announced.push(s) }, deps);
     assert.deepEqual(announced, [2], "the wait is announced so the batch does not look frozen");
     assert.equal(calls, 2);
     assert.deepEqual(waits, [2000]);
     calls = 0;
     await assert.rejects(downloadFromMirrorToFile(2, destination, {}, {
       ...deps, mirrors: ["https://always-limited.test/{id}"],
       fetch: async () => { calls++; return new Response("limited", { status: 429 }); },
     }), /429/);
     assert.equal(calls, 4);
   }));

 it("cancels a cooldown wait without another request", () =>
   withDestination(async (destination) => {
     const controller = new AbortController();
     let calls = 0;
     const promise = downloadFromMirrorToFile(1, destination, { signal: controller.signal }, {
       mirrors: ["https://cancel-wait.test/{id}"],
       fetch: async () => {
         calls++;
         setTimeout(() => controller.abort(), 20);
         return new Response("limited", { status: 429, headers: { "retry-after": "60" } });
       },
     });
     await assert.rejects(promise, { name: "AbortError" });
     assert.equal(calls, 1);
     await assert.rejects(fs.stat(destination), { code: "ENOENT" });
   }));

  it("asks an unreachable mirror last until it has had time to recover", () =>
    withDestination(async (destination) => {
      let now = 0;
      let requested: string[] = [];
      const deps = {
        mirrors: ["https://down.test/{id}", "https://up.test/{id}"],
        now: () => now,
        fetch: async (input: unknown) => {
          const { hostname } = new URL(String(input));
          requested.push(hostname);
          if (hostname === "down.test") throw new TypeError("fetch failed");
          return new Response(archive);
        },
      };
      await downloadFromMirrorToFile(1, destination, {}, deps);
      assert.deepEqual(requested, ["down.test", "up.test"]);
      requested = [];
      await downloadFromMirrorToFile(2, destination, {}, deps);
      assert.deepEqual(requested, ["up.test"]);
      requested = [];
      now += 5 * 60_000;
      await downloadFromMirrorToFile(3, destination, {}, deps);
      assert.deepEqual(requested, ["down.test", "up.test"]);
    }));

  it("still asks a demoted mirror when no other mirror has the map", () =>
    withDestination(async (destination) => {
      let down = true;
      const deps = {
        mirrors: ["https://recovering.test/{id}", "https://incomplete.test/{id}"],
        fetch: async (input: unknown) => {
          if (String(input).includes("incomplete.test")) return new Response("", { status: 404 });
          if (down) throw new TypeError("fetch failed");
          return new Response(archive);
        },
      };
      await assert.rejects(downloadFromMirrorToFile(1, destination, {}, deps));
      down = false;
      assert.equal((await downloadFromMirrorToFile(2, destination, {}, deps)).mirror, "recovering.test");
    }));

  it("asks a mirror last once it misses several maps in a row", () =>
    withDestination(async (destination) => {
      let misses = 0;
      const deps = {
        mirrors: ["https://empty.test/{id}", "https://full.test/{id}"],
        fetch: async (input: unknown) => {
          if (String(input).includes("full.test")) return new Response(archive);
          misses++;
          return new Response("", { status: 404 });
        },
      };
      for (let id = 1; id <= 12; id++) await downloadFromMirrorToFile(id, destination, {}, deps);
      assert.equal(misses, 5);
    }));

  it("gives up on a mirror that stops sending data", () =>
    withDestination(async (destination) => {
      const result = await downloadFromMirrorToFile(1, destination, {}, {
        mirrors: ["https://silent.test/{id}", "https://stalled.test/{id}", "https://working.test/{id}"],
        idleTimeoutMs: 30,
        fetch: async (input, init) => {
          const signal = init!.signal!;
          if (String(input).includes("silent.test")) {
            return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
          }
          if (String(input).includes("stalled.test")) {
            return new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(archive.subarray(0, 20));
                signal.addEventListener("abort", () => controller.error(signal.reason));
              },
            }));
          }
          return new Response(archive);
        },
      });
      assert.equal(result.mirror, "working.test");
      assert.deepEqual(await fs.readFile(destination), archive);
    }));

  it("does not hold up the batch for a long rate limit, and respects it", () =>
    withDestination(async (destination) => {
      let now = 0;
      let limitedCalls = 0;
      const deps = {
        mirrors: ["https://hourly.test/{id}", "https://lacking.test/{id}"],
        now: () => now,
        wait: async () => assert.fail("an hour is too long to wait"),
        fetch: async (input: unknown) => {
          if (String(input).includes("lacking.test")) return new Response("", { status: 404 });
          limitedCalls++;
          return new Response("", { status: 429, headers: { "retry-after": "3600" } });
        },
      };
      await assert.rejects(downloadFromMirrorToFile(1, destination, {}, deps), /hourly\.test is rate limited, retry in 60 min/);
      now += 10 * 60_000;
      await assert.rejects(downloadFromMirrorToFile(2, destination, {}, deps), /retry in 50 min/);
      assert.equal(limitedCalls, 1);
    }));

  it("does not wait for a mirror that refuses us", () =>
    withDestination(async (destination) => {
      let calls = 0;
      const deps = {
        mirrors: ["https://refusing.test/{id}"],
        wait: async () => assert.fail("a refusal is not a rate limit"),
        fetch: async () => { calls++; return new Response("", { status: 403 }); },
      };
      await assert.rejects(downloadFromMirrorToFile(1, destination, {}, deps), /403/);
      await assert.rejects(downloadFromMirrorToFile(2, destination, {}, deps), /refusing/);
      assert.equal(calls, 1);
    }));
});
