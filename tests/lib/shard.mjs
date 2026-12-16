/**
 * Playwright-equivalent sharding for the custom Node suite runners.
 *
 * Env:
 *   VF_SHARD=1/4          — run shard 1 of 4 (1-based)
 *   VF_SHARD=1 VF_SHARDS=4 — same
 *   VF_PERF_ISOLATE=1     — reserve the last shard for PERF_SECTIONS only;
 *                           other top-level sections spread across 1..N-1
 *
 * Nested section() calls (depth > 0) always run with their parent — sharding
 * applies only to top-level sections so a parent is never half-executed.
 */

/** @param {string | undefined} spec */
export function parseShard(spec = process.env.VF_SHARD) {
  const shardsEnv = process.env.VF_SHARDS;
  if (spec && String(spec).includes("/")) {
    const [a, b] = String(spec).split("/");
    const shard = Number(a);
    const shards = Number(b);
    if (Number.isFinite(shard) && Number.isFinite(shards) && shard >= 1 && shards >= 1) {
      return { shard, shards };
    }
  }
  const shard = Number(spec || 1);
  const shards = Number(shardsEnv || 1);
  if (!Number.isFinite(shard) || !Number.isFinite(shards) || shard < 1 || shards < 1) {
    return { shard: 1, shards: 1 };
  }
  return { shard, shards };
}

/**
 * @param {object} opts
 * @param {(name: string, ok: boolean, detail?: string) => void} opts.check
 * @param {string} [opts.logPrefix]
 * @param {Set<string> | string[]} [opts.always]
 * @param {Set<string> | string[]} [opts.perf]
 * @param {(msg: string) => void} [opts.log]
 */
export function createShardedSection({
  check,
  logPrefix = "suite",
  always = [],
  perf = [],
  log = console.log,
} = {}) {
  const { shard, shards } = parseShard();
  const isolatePerf = process.env.VF_PERF_ISOLATE === "1" && shards > 1;
  const alwaysSet = always instanceof Set ? always : new Set(always);
  const perfSet = perf instanceof Set ? perf : new Set(perf);
  const perfShard = isolatePerf ? shards : 0;
  const nonPerfShards = isolatePerf
    ? Array.from({ length: shards - 1 }, (_, i) => i + 1)
    : Array.from({ length: shards }, (_, i) => i + 1);

  let depth = 0;
  let nonPerfIndex = 0;
  let roundRobinIndex = 0;
  let ran = 0;
  let skipped = 0;

  if (shards > 1) {
    log(
      `[${logPrefix}] shard ${shard}/${shards}` +
        (isolatePerf ? ` (perf isolated on shard ${perfShard})` : ""),
    );
  }

  /**
   * @param {string} name
   * @param {() => Promise<void> | void} fn
   */
  async function section(name, fn) {
    const topLevel = depth === 0;
    if (topLevel && shards > 1 && !alwaysSet.has(name)) {
      let run = true;
      if (isolatePerf) {
        const isPerf = perfSet.has(name);
        if (isPerf) {
          run = shard === perfShard;
        } else if (shard === perfShard) {
          run = false;
        } else {
          const slot = nonPerfShards.indexOf(shard);
          run = slot >= 0 && nonPerfIndex % nonPerfShards.length === slot;
          nonPerfIndex += 1;
        }
      } else {
        run = roundRobinIndex % shards === shard - 1;
        roundRobinIndex += 1;
      }
      if (!run) {
        skipped += 1;
        log(`[${logPrefix} shard ${shard}/${shards}] skip: ${name}`);
        return;
      }
    }

    depth += 1;
    if (topLevel) ran += 1;
    try {
      await fn();
    } catch (err) {
      const msg = String(err?.message || err).split("\n")[0].slice(0, 280);
      check(`SECTION ${name}`, false, msg);
      console.error(`\n[${logPrefix}] section "${name}" aborted: ${msg}\n`);
    } finally {
      depth -= 1;
    }
  }

  function shardSummary() {
    if (shards <= 1) return;
    log(`[${logPrefix}] shard ${shard}/${shards} ran ${ran} top-level section(s), skipped ${skipped}`);
  }

  return { section, shard, shards, shardSummary };
}
