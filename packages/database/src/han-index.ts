import type Database from "better-sqlite3";

/** Adjacent Han pairs are independent terms. Punctuation and field boundaries break runs. */
export function hanPairs(text: string): string[] {
  const pairs = new Set<string>();
  for (const [run] of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    let previous = "";
    for (const char of run) {
      if (previous) pairs.add(previous + char);
      previous = char;
    }
  }
  return [...pairs];
}

export function registerHanTokenizer(sqlite: Database.Database) {
  sqlite.function("ygdria_han_pairs", { deterministic: true }, (title, body) =>
    hanPairs(`${title} ${body}`).join(" "),
  );
}

/** Called inside the migration or index rebuild transaction. */
export function rebuildHanIndex(sqlite: Database.Database) {
  sqlite.exec(`
    INSERT INTO notes_han(notes_han) VALUES ('delete-all');
    INSERT INTO notes_han(rowid,pairs)
      SELECT rowid,ygdria_han_pairs(title,plain_text) FROM notes
      WHERE deleted_at IS NULL AND is_protected=0;
  `);
}

export function installHanIndex(sqlite: Database.Database) {
  sqlite.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS notes_han USING fts5(
      pairs, content='', contentless_delete=1, detail=none, tokenize='ascii'
    );
    CREATE TRIGGER IF NOT EXISTS notes_han_insert AFTER INSERT ON notes
    WHEN NEW.is_protected=0 AND NEW.deleted_at IS NULL
    BEGIN
      INSERT INTO notes_han(rowid,pairs) VALUES (NEW.rowid,ygdria_han_pairs(NEW.title,NEW.plain_text));
    END;
    CREATE TRIGGER IF NOT EXISTS notes_han_update
    AFTER UPDATE OF title,plain_text,deleted_at,is_protected ON notes
    WHEN OLD.title IS NOT NEW.title OR OLD.plain_text IS NOT NEW.plain_text
      OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.is_protected IS NOT NEW.is_protected
    BEGIN
      DELETE FROM notes_han WHERE rowid=OLD.rowid;
      INSERT INTO notes_han(rowid,pairs)
        SELECT NEW.rowid,ygdria_han_pairs(NEW.title,NEW.plain_text)
        WHERE NEW.is_protected=0 AND NEW.deleted_at IS NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS notes_han_delete AFTER DELETE ON notes
    BEGIN
      DELETE FROM notes_han WHERE rowid=OLD.rowid;
    END;
  `);
  rebuildHanIndex(sqlite);
}
