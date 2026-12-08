# GremlinOFA Tools

Offline tools for GremlinOFA databases. Point one at a database file and it does its job without a server, a browser, or anyone clicking "Export" like it's 2019.

Works on both kinds of database:

- a **storage-backend** database (`data.db`, the remote storage backend)
- a **server mode** database (`gremlin.db`)

The layout is detected automatically, and the file is opened read-only, so it's safe to run against a live deployment. No footguns here.

> **Workspace note:** this package is an npm workspace of the repo root. Install from the root (`npm install`); there is no lockfile in here.

## Build

```bash
npm run build:tools        # from the repo root
# or
cd tools && npm run build
```

The output is `tools/dist/`:

```
dist/gremlin-tools.js   every tool, bundled and tree-shaken into one file
dist/package.json       no dependencies, just the bin entry
dist/README.md
```

That directory is self-contained. SQLite comes from Node's built-in `node:sqlite`, so there is no `node_modules`, no `npm install` and no native compile on the target. Copy it wherever the database lives and run it.

**Requires Node 22.13 or newer.**

## The key

Everything in the database is encrypted, so every command needs the CEK (the encryption key shown in the app's Data Manager).

Give it nothing and it asks, password-style: you type or paste, nothing shows up on screen, nothing lands in your shell history.

```bash
node gremlin-tools.js list-projects --db data.db
CEK:
```

For scripts, or if you just don't feel like pasting:

```bash
pass show gremlin | gremlin-tools ...   # piped in: the first line of stdin
--cek-file ~/gremlin.cek                # a file holding the key
GREMLINOFA_CEK=... gremlin-tools ...    # environment variable
--cek abc...                            # works, but your shell history will remember it
```

The key is checked against the database before anything is written. For a storage-backend database the key also selects whose data you get: other users' rows are never touched.

## list-projects

Project names are encrypted too, so this is how you find the id:

```bash
node gremlin-tools.js list-projects --db data.db --cek-file ~/gremlin.cek
```

```
proj_abc123   2026-03-01T10:00:00.000Z   42 chats   My Project
```

## export-project

```bash
node gremlin-tools.js export-project \
  --db data.db --cek-file ~/gremlin.cek \
  --project "My Project" --out ./my-project-export
```

`--project` takes an id or an exact project name. `--out` must be empty or not exist yet.

### What you get

```
my-project-export/
  project.json                  the project record, pretty-printed
  chats.jsonl                   one chat per line, oldest first
  minion_chats.jsonl            one minion chat per line
  messages/<chatId>.jsonl       every message of one chat, in order
  messages/<minionChatId>.jsonl same for minion chats
  attachments.jsonl             index: id, messageId, type, mimeType, optional filename, file
  attachments/<messageId>/      the attachments as real files
  files.jsonl                   index of exported files with their timestamps and versions
  files/  or  vfs/              the project's files (see below)
  project.csv                   the importable one
```

The JSON files are decrypted and meant for reading, grepping and feeding to `jq`. That includes whatever secrets the project record holds (a remote VFS password, for one), so treat the folder like the data it is.

`project.csv` is the good old backup CSV, cut down to this one project. Its rows are still encrypted under the original key, so the app's **Data Manager import** takes it as-is: give it the file and the CEK you exported with.

Add `--with-api-definitions` to include the API definitions the project and its chats refer to (API keys and all, encrypted) in the CSV. Left out by default, because the instance you import into usually has its own.

### Files

`--files` picks what happens to the project's files:

| Mode              | Output                       | History           | Use it for                                  |
| ----------------- | ---------------------------- | ----------------- | ------------------------------------------- |
| `plain` (default) | `files/<path>`               | in `project.csv`  | reading the files; importing the CSV        |
| `remote-vfs`      | `vfs/<userId>/<projectId>/…` | on disk, per file | dropping into a VFS server's `DATA_DIR`     |
| `server`          | `vfs/<projectId>/…`          | on disk, per file | dropping into server mode's `VFS_BASE_PATH` |
| `none`            | nothing                      | not exported      | chats only                                  |

In `plain` mode the CSV carries the file rows too (history, deleted files and all), so importing it restores the files into the database. In the other modes the files live on disk instead and the CSV leaves them out.

The two `vfs` modes write the same layout the server uses: the live file, plus a hidden `.<name>.ver/` folder with one file per version and a `meta.json`. Timestamps come from the database, not from the moment you ran the export:

- each version file's mtime is when that version was written
- the live file's mtime is when its current content was written
- `meta.json` keeps the file's creation time and current version number
- directories get their recorded modification time

So after copying it into place, the app's file history shows the real dates. Copy with something that keeps mtimes, like a civilized person:

```bash
cp -a my-project-export/vfs/. /opt/gremlinofa-server/data/vfs/
# or
rsync -a my-project-export/vfs/ server:/opt/gremlinofa-vfs/data/
```

The copy is a plain file drop, so do it into a project folder the server isn't writing to at that moment.

A few things can't make the trip to disk and are reported in the summary instead:

- **Deleted and orphaned files** are left out (a folder has no "deleted" flag). They stay in the CSV in `plain` mode.
- **Dot-prefixed names** are exported, but the filesystem VFS hides them from listings.
- A file or folder named like `.something.ver` collides with a version folder and is skipped in the `vfs` modes.

### Files that aren't in the database

Server mode keeps files on disk by default (`VFS_MODE=filesystem`), and a project with a remote VFS keeps them on that server. Neither is in the database, so tell the tool where they are:

```bash
# server mode: the directory VFS_BASE_PATH points at
node gremlin-tools.js export-project --db gremlin.db --vfs-dir /opt/gremlinofa-server/data/vfs ...

# remote VFS: that server's DATA_DIR
node gremlin-tools.js export-project --db data.db --vfs-dir /opt/gremlinofa-vfs/data ...
```

History and timestamps are read from disk and carried over the same way. Without `--vfs-dir` such a project still exports its chats, with a warning that the files stayed home.

## Development

```bash
cd tools
npm run verify        # prettier + tsc + eslint
npm run test:silent   # vitest
npm run build
```

The tools import code straight from the main app's `src/` (encryption, CSV helpers, the VFS engine) and the build bundles only what they use. Vibe-coded, but the tests build real databases in both layouts and check every timestamp.
