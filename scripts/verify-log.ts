// Verify the hash chain of a TradeGuard JSONL decision log.  npx tsx scripts/verify-log.ts [path]
import { homedir } from 'node:os';
import { join } from 'node:path';
import { JsonlStore } from '../src/node/jsonl-store.js';
import { verifyChain } from '../src/core/store.js';

const path = process.argv[2] || process.env.TRADEGUARD_LOG || join(homedir(), '.tradeguard', 'decisions.jsonl');
const log = await new JsonlStore(path).all();
const bad = await verifyChain(log);
if (bad < 0) console.log(`OK: ${log.length} decisions, chain intact. Last hash ${log.at(-1)?.hash ?? '(empty)'}`);
else {
  console.log(`BROKEN at line ${bad + 1} (${log[bad].id}): the record was edited, removed or inserted.`);
  process.exit(1);
}
