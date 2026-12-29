"""
Nightly backup of every league database (backup_databases.yml).

Exports each Cloudflare D1 database to a plain .sql file with wrangler,
then proves the file is a real backup by restoring it into a scratch SQLite
database and counting every table's rows. The run fails if an export can't
be restored or a table that must have rows is empty, so a bad backup is
never committed over a good one. The files go to the private
RetirementLeague-backups repo, whose git history keeps every night's copy.

Usage: python tools/backup_databases.py OUT_DIR
"""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORKER_DIR = os.path.join(ROOT, "worker")
NPX = shutil.which("npx.cmd") or shutil.which("npx") or "npx"

# database -> tables that can never be empty in a good backup
DATABASES = {
    "retirement-league-history": ["teams", "matchups", "roster_entries", "draft_picks", "league_settings"],
    "retirement-league-parlay": ["picks"],
    "retirement-league-analytics": ["auth_managers", "site_settings"],
    "retirement-league-app": [],
}


def export(db, path):
    for attempt in range(3):
        if os.path.exists(path):
            os.remove(path)
        result = subprocess.run(
            [NPX, "-y", "wrangler", "d1", "export", db, "--remote", f"--output={path}"],
            cwd=WORKER_DIR, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600,
        )
        if result.returncode == 0 and os.path.exists(path) and os.path.getsize(path) > 0:
            return
        print(f"{db}: export attempt {attempt + 1} failed")
        print((result.stdout + result.stderr).encode("ascii", "replace").decode("ascii")[-800:])
    raise SystemExit(f"{db}: could not export")


def restore_counts(path):
    """Restores the dump into a scratch database; {table: row count}."""
    con = sqlite3.connect(":memory:")
    with open(path, encoding="utf-8") as f:
        con.executescript(f.read())
    tables = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")]
    return {t: con.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in tables}


def main():
    out_dir = os.path.abspath(sys.argv[1])
    os.makedirs(out_dir, exist_ok=True)
    manifest = {"backed_up_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "databases": {}}
    problems = []
    for db, must_have in DATABASES.items():
        tmp = os.path.join(out_dir, db + ".sql.new")
        export(db, tmp)
        try:
            counts = restore_counts(tmp)
        except sqlite3.Error as err:
            problems.append(f"{db}: the export does not restore ({err})")
            os.remove(tmp)
            continue
        empty = [t for t in must_have if not counts.get(t)]
        if empty:
            problems.append(f"{db}: no rows in {', '.join(empty)}")
            os.remove(tmp)
            continue
        os.replace(tmp, os.path.join(out_dir, db + ".sql"))
        manifest["databases"][db] = {"bytes": os.path.getsize(os.path.join(out_dir, db + ".sql")), "rows": counts}
        print(f"{db}: restored, {sum(counts.values())} rows in {len(counts)} tables")
    if problems:
        raise SystemExit("Backup failed, the last good copy was kept:\n  " + "\n  ".join(problems))
    with open(os.path.join(out_dir, "manifest.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")


if __name__ == "__main__":
    main()
