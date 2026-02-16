const fs = require("fs");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();

const CONFIG_PATH = process.argv[2];

if (!CONFIG_PATH) {
  console.error("Usage: node index.js path/to/config.json");
  process.exit(1);
}

function loadConfig(configPath) {
  const raw = fs.readFileSync(configPath, "utf8");
  const config = JSON.parse(raw);

  const searchPath = config.searchPath || config.path;
  const databasePath = config.databasePath || config.database;
  const extensions = Array.isArray(config.extensions) ? config.extensions : [];
  const mode = (config.mode || "create").toLowerCase();

  if (!searchPath) {
    throw new Error("Config missing 'searchPath' (or 'path').");
  }
  if (!databasePath) {
    throw new Error("Config missing 'databasePath' (or 'database').");
  }
  if (extensions.length === 0) {
    throw new Error("Config 'extensions' must be a non-empty array.");
  }
  if (mode !== "create" && mode !== "update") {
    throw new Error("Config 'mode' must be 'create' or 'update'.");
  }

  return {
    searchPath,
    databasePath,
    extensions,
    mode,
  };
}

function normalizeExtensions(extensions) {
  return new Set(
    extensions.map((ext) => {
      const trimmed = ext.trim();
      if (!trimmed) {
        return "";
      }
      return trimmed.startsWith(".") ? trimmed.toLowerCase() : `.${trimmed.toLowerCase()}`;
    })
  );
}

function openDatabase(databasePath) {
  return new sqlite3.Database(databasePath);
}

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) {
        reject(err);
        return;
      }
      resolve(this);
    });
  });
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(row);
    });
  });
}

async function ensureTable(db) {
  await run(
    db,
    "CREATE TABLE IF NOT EXISTS files (filename TEXT PRIMARY KEY, mtime INTEGER NOT NULL, size INTEGER NOT NULL, content TEXT NOT NULL)"
  );
}

async function processDirectory(rootPath, extensionsSet, onFile) {
  const entries = await fs.promises.readdir(rootPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootPath, entry.name);
    if (entry.isDirectory()) {
      await processDirectory(fullPath, extensionsSet, onFile);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (!extensionsSet.has(ext)) {
      continue;
    }
    await onFile(fullPath);
  }
}

async function main() {
  const config = loadConfig(CONFIG_PATH);
  const absoluteSearchPath = path.resolve(config.searchPath);
  const absoluteDatabasePath = path.resolve(config.databasePath);

  const searchStat = await fs.promises.stat(absoluteSearchPath).catch(() => null);
  if (!searchStat || !searchStat.isDirectory()) {
    throw new Error(`Search path is not a directory: ${absoluteSearchPath}`);
  }

  const dbExists = fs.existsSync(absoluteDatabasePath);
  if (dbExists && config.mode !== "update") {
    throw new Error("Database exists; run in 'update' mode to modify it.");
  }

  const extensionsSet = normalizeExtensions(config.extensions);
  extensionsSet.delete("");

  const db = openDatabase(absoluteDatabasePath);
  await ensureTable(db);

  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  await run(db, "BEGIN TRANSACTION");

  try {
    await processDirectory(absoluteSearchPath, extensionsSet, async (fullPath) => {
      const stat = await fs.promises.stat(fullPath);
      const content = await fs.promises.readFile(fullPath, "utf8");
      const relativePath = path.relative(absoluteSearchPath, fullPath);
      const mtime = Math.floor(stat.mtimeMs);
      const size = stat.size;

      if (config.mode === "update") {
        const existing = await get(db, "SELECT mtime, size FROM files WHERE filename = ?", [
          relativePath,
        ]);
        if (!existing) {
          await run(
            db,
            "INSERT INTO files (filename, mtime, size, content) VALUES (?, ?, ?, ?)",
            [relativePath, mtime, size, content]
          );
          inserted += 1;
          return;
        }
        if (existing.mtime !== mtime || existing.size !== size) {
          await run(
            db,
            "UPDATE files SET mtime = ?, size = ?, content = ? WHERE filename = ?",
            [mtime, size, content, relativePath]
          );
          updated += 1;
          return;
        }
        skipped += 1;
        return;
      }

      await run(
        db,
        "INSERT INTO files (filename, mtime, size, content) VALUES (?, ?, ?, ?)",
        [relativePath, mtime, size, content]
      );
      inserted += 1;
    });

    await run(db, "COMMIT");
  } catch (err) {
    await run(db, "ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    db.close();
  }

  console.log(
    `Done. inserted=${inserted}, updated=${updated}, skipped=${skipped}, mode=${config.mode}`
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
