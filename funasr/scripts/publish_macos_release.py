#!/usr/bin/env python3
"""Publish one verified macOS runtime release without requiring GitHub CLI."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, NoReturn, Sequence


API_VERSION = "2022-11-28"
USER_AGENT = "catalyst-funasr-release"


class PublishError(RuntimeError):
    def __init__(self, message: str, *, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class GitHubApi:
    def __init__(self, token: str, api_base: str) -> None:
        self._token = token
        self._api_base = api_base.rstrip("/")

    def api_url(self, path: str) -> str:
        return f"{self._api_base}/{path.lstrip('/')}"

    def request_json(
        self,
        method: str,
        url: str,
        *,
        payload: dict[str, Any] | None = None,
        data: bytes | None = None,
        content_type: str = "application/vnd.github+json",
        expected: Sequence[int] = (200,),
    ) -> dict[str, Any]:
        if payload is not None and data is not None:
            raise PublishError("request cannot contain both JSON and binary data")
        body = json.dumps(payload).encode("utf-8") if payload is not None else data
        headers = {
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {self._token}",
            "User-Agent": USER_AGENT,
            "X-GitHub-Api-Version": API_VERSION,
        }
        if body is not None:
            headers["Content-Type"] = content_type
            headers["Content-Length"] = str(len(body))
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                response_body = response.read()
                if response.status not in expected:
                    raise PublishError(
                        f"GitHub API returned unexpected HTTP {response.status}",
                        status=response.status,
                    )
        except urllib.error.HTTPError as error:
            response_body = error.read(8192)
            message = _api_error_message(response_body)
            raise PublishError(
                f"GitHub API {method} failed with HTTP {error.code}: {message}",
                status=error.code,
            ) from error
        except urllib.error.URLError as error:
            raise PublishError(f"GitHub API {method} request failed: {error.reason}") from error

        if not response_body:
            return {}
        try:
            value = json.loads(response_body)
        except json.JSONDecodeError as error:
            raise PublishError("GitHub API returned invalid JSON") from error
        if not isinstance(value, dict):
            raise PublishError("GitHub API returned a non-object JSON response")
        return value

    def delete(self, url: str, *, allow_missing: bool = False) -> None:
        request = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {self._token}",
                "User-Agent": USER_AGENT,
                "X-GitHub-Api-Version": API_VERSION,
            },
            method="DELETE",
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                response.read()
                if response.status != 204:
                    raise PublishError(
                        f"GitHub API DELETE returned unexpected HTTP {response.status}",
                        status=response.status,
                    )
        except urllib.error.HTTPError as error:
            error.read(8192)
            if allow_missing and error.code == 404:
                return
            raise PublishError(
                f"GitHub API DELETE failed with HTTP {error.code}", status=error.code
            ) from error

    def upload_file(self, url: str, path: Path) -> dict[str, Any]:
        class FileChunks:
            def __iter__(self) -> Any:
                with path.open("rb") as handle:
                    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                        yield chunk

        request = urllib.request.Request(
            url,
            data=FileChunks(),  # type: ignore[arg-type]
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {self._token}",
                "Content-Length": str(path.stat().st_size),
                "Content-Type": "application/octet-stream",
                "User-Agent": USER_AGENT,
                "X-GitHub-Api-Version": API_VERSION,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                response_body = response.read()
                if response.status != 201:
                    raise PublishError(
                        f"GitHub asset upload returned unexpected HTTP {response.status}",
                        status=response.status,
                    )
        except urllib.error.HTTPError as error:
            response_body = error.read(8192)
            message = _api_error_message(response_body)
            raise PublishError(
                f"GitHub asset upload failed with HTTP {error.code}: {message}",
                status=error.code,
            ) from error
        except urllib.error.URLError as error:
            raise PublishError(f"GitHub asset upload failed: {error.reason}") from error
        try:
            value = json.loads(response_body)
        except json.JSONDecodeError as error:
            raise PublishError("GitHub asset upload returned invalid JSON") from error
        if not isinstance(value, dict):
            raise PublishError("GitHub asset upload returned a non-object response")
        return value


def _api_error_message(body: bytes) -> str:
    try:
        value = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return "request rejected"
    if isinstance(value, dict) and isinstance(value.get("message"), str):
        return value["message"][:500]
    return "request rejected"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _require_new_ref(api: GitHubApi, repository: str, tag: str) -> None:
    encoded_tag = urllib.parse.quote(tag, safe="")
    checks = (
        (f"repos/{repository}/releases/tags/{encoded_tag}", "release"),
        (f"repos/{repository}/git/ref/tags/{encoded_tag}", "release tag"),
    )
    for path, label in checks:
        try:
            api.request_json("GET", api.api_url(path))
        except PublishError as error:
            if error.status == 404:
                continue
            raise
        raise PublishError(f"{label} already exists: {tag}")


def _verify_draft(
    release: dict[str, Any],
    *,
    tag: str,
    commit: str,
    assets: Sequence[Path],
) -> None:
    if (
        release.get("tag_name") != tag
        or release.get("target_commitish") != commit
        or release.get("draft") is not True
        or release.get("prerelease") is not True
    ):
        raise PublishError("draft release identity is invalid")

    remote_assets = release.get("assets")
    if not isinstance(remote_assets, list):
        raise PublishError("draft release assets are invalid")
    by_name = {
        asset.get("name"): asset
        for asset in remote_assets
        if isinstance(asset, dict) and isinstance(asset.get("name"), str)
    }
    expected_names = {asset.name for asset in assets}
    if set(by_name) != expected_names or len(remote_assets) != len(expected_names):
        raise PublishError("draft release asset set is invalid")
    for local in assets:
        remote = by_name[local.name]
        if remote.get("size") != local.stat().st_size:
            raise PublishError(f"release asset length mismatch: {local.name}")
        expected_digest = f"sha256:{_sha256(local)}"
        if remote.get("digest") != expected_digest:
            raise PublishError(f"release asset digest mismatch: {local.name}")


def _upload_url(template: str, asset_name: str) -> str:
    base = template.split("{", 1)[0]
    separator = "&" if "?" in base else "?"
    return f"{base}{separator}{urllib.parse.urlencode({'name': asset_name})}"


def publish(
    *,
    repository: str,
    tag: str,
    commit: str,
    archive: Path,
    manifest: Path,
    token: str,
    api_base: str,
) -> str:
    if repository.count("/") != 1 or any(not part for part in repository.split("/")):
        raise PublishError("repository must be in owner/name form")
    assets = (archive, manifest)
    if len({asset.name for asset in assets}) != 2:
        raise PublishError("release assets must have distinct file names")
    for asset in assets:
        if not asset.is_file() or asset.is_symlink():
            raise PublishError(f"release asset is missing or unsafe: {asset}")

    api = GitHubApi(token, api_base)
    _require_new_ref(api, repository, tag)
    release_id: int | None = None
    encoded_tag = urllib.parse.quote(tag, safe="")
    try:
        release = api.request_json(
            "POST",
            api.api_url(f"repos/{repository}/releases"),
            payload={
                "tag_name": tag,
                "target_commitish": commit,
                "name": f"FunASR Runtime {tag.removeprefix('v')}",
                "body": (
                    "Immutable signed macOS arm64 FunASR Runtime "
                    f"{tag.removeprefix('v')}."
                ),
                "draft": True,
                "prerelease": True,
            },
            expected=(201,),
        )
        if not isinstance(release.get("id"), int) or not isinstance(
            release.get("upload_url"), str
        ):
            raise PublishError("created release response is incomplete")
        release_id = release["id"]
        upload_template = release["upload_url"]
        for asset in assets:
            api.upload_file(_upload_url(upload_template, asset.name), asset)

        release_url = api.api_url(f"repos/{repository}/releases/{release_id}")
        last_error: PublishError | None = None
        for attempt in range(12):
            draft = api.request_json("GET", release_url)
            try:
                _verify_draft(draft, tag=tag, commit=commit, assets=assets)
                break
            except PublishError as error:
                last_error = error
                if "digest mismatch" not in str(error) or attempt == 11:
                    raise
                time.sleep(1)
        else:  # pragma: no cover - loop always breaks or raises
            raise last_error or PublishError("draft release verification failed")

        published = api.request_json(
            "PATCH",
            release_url,
            payload={"draft": False, "prerelease": True},
        )
        if (
            published.get("tag_name") != tag
            or published.get("target_commitish") != commit
            or published.get("draft") is not False
            or published.get("prerelease") is not True
        ):
            raise PublishError("published release identity is invalid")
        html_url = published.get("html_url")
        return html_url if isinstance(html_url, str) else release_url
    except Exception:
        if release_id is not None:
            try:
                api.delete(
                    api.api_url(f"repos/{repository}/releases/{release_id}"),
                    allow_missing=True,
                )
            except Exception:
                pass
            try:
                api.delete(
                    api.api_url(f"repos/{repository}/git/refs/tags/{encoded_tag}"),
                    allow_missing=True,
                )
            except Exception:
                pass
        raise


def _fail(message: str) -> NoReturn:
    print(f"release publishing failed: {message}", file=sys.stderr)
    raise SystemExit(1)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repository", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument(
        "--api-base", default="https://api.github.com", help=argparse.SUPPRESS
    )
    args = parser.parse_args(argv)
    token = os.environ.get("GITHUB_TOKEN", "")
    if not token:
        _fail("GITHUB_TOKEN is required")
    try:
        url = publish(
            repository=args.repository,
            tag=args.tag,
            commit=args.commit,
            archive=args.archive,
            manifest=args.manifest,
            token=token,
            api_base=args.api_base,
        )
    except PublishError as error:
        _fail(str(error))
    print(f"published verified release: {url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
