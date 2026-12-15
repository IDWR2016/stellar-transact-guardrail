// Hash-chained audit log (JSONL). Every ALLOW and DENY decision the agent
// makes is appended as one line; each entry commits to the previous entry's
// hash, so rewriting history breaks the chain. The head hash ("root") is
// anchored on-chain via vault.anchor_audit_root; the replay verifier
// recomputes the chain from genesis and compares its head to the on-chain
// root — a mismatch means the log was tampered with or truncated.
//
//   node scripts/audit-log.mjs verify [path]   # recompute chain, print root
//   node scripts/audit-log.mjs replay [path]   # print entries in order
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';

export const AUDIT_PATH = new URL('../evidence/audit-log.jsonl', import.meta.url).pathname;
export const GENESIS = '0'.repeat(64);

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function entryHash(entry) {
  const { hash, ...unsigned } = entry;
  return createHash('sha256').update(entry.prev + canonical(unsigned)).digest('hex');
}

export function readAuditLog(path = AUDIT_PATH) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Append one decision. Returns the entry (with its hash = new root). */
export function appendAudit(kind, decision, detail, path = AUDIT_PATH) {
  const entries = readAuditLog(path);
  const prev = entries.length ? entries[entries.length - 1].hash : GENESIS;
  const entry = {
    seq: entries.length,
    ts: new Date().toISOString(),
    kind, // e.g. 'mpp-spend', 'soroswap-rebalance', 'x402-earn'
    decision, // 'ALLOW' | 'DENY'
    detail,
    prev,
  };
  entry.hash = entryHash(entry);
  mkdirSync(new URL('../evidence/', import.meta.url).pathname, { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
  return entry;
}

/** Replay: recompute every hash and link from genesis. */
export function verifyAuditLog(path = AUDIT_PATH) {
  const entries = readAuditLog(path);
  const errors = [];
  let prev = GENESIS;
  entries.forEach((entry, i) => {
    if (entry.seq !== i) errors.push(`seq gap at ${i}: got ${entry.seq}`);
    if (entry.prev !== prev) errors.push(`broken link at seq ${i}`);
    if (entryHash(entry) !== entry.hash) errors.push(`hash mismatch at seq ${i} (tampered?)`);
    prev = entry.hash;
  });
  return { ok: errors.length === 0, count: entries.length, root: prev, errors, entries };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, path] = process.argv.slice(2);
  const result = verifyAuditLog(path ?? AUDIT_PATH);
  if (cmd === 'replay') {
    for (const e of result.entries) {
      console.log(`#${e.seq} ${e.ts} ${e.decision} ${e.kind} ${JSON.stringify(e.detail)}`);
    }
  }
  console.log(`${result.ok ? 'PASS' : 'FAIL'} audit chain: ${result.count} entries, root ${result.root}`);
  for (const err of result.errors) console.log(`  ERROR ${err}`);
  process.exit(result.ok ? 0 : 1);
}
