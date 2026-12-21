from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path


@dataclass(frozen=True)
class Config:
    postgres: str
    azure: dict[str, str] | None
    client_secret: str
    refresh_token: str
    enabled: bool
    notification: dict[str, str]
    notification_state_file: str | None = None
    webportfolio_api_url: str | None = None
    discovery_timeout_seconds: int = 15
    local_outcomes_cutover_date: str | None = None


def load_config(path: str) -> Config:
    document = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    required = ("postgres", "client_secret", "refresh_token")
    if any(not document.get(key) for key in required):
        raise ValueError("collector configuration is incomplete")

    api_url = (document.get("webportfolio_api_url") or "").strip() or None
    azure = document.get("azure") or None
    if azure is not None:
        if not all(azure.get(key) for key in ("server", "database", "user", "password")):
            raise ValueError("Azure read-only source configuration is incomplete")
    if not api_url and not azure:
        raise ValueError("collector requires either webportfolio_api_url or azure discovery configuration")

    timeout = int(document.get("discovery_timeout_seconds") or 15)
    if timeout < 1 or timeout > 120:
        raise ValueError("discovery_timeout_seconds must be between 1 and 120")

    cutover = (document.get("local_outcomes_cutover_date") or "").strip() or None

    return Config(
        document["postgres"],
        azure,
        document["client_secret"],
        document["refresh_token"],
        document.get("enabled") is True,
        document.get("notification", {}),
        document.get("notification_state_file")
        or str(Path(path).resolve().parents[2] / "logs" / "collector-outage-notice"),
        webportfolio_api_url=api_url,
        discovery_timeout_seconds=timeout,
        local_outcomes_cutover_date=cutover,
    )
