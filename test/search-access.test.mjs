import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createProvider } from "../lib/provider.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/airbnb-axi.mjs", import.meta.url));

async function isolatedCli(t) {
  const home = await mkdtemp(fileURLToPath(new URL("./.tmp-search-settings-", import.meta.url)));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, ".config", "airbnb-axi");
  await mkdir(dir, { recursive: true });
  const blocker = join(home, "offline.cjs");
  // Record the first URL without ever sending a network request.
  await writeFile(blocker, `
    require("node:https").request = (url) => { process.stderr.write(url.href); throw new Error("offline"); };
    require("node:module").syncBuiltinESMExports();
  `);
  const exec = async (...args) => {
    const { stdout, stderr } = await run(process.execPath, ["--require", blocker, cli, ...args, "--json"], {
      cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, DISABLE_GEOCODING: "true" },
    }).catch((error) => { if (!error.stdout) throw error; return error; });
    return { ...JSON.parse(stdout), requestedUrl: stderr };
  };
  return {
    exec, home,
    configure: (settings) => writeFile(join(dir, "config.json"), JSON.stringify(settings)),
  };
}

test("one local setting covers searches and listing details, with per-request overrides", async (t) => {
  const { exec, configure } = await isolatedCli(t);
  const firstUrl = async (...args) => (await exec(...args)).requestedUrl;
  const robots = "https://www.airbnb.com/robots.txt";
  assert.equal((await exec("doctor")).ignoreRobots, false);
  assert.equal(await firstUrl("search", "Tampere"), robots);
  assert.equal(await firstUrl("listing", "123"), robots);
  await configure({ ignoreRobots: "true" });
  assert.equal(await firstUrl("search", "Tampere"), robots);
  await configure({ ignoreRobots: true });
  assert.equal((await exec("doctor")).ignoreRobots, true);
  assert.equal(new URL(await firstUrl("search", "Tampere")).pathname, "/s/Tampere/homes");
  assert.equal(new URL(await firstUrl("listing", "123")).pathname, "/rooms/123");
  assert.equal(await firstUrl("search", "Tampere", "--respect-robots"), robots);
  assert.equal(await firstUrl("listing", "123", "--respect-robots"), robots);
  assert.equal((await exec("search", "Tampere", "--ignore-robots", "--respect-robots")).error.code, "CONFLICTING_ROBOTS_FLAGS");
});

test("replaying a saved search never consults the live request preference", async (t) => {
  const { exec, configure, home } = await isolatedCli(t);
  await configure({ ignoreRobots: true });
  const payload = { results: { searchResults: [], paginationInfo: {} } };
  const path = join(home, "replay.json");
  await writeFile(path, JSON.stringify(payload));
  const result = await exec("search", "Tampere", "--from-file", path);
  assert.equal(result.kind, "airbnb_search");
  assert.equal(result.requestedInputs.ignoreRobots, undefined);
  assert.equal(result.inputBinding, "unverified");
});

const search = { location: "Tampere, Finland", checkin: "2027-02-08", checkout: "2027-02-12" };
const rules = "User-agent: *\nDisallow: /s/*/*\nDisallow: /s?\nDisallow: /s/*?\n";

test("search respects Airbnb's blocked URL patterns without requesting a disallowed path", async () => {
  const calls = [];
  const provider = createProvider({
    disableGeocoding: true,
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response(rules);
    },
  });
  await assert.rejects(provider.search(search), { code: "ROBOTS_DENIED" });
  assert.deepEqual(calls, ["https://www.airbnb.com/robots.txt"]);
});

test("an explicit search override still stops on access denial, rate limits and challenges", async () => {
  for (const [status, body, code] of [
    [401, "Unauthorized", "ACCESS_DENIED"],
    [403, "Forbidden", "ACCESS_DENIED"],
    [429, "Too many requests", "RATE_LIMITED"],
    [200, "<h1>Verify you are human</h1>", "CHALLENGE_PAGE"],
  ]) {
    const calls = [];
    const provider = createProvider({
      disableGeocoding: true,
      fetchImpl: async (url) => {
        calls.push(url);
        return new Response(body, { status });
      },
    });
    await assert.rejects(provider.search({ ...search, pages: 2, ignoreRobots: true }), { code });
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]).pathname, "/s/Tampere--Finland/homes");
  }
});
