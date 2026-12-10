import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPgStores, ownerUserId } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import type {
  EpisodeRecord,
  KnowledgeEntry,
  PersonaFact,
  PersonaPreference,
  SkillRecord,
} from "../src/model/types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

export interface CliIo {
  log: (line: string) => void;
  error: (line: string) => void;
}

function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r")
      : inner;
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = normalized.slice(0, eqIdx).trim();
    const val = parseEnvValue(normalized.slice(eqIdx + 1));
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function parseFlag(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flag}=`)) {
      return args[i].slice(flag.length + 1);
    }
  }
  return undefined;
}

function formatKnowledgeLine(entry: KnowledgeEntry): string {
  const site = entry.site ?? "*";
  return `${entry.id}  [${entry.type}]  site=${site}  conf=${entry.confidence.toFixed(2)}  used=${entry.timesUsed}  helped=${entry.timesHelped}  failed=${entry.timesFailed}  | ${entry.text}`;
}

function formatSkillLine(skill: SkillRecord): string {
  return `${skill.id}  [skill]  site=${skill.site}  conf=${skill.confidence.toFixed(2)}  used=${skill.timesUsed}  helped=${skill.timesHelped}  steps=${skill.steps.length}  | ${skill.name}: ${skill.goalPattern}`;
}

function formatEpisodeLine(ep: EpisodeRecord): string {
  const goalOrChannel = ep.goal ?? ep.channel;
  return `${ep.id}  [${ep.kind}]  channel=${ep.channel}  status=${ep.status ?? "-"}  | ${goalOrChannel}: ${ep.summary.slice(0, 120)}`;
}

function formatFactLine(fact: PersonaFact): string {
  return `${fact.key} = ${fact.value}  (source=${fact.source}, updated=${fact.updatedAt})`;
}

function formatPreferenceLine(pref: PersonaPreference): string {
  const site = pref.site ?? "*";
  return `${pref.id}  [${pref.category}]  site=${site}  conf=${pref.confidence.toFixed(2)}  obs=${pref.observationCount}  active=${pref.active}  | ${pref.preference}`;
}

function printUsage(io: CliIo): void {
  io.log(
    [
      "Usage: npm run memory -- <command> [args]",
      "",
      "Commands:",
      "  list [--kind knowledge|skills|episodes|all]  List stored memory entries",
      "  inspect <id>                                 Inspect a knowledge entry, skill, episode, or persona item",
      "  delete <id>                                  Deactivate a knowledge entry or delete a persona preference/fact",
      "  history <id>                                 Show knowledge_history audit trail for an entry",
      "  rollback <historyId> [--reason <text>]       Roll back a knowledge entry to a history snapshot",
      "  persona                                      Show stated persona facts and learned preferences",
      "  stats                                        Show summary memory statistics",
    ].join("\n")
  );
}

/**
 * Executes a `memory-tool` CLI subcommand against the given `Store`.
 * Returns a process exit code (`0` on success, `1` on error/not found).
 */
export async function runMemoryCli(
  store: Store,
  argv: readonly string[],
  io: CliIo = { log: console.log, error: console.error }
): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printUsage(io);
    return 0;
  }

  switch (command) {
    case "list": {
      const kind = (parseFlag(rest, "--kind") ?? "all").toLowerCase();
      if (kind === "all" || kind === "knowledge") {
        const entries = await store.knowledge.listActive();
        io.log(`Knowledge entries (${entries.length}):`);
        for (const entry of entries) {
          io.log(`  ${formatKnowledgeLine(entry)}`);
        }
      }
      if (kind === "all" || kind === "skills") {
        const skills = await store.skills.listActive();
        io.log(`Skills (${skills.length}):`);
        for (const skill of skills) {
          io.log(`  ${formatSkillLine(skill)}`);
        }
      }
      if (kind === "all" || kind === "episodes") {
        const episodes = await store.episodes.listRecent(25);
        io.log(`Recent episodes (${episodes.length}):`);
        for (const ep of episodes) {
          io.log(`  ${formatEpisodeLine(ep)}`);
        }
      }
      if (!["all", "knowledge", "skills", "episodes"].includes(kind)) {
        io.error(`Unknown --kind value: ${kind}`);
        return 1;
      }
      return 0;
    }

    case "inspect": {
      const id = rest[0];
      if (!id) {
        io.error("Usage: inspect <id>");
        return 1;
      }

      const knowledge = await store.knowledge.get(id);
      if (knowledge) {
        const history = await store.knowledge.getHistory(id);
        io.log(JSON.stringify({ kind: "knowledge", entry: knowledge, historyCount: history.length }, null, 2));
        return 0;
      }

      const skill = await store.skills.get(id);
      if (skill) {
        io.log(JSON.stringify({ kind: "skill", skill }, null, 2));
        return 0;
      }

      const episode = await store.episodes.get(id);
      if (episode) {
        io.log(JSON.stringify({ kind: "episode", episode }, null, 2));
        return 0;
      }

      const prefs = await store.persona.listPreferences();
      const pref = prefs.find((p) => p.id === id);
      if (pref) {
        io.log(JSON.stringify({ kind: "preference", preference: pref }, null, 2));
        return 0;
      }

      const facts = await store.persona.listFacts();
      const fact = facts.find((f) => f.key === id);
      if (fact) {
        io.log(JSON.stringify({ kind: "persona_fact", fact }, null, 2));
        return 0;
      }

      io.error(`Memory item not found: ${id}`);
      return 1;
    }

    case "delete": {
      const id = rest[0];
      if (!id) {
        io.error("Usage: delete <id>");
        return 1;
      }

      const knowledge = await store.knowledge.get(id);
      if (knowledge) {
        await store.knowledge.update(
          id,
          { active: false },
          "Deleted via memory-tool CLI",
          "owner"
        );
        io.log(`Deactivated knowledge entry ${id}.`);
        return 0;
      }

      if (await store.persona.deletePreference(id)) {
        io.log(`Deleted persona preference ${id}.`);
        return 0;
      }

      if (await store.persona.deleteFact(id)) {
        io.log(`Deleted persona fact "${id}".`);
        return 0;
      }

      io.error(`Deletable memory entry not found: ${id}`);
      return 1;
    }

    case "history": {
      const id = rest[0];
      if (!id) {
        io.error("Usage: history <id>");
        return 1;
      }
      const [entry, history] = await Promise.all([
        store.knowledge.get(id),
        store.knowledge.getHistory(id),
      ]);
      if (!entry && history.length === 0) {
        io.error(`Knowledge entry not found: ${id}`);
        return 1;
      }
      io.log(`History for ${id} (${history.length} record(s)):`);
      for (const h of history) {
        io.log(
          JSON.stringify(
            {
              id: h.id,
              action: h.action,
              proposedBy: h.proposedBy,
              reason: h.reason,
              taskId: h.taskId,
              createdAt: h.createdAt,
              previousSnapshot: h.previousSnapshot,
              newSnapshot: h.newSnapshot,
            },
            null,
            2
          )
        );
      }
      return 0;
    }

    case "rollback": {
      const historyId = rest[0];
      if (!historyId) {
        io.error("Usage: rollback <historyId> [--reason <text>]");
        return 1;
      }
      const reason = parseFlag(rest.slice(1), "--reason");
      const rolledBack = await store.knowledge.rollback(historyId, reason);
      if (!rolledBack) {
        io.error(`History record not found: ${historyId}`);
        return 1;
      }
      io.log(
        `Rolled back entry ${rolledBack.id} (active=${rolledBack.active}, conf=${rolledBack.confidence.toFixed(2)}): ${rolledBack.text}`
      );
      return 0;
    }

    case "persona": {
      const [facts, prefs] = await Promise.all([
        store.persona.listFacts(),
        store.persona.listPreferences(),
      ]);
      io.log(`Stated facts (${facts.length}):`);
      for (const f of facts) {
        io.log(`  ${formatFactLine(f)}`);
      }
      io.log(`Learned preferences (${prefs.length}):`);
      for (const p of prefs) {
        io.log(`  ${formatPreferenceLine(p)}`);
      }
      return 0;
    }

    case "stats": {
      const [knowledge, skills, episodes, facts, prefs] = await Promise.all([
        store.knowledge.listActive(),
        store.skills.listActive(),
        store.episodes.listRecent(1000),
        store.persona.listFacts(),
        store.persona.listPreferences(),
      ]);

      const byType = {
        rule: knowledge.filter((k) => k.type === "rule").length,
        pitfall: knowledge.filter((k) => k.type === "pitfall").length,
        site_fact: knowledge.filter((k) => k.type === "site_fact").length,
      };
      const avgKnowledgeConf =
        knowledge.length > 0
          ? knowledge.reduce((s, k) => s + k.confidence, 0) / knowledge.length
          : 0;
      const totalRetrieved = knowledge.reduce((s, k) => s + k.timesRetrieved, 0);
      const totalUsed = knowledge.reduce((s, k) => s + k.timesUsed, 0);
      const totalHelped = knowledge.reduce((s, k) => s + k.timesHelped, 0);
      const totalFailed = knowledge.reduce((s, k) => s + k.timesFailed, 0);

      const taskEpisodes = episodes.filter((e) => e.kind === "task").length;
      const convEpisodes = episodes.filter(
        (e) => e.kind === "conversation"
      ).length;

      io.log(
        JSON.stringify(
          {
            knowledge: {
              activeCount: knowledge.length,
              byType,
              avgConfidence: Number(avgKnowledgeConf.toFixed(3)),
              totalRetrieved,
              totalUsed,
              totalHelped,
              totalFailed,
            },
            skills: {
              activeCount: skills.length,
              totalUsed: skills.reduce((s, sk) => s + sk.timesUsed, 0),
              totalHelped: skills.reduce((s, sk) => s + sk.timesHelped, 0),
            },
            episodes: {
              totalRecent: episodes.length,
              taskEpisodes,
              conversationEpisodes: convEpisodes,
            },
            persona: {
              statedFacts: facts.length,
              preferences: prefs.length,
              activePreferences: prefs.filter((p) => p.active).length,
            },
          },
          null,
          2
        )
      );
      return 0;
    }

    default:
      io.error(`Unknown command: ${command}`);
      printUsage(io);
      return 1;
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent(path.resolve(process.cwd(), ".env"));
  loadDotEnvIfPresent(path.resolve(APP_ROOT, ".env"));

  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    printUsage({ log: console.log, error: console.error });
    return;
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("Error: DATABASE_URL environment variable is required.");
    process.exitCode = 1;
    return;
  }

  // The owner's memory, on the superuser connection.
  const stores = createPgStores({ connectionString: databaseUrl, appRole: false });
  try {
    const code = await runMemoryCli(stores.forUser(await ownerUserId(stores.allPool)), args);
    process.exitCode = code;
  } finally {
    await stores.close();
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error(
      "memory-tool failed:",
      err instanceof Error ? err.message : String(err)
    );
    process.exitCode = 1;
  });
}
