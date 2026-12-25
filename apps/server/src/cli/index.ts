import {
  applyMigrations,
  createDatabase,
  inspectNoteLinks,
  inspectSearchIndex,
  openReadOnly,
  rebuildNoteLinks,
  rebuildSearchIndex,
  verifySchema,
} from "@ygdria/database";

const command = process.argv[2];
if (command === "check-search-index") {
  const sqlite = openReadOnly("ygdria.db");
  try {
    const diagnostics = sqlite.transaction(() => {
      verifySchema(sqlite);
      return { ...inspectSearchIndex(sqlite), links: inspectNoteLinks(sqlite) };
    })();
    console.log(JSON.stringify(diagnostics, null, 2));
    const {
      missingIndexCount,
      deletedNoteIndexCount,
      protectedNoteIndexCount,
      hanIndexMismatchCount,
      danglingIndexCount,
      duplicateNoteIds,
      links,
    } = diagnostics;
    if (
      missingIndexCount ||
      deletedNoteIndexCount ||
      protectedNoteIndexCount ||
      hanIndexMismatchCount ||
      danglingIndexCount ||
      duplicateNoteIds.length ||
      links.missing ||
      links.stale
    )
      process.exitCode = 1;
  } finally {
    sqlite.close();
  }
} else if (command === "migrate" || command === "rebuild-search-index") {
  const { sqlite } = createDatabase();
  try {
    applyMigrations(sqlite);
    if (command === "rebuild-search-index") {
      const result = sqlite.transaction(() => ({
        ...rebuildSearchIndex(sqlite),
        links: rebuildNoteLinks(sqlite),
      }))();
      console.log(JSON.stringify(result, null, 2));
    }
  } finally {
    sqlite.close();
  }
} else {
  throw new Error("Expected migrate, check-search-index or rebuild-search-index");
}
