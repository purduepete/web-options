"""Operator-only provisioning of WebOptions application and calendar writer PostgreSQL roles.

Creates `sd_web_options_app` (used by the WebOptions Node backend for reads on all app tables
and writes on caution_symbol, app_setting, symbol_profile, price_bar) and
`sd_web_options_calendar_writer` (used by backend/tools/ingest-calendar.ts), adds loopback-only
SCRAM-SHA-256 `pg_hba.conf` rules, and writes protected `.pgpass` files.

Must run BEFORE Ship.ps1 applies `database/postgres/008_weboptions_app_tables.sql` because
ledger migrations execute under `SET LOCAL ROLE sd_web_options_owner` (non-superuser).

Never called at app startup. Dry-run unless `--confirm` is passed.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import secrets

import psycopg
from psycopg import sql

from .provision import verifier

APP_ROLE = "sd_web_options_app"
CALENDAR_WRITER_ROLE = "sd_web_options_calendar_writer"
APP_ROLES = (APP_ROLE, CALENDAR_WRITER_ROLE)
BOM = b"\xef\xbb\xbf"


def hba_rules() -> str:
    allowed = ",".join(APP_ROLES)
    return (
        f"host web_options {allowed} 127.0.0.1/32 scram-sha-256\n"
        f"host web_options {allowed} ::1/128 scram-sha-256\n"
        f"host all {allowed} 0.0.0.0/0 reject\n"
        f"host all {allowed} ::0/0 reject\n"
        f"host replication {allowed} 0.0.0.0/0 reject\n"
        f"host replication {allowed} ::0/0 reject\n"
        f"local all {allowed} reject\n"
    )


def with_rules(original: bytes) -> bytes:
    body = original[len(BOM) :] if original.startswith(BOM) else original
    prefix = BOM if original.startswith(BOM) else b""
    return prefix + hba_rules().encode("ascii") + body


def provision(admin_passfile: str, app_passfile: str, calendar_passfile: str, confirm: bool) -> None:
    targets = {
        APP_ROLE: Path(app_passfile),
        CALENDAR_WRITER_ROLE: Path(calendar_passfile),
    }
    with psycopg.connect(
        host="127.0.0.1",
        dbname="web_options",
        user="postgres",
        passfile=admin_passfile,
        autocommit=True,
        connect_timeout=10,
    ) as admin:
        if admin.execute("SHOW log_statement").fetchone()[0] != "none":
            raise ValueError("statement logging must be disabled before provisioning")
        if admin.execute("SHOW log_min_duration_statement").fetchone()[0] != "-1":
            raise ValueError("duration statement logging must be disabled")
        existing = admin.execute(
            "SELECT rolname FROM pg_roles WHERE rolname = ANY(%s)", (list(APP_ROLES),)
        ).fetchall()
        if existing:
            raise ValueError("one or more app roles already exist; inspect before retrying")
        for role, path in targets.items():
            if path.exists():
                raise ValueError(f"retained credential file already exists for {role}; do not replace it")
        hba = Path(admin.execute("SHOW hba_file").fetchone()[0])
        original = hba.read_bytes()
        if any(role.encode("ascii") in original for role in APP_ROLES):
            raise ValueError("retained app role HBA rules exist; inspect before retrying")
        backup = hba.with_name("pg_hba.conf.before-web-options-app-roles")
        if backup.exists():
            raise ValueError("retained HBA backup exists; inspect before retrying")

        print(f"Target: loopback PostgreSQL / web_options; roles: {', '.join(APP_ROLES)}")
        if not confirm:
            print("Dry run: no files or database objects changed")
            return

        with backup.open("xb") as output:
            output.write(original)
        hba.write_bytes(with_rules(original))
        if admin.execute("SELECT error FROM pg_hba_file_rules WHERE error IS NOT NULL").fetchall():
            hba.write_bytes(original)
            raise ValueError("HBA parse failed; original restored")
        if not admin.execute("SELECT pg_reload_conf()").fetchone()[0]:
            raise ValueError("HBA reload failed; inspect retained files")

        with admin.transaction():
            for role in APP_ROLES:
                ident = sql.Identifier(role)
                admin.execute(
                    sql.SQL(
                        "CREATE ROLE {} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION"
                    ).format(ident)
                )
                admin.execute(sql.SQL("ALTER ROLE {} SET TimeZone = 'UTC'").format(ident))
            admin.execute(
                sql.SQL("GRANT CONNECT ON DATABASE web_options TO {}, {}").format(
                    sql.Identifier(APP_ROLE), sql.Identifier(CALENDAR_WRITER_ROLE)
                )
            )
            for role, path in targets.items():
                password = secrets.token_urlsafe(40)
                with path.open("x", encoding="utf-8", newline="\n") as output:
                    output.write(f"127.0.0.1:5432:web_options:{role}:{password}\n")
                admin.execute(
                    sql.SQL("ALTER ROLE {} PASSWORD {}").format(
                        sql.Identifier(role), sql.Literal(verifier(password))
                    )
                )
        print("Provisioned sd_web_options_app and sd_web_options_calendar_writer with loopback HBA rules.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--admin-passfile", required=True)
    parser.add_argument("--app-passfile", required=True)
    parser.add_argument("--calendar-passfile", required=True)
    parser.add_argument("--confirm", action="store_true")
    args = parser.parse_args()
    try:
        provision(args.admin_passfile, args.app_passfile, args.calendar_passfile, args.confirm)
    except Exception as error:
        raise SystemExit(
            f"app role provisioning failed: {type(error).__name__}; inspect retained objects"
        ) from None
