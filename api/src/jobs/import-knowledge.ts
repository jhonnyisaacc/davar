import { createDb } from "../db/client.js";
import { loadConfig } from "../lib/config.js";
import { importKnowledge, readShaulCheckout } from "../services/knowledge/corpus.js";

function git(dir: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-C", dir, ...args]);
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${result.stderr.toString().trim()}`);
	return result.stdout.toString().trim();
}

const dir = process.env.SHAUL_DIR;
if (!dir) throw new Error("SHAUL_DIR is required");
const dirty = git(dir, "status", "--porcelain");
if (dirty) throw new Error(`SHAUL_DIR has uncommitted changes, commit or discard them first:\n${dirty}`);
const revision = git(dir, "rev-parse", "HEAD");
const snapshot = await readShaulCheckout(dir);

const config = loadConfig();
const { sql, db } = createDb(config.databaseUrl, config.poolSize);
try {
	const outcome = await importKnowledge(db, snapshot, { apply: process.env.APPLY === "1", revision });
	console.log(JSON.stringify({ revision, ...outcome }, null, 2));
} finally {
	await sql.end();
}
