/**
 * Unit tests for tests/lib/shard.mjs (CI section sharding).
 * Run: node scripts/test-shard.mjs
 */
import { createShardedSection, parseShard } from "../tests/lib/shard.mjs";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL", msg);
  } else {
    console.log("PASS", msg);
  }
}

assert(parseShard("2/5").shard === 2 && parseShard("2/5").shards === 5, "parse 2/5");
assert(parseShard(undefined).shard === 1 && parseShard(undefined).shards === 1, "default 1/1");

async function collect(shard, shards, { isolate = false, perf = [], names }) {
  process.env.VF_SHARD = String(shard);
  process.env.VF_SHARDS = String(shards);
  process.env.VF_PERF_ISOLATE = isolate ? "1" : "0";
  const ran = [];
  const { section } = createShardedSection({
    check: () => {},
    always: ["ensureBuild"],
    perf,
    log: () => {},
  });
  await section("ensureBuild", async () => {
    ran.push("ensureBuild");
  });
  for (const name of names) {
    await section(name, async () => {
      ran.push(name);
      // nested must always run with parent
      await section(`${name}::nested`, async () => {
        ran.push(`${name}::nested`);
      });
    });
  }
  return ran;
}

const names = ["a", "b", "c", "d", "perf-x", "e"];
const perf = ["perf-x"];

const s1 = await collect(1, 3, { isolate: true, perf, names });
const s2 = await collect(2, 3, { isolate: true, perf, names });
const s3 = await collect(3, 3, { isolate: true, perf, names });

assert(s1.includes("ensureBuild") && s2.includes("ensureBuild") && s3.includes("ensureBuild"), "always on all shards");
assert(s3.includes("perf-x") && s3.includes("perf-x::nested"), "perf on last shard with nested");
assert(!s1.includes("perf-x") && !s2.includes("perf-x"), "perf not on non-perf shards");

const nonPerf = ["a", "b", "c", "d", "e"];
const union = new Set([...s1, ...s2, ...s3]);
for (const n of nonPerf) {
  assert(union.has(n) && union.has(`${n}::nested`), `non-perf ${n} ran somewhere with nested`);
  const owners = [s1, s2, s3].filter((s) => s.includes(n));
  assert(owners.length === 1, `non-perf ${n} ran on exactly one shard`);
}

const r1 = await collect(1, 2, { isolate: false, perf: [], names: ["x", "y", "z", "w"] });
const r2 = await collect(2, 2, { isolate: false, perf: [], names: ["x", "y", "z", "w"] });
assert(r1.filter((n) => ["x", "y", "z", "w"].includes(n)).length === 2, "round-robin shard1 gets 2");
assert(r2.filter((n) => ["x", "y", "z", "w"].includes(n)).length === 2, "round-robin shard2 gets 2");
assert(
  new Set([...r1, ...r2]).has("x") &&
    new Set([...r1, ...r2]).has("y") &&
    new Set([...r1, ...r2]).has("z") &&
    new Set([...r1, ...r2]).has("w"),
  "round-robin covers all",
);

delete process.env.VF_SHARD;
delete process.env.VF_SHARDS;
delete process.env.VF_PERF_ISOLATE;

if (failed) {
  console.error(`\n${failed} shard test(s) failed`);
  process.exit(1);
}
console.log("\nAll shard unit tests passed");
