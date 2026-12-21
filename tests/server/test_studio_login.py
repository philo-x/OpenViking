# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Same-origin login against the actual API key plugin and file or MySQL account registry."""

import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio

from openviking.server.app import create_app
from openviking.server.auth.plugins.api_key import ApiKeyAuthPlugin
from openviking.server.config import ServerConfig, StudioLoginConfig, validate_server_config
from openviking.server.routers import content
from openviking.server.store_assembly import build_api_key_manager
from openviking.server.studio_login import COOKIE, PREFIX, RESET, StudioLogin
from tests.server.account_store_fakes import InMemoryAGFS

ORIGIN = "http://127.0.0.1:1933"
ROOT = "root-test-credential-0123456789abcdef"
TARGET = {"account_id": "acme", "user_id": "alice"}
PASSWORD = "123456"  # Exercise the minimum length for both creation and reset.
LOGIN = {**TARGET, "password": PASSWORD}
READ = "/api/v1/content/read?uri=viking://resources/test.txt"


@pytest_asyncio.fixture(params=["file", "mysql"] if os.getenv("OV_TEST_MYSQL") else ["file"])
async def studio(tmp_path, monkeypatch, request, key_storage):
    mysql = request.param == "mysql"
    params = json.loads(os.environ["OV_TEST_MYSQL"]) if mysql else {}
    if mysql and key_storage == "encrypted":
        import base64

        params.update(
            credential_storage="encrypted",
            credential_encryption_key=base64.b64encode(os.urandom(32)).decode(),
        )
    service_name = f"studio-test-{uuid4().hex}"
    config = ServerConfig(
        root_api_key=ROOT,
        account_store={"provider": request.param, "params": params},
        studio_login=StudioLoginConfig(
            enabled=True, origin=ORIGIN, credential_dir="" if mysql else str(tmp_path / "private")
        ),
    )
    validate_server_config(config)
    app = create_app(config)
    manager = build_api_key_manager(
        api_key_hashing_enabled=key_storage == "hash",
        root_key=ROOT,
        viking_fs=SimpleNamespace(agfs=InMemoryAGFS()),
        service_name=service_name,
        account_store_provider=request.param,
        account_store_params=params,
    )
    await manager.load()
    admin = await manager.create_account("acme", "admin")
    key = await manager.register_user("acme", "alice")
    await manager.register_user("acme", "other", "admin")
    await manager.create_account("other", "admin")
    await manager.register_user("other", "alice")
    reader = AsyncMock(return_value="file text")
    monkeypatch.setattr(
        content,
        "get_service",
        lambda: SimpleNamespace(
            fs=SimpleNamespace(read_visible=reader),
            mcps=SimpleNamespace(read_live_context=AsyncMock(return_value=None)),
        ),
    )
    await manager.enable_studio(
        app.state.studio_login.remove_binding, app.state.studio_login.key_cipher
    )
    app.state.api_key_manager = manager
    app.state.auth_plugin = ApiKeyAuthPlugin()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers={"Origin": ORIGIN}
    ) as c:
        yield SimpleNamespace(
            client=c, manager=manager, admin=admin, key=key, app=app, reader=reader
        )
    await manager.close()
    if mysql:
        import pymysql

        with pymysql.connect(
            **{k: params[k] for k in ("host", "port", "user", "password", "database")},
            autocommit=True,
        ) as conn:
            with conn.cursor() as cursor:
                cursor.execute("DELETE FROM ov_accounts WHERE service_name=%s", (service_name,))


async def sign_in(studio):
    client = studio.client
    reset = await client.post(RESET, json=LOGIN, headers={"X-API-Key": studio.admin})
    assert reset.status_code == 200, reset.text
    r = await client.post(PREFIX + "/login", json=LOGIN)
    assert r.status_code == 200, r.text
    assert "HttpOnly" in r.headers["set-cookie"] and "Secure" not in r.headers["set-cookie"]
    assert r.headers["cache-control"] == "no-store"
    return {"X-Studio-CSRF": r.json()["csrf"]}


async def test_session_and_key_isolation(studio):
    c = studio.client
    assert (await c.get("/health")).json()["studio_login"] == {"default_account": None}
    headers = await sign_in(studio)
    me = await c.get(PREFIX + "/me")
    assert me.json() == {**TARGET, "role": "user", "csrf": headers["X-Studio-CSRF"]}
    assert (await c.get(READ)).status_code == 403
    assert (await c.get(READ, headers={**headers, "X-OpenViking-Account": "other"})).json()[
        "result"
    ] == "file text"
    ctx = studio.reader.call_args.kwargs["ctx"]
    assert (
        ctx.from_studio
        and ctx.account_id == "acme"
        and ctx.user.user_id == "alice"
        and ctx.api_key is None
    )
    assert (await c.get(READ, headers={"X-API-Key": studio.key})).status_code == 200
    assert not studio.reader.call_args.kwargs["ctx"].from_studio
    for bad in [{"X-API-Key": "bad"}, {"Authorization": "Bearer bad"}, {"X-API-Key": ""}]:
        assert (await c.get(READ, headers={**headers, **bad})).status_code == 401
    users = await c.get("/api/v1/admin/accounts/acme/users", headers=headers)
    assert (
        users.status_code == 200 and studio.key not in users.text and studio.admin not in users.text
    )
    assert (
        await c.post("/api/v1/admin/accounts/acme/users/alice/key", headers=headers, json={})
    ).status_code in (401, 403)
    assert (await c.post(PREFIX + "/logout", json={})).status_code == 403
    old = c.cookies.get(COOKIE)
    for _ in range(2):
        assert (await c.post(PREFIX + "/logout", json={}, headers=headers)).status_code == 204
    assert (await c.get(PREFIX + "/me", headers={"cookie": f"{COOKIE}={old}"})).status_code == 401


async def test_permissions_reset_and_reuse(studio):
    c = studio.client
    for target, key in [
        ({**TARGET, "account_id": "other"}, studio.admin),
        ({**TARGET, "user_id": "admin"}, studio.admin),
        (TARGET, studio.key),
    ]:
        r = await c.post(RESET, headers={"X-API-Key": key}, json={**target, "password": PASSWORD})
        assert r.status_code == 403
    await sign_in(studio)
    res = await c.post(
        RESET, headers={"X-API-Key": studio.admin}, json={**LOGIN, "password": PASSWORD + "!"}
    )
    assert res.status_code == 200
    assert (await c.get(PREFIX + "/me")).status_code == 401
    assert (await c.post(PREFIX + "/login", json=LOGIN)).status_code == 401
    assert (await c.get(READ, headers={"X-API-Key": studio.key})).status_code == 200


async def test_stale_session_cannot_change_a_key_after_password_reset(studio):
    from openviking_cli.exceptions import UnauthenticatedError

    await sign_in(studio)
    old = next(iter(studio.app.state.studio_login.sessions.values())).principal
    r = await studio.client.post(RESET, json=LOGIN, headers={"X-API-Key": studio.admin})
    assert r.status_code == 200
    for action in ("create", "rotate", "revoke", "list", "reveal"):
        with pytest.raises(UnauthenticatedError):
            await studio.manager.personal_keys(old.account, old.user, old.binding, action)
    assert (await studio.client.get(READ, headers={"X-API-Key": studio.key})).status_code == 200


async def test_password_change_and_role_revocation(studio):
    c = studio.client
    headers = await sign_in(studio)
    new = "654321"
    r = await c.post(
        PREFIX + "/password", headers=headers, json={"password": new, "old_password": PASSWORD}
    )
    assert r.status_code == 200
    assert (await c.get(PREFIX + "/me")).status_code == 401
    assert (await c.post(PREFIX + "/login", json=LOGIN)).status_code == 401
    assert (await c.post(PREFIX + "/login", json={**LOGIN, "password": new})).status_code == 200
    await studio.manager.set_role("acme", "alice", "admin")
    assert (await c.get(PREFIX + "/me")).status_code == 401
    assert (await c.post(PREFIX + "/login", json={**LOGIN, "password": new})).status_code == 401


async def test_origin_expiry_restart_and_throttling(studio):
    c = studio.client
    await sign_in(studio)
    assert (
        await c.get(PREFIX + "/me", headers={"Origin": "http://evil.example"})
    ).status_code == 403
    assert (
        await c.post(PREFIX + "/login", json=LOGIN, headers={"Origin": "null"})
    ).status_code == 403
    service = studio.app.state.studio_login
    next(iter(service.sessions.values())).last_seen -= 1900
    assert (await c.get(PREFIX + "/me")).status_code == 401
    studio.app.state.studio_login = StudioLogin(service.config, mysql=service.directory is None)
    assert (await c.post(PREFIX + "/login", json=LOGIN)).status_code == 200
    for _ in range(8):
        r = await c.post(PREFIX + "/login", json={**LOGIN, "password": "wrong"})
    assert r.status_code == 429


def test_disabled_and_bad_config():
    config = ServerConfig(root_api_key=ROOT)
    assert not any(
        getattr(route, "path", "").startswith(PREFIX) for route in create_app(config).routes
    )
    config.studio_login.enabled = True
    with pytest.raises(ValueError, match="Studio login"):
        validate_server_config(config)


async def test_admin_cookie_password_and_csrf(studio):
    c = studio.client
    admin = {**TARGET, "user_id": "admin"}
    r = await c.post(RESET, json={**admin, "password": PASSWORD}, headers={"X-API-Key": ROOT})
    assert r.status_code == 200, r.text
    login = await c.post(PREFIX + "/login", json={**admin, "password": PASSWORD})
    headers = {"X-Studio-CSRF": login.json()["csrf"]}
    data = LOGIN
    assert (await c.post(RESET, json=data)).status_code == 403
    assert (await c.post(RESET, json=data, headers=headers)).status_code == 200
    assert (
        await c.post(RESET, json={**data, "account_id": "other"}, headers=headers)
    ).status_code == 403
    assert (
        await c.post(RESET, json={**data, "user_id": "other"}, headers=headers)
    ).status_code == 403
    assert (
        await c.post(RESET, json=data, headers={**headers, "Origin": "http://other.example"})
    ).status_code == 403


async def test_deletion_and_same_name_recreation(studio):
    await sign_in(studio)
    owner = {"task_id": "delete-alice", "owner_account_id": "acme", "owner_user_id": "admin"}
    await studio.manager.begin_deletion("acme", "alice", **owner)
    c = studio.client
    assert (await c.get(PREFIX + "/me")).status_code == 401
    assert await studio.manager.finish_deletion("acme", "alice", "delete-alice")
    directory = studio.app.state.studio_login.directory
    assert not directory or not list(directory.iterdir())
    await studio.manager.register_user("acme", "alice")
    assert (await c.post(PREFIX + "/login", json=LOGIN)).status_code == 401
    await sign_in(studio)


async def test_create_user_and_self_service_key(studio, monkeypatch):
    from openviking.server.routers import admin

    monkeypatch.setattr(
        admin, "get_service", lambda: SimpleNamespace(initialize_user_directories=AsyncMock())
    )
    c = studio.client
    users = "/api/v1/admin/accounts/acme/users"
    new = {"user_id": "bob", "password": PASSWORD}
    auth = {"X-API-Key": studio.admin}
    r = await c.post(users, json={**new, "password": "short"}, headers=auth)
    assert r.status_code == 422 and "short" not in r.text
    r = await c.post(users, json=new, headers=auth)
    assert r.status_code == 200 and "user_key" not in r.text and PASSWORD not in r.text, r.text
    r = await c.post(PREFIX + "/login", json={**new, "account_id": "acme"})
    headers = {"X-Studio-CSRF": r.json()["csrf"]}
    url = PREFIX + "/keys"
    assert (await c.get(url, headers=headers)).json() == []
    assert (await c.post(url, json={"name": "default"})).status_code == 403
    created = (await c.post(url, headers=headers, json={"name": "default"})).json()
    first = created["api_key"]
    [initial] = (await c.get(url, headers=headers)).json()
    assert initial["id"] == created["id"]
    if studio.app.state.studio_login.directory:
        assert initial["revealable"]
        assert (
            await c.post(f"{url}/{initial['id']}/reveal", headers=headers, json={})
        ).json()["api_key"] == first
    assert (await c.get(READ, headers={"X-API-Key": first})).status_code == 200
    second = (await c.post(f"{url}/{initial['id']}/rotate", headers=headers, json={})).json()[
        "api_key"
    ]
    assert (await c.get(url, headers=headers)).json()[0]["id"] == initial["id"]
    assert (await c.get(READ, headers={"X-API-Key": first})).status_code == 401
    assert (await c.get(READ, headers={"X-API-Key": second})).status_code == 200
    assert (await c.delete(f"{url}/{initial['id']}", headers=headers)).status_code == 200
    assert (await c.get(READ, headers={"X-API-Key": second})).status_code == 401
    assert (await c.get(READ, headers=headers)).status_code == 200


async def test_groups_and_resource_write(studio, monkeypatch):
    c = studio.client
    headers = await sign_in(studio)
    await studio.manager.create_group("acme", "research")
    await studio.manager.add_group_members("acme", "research", ["alice"])
    write = AsyncMock(return_value={"status": "ok"})
    monkeypatch.setattr(
        content, "get_service", lambda: SimpleNamespace(fs=SimpleNamespace(write=write))
    )
    body = {"uri": "viking://resources/test.txt", "content": "example", "mode": "replace"}
    url = "/api/v1/content/write"
    assert (await c.post(url, json=body)).status_code == 403
    write.assert_not_awaited()
    for auth in [headers, {"X-API-Key": studio.key}]:
        result = await c.post(url, json=body, headers=auth)
        assert result.status_code == 200, result.text
        assert write.call_args.kwargs["ctx"].group_ids == ("research",)
    await studio.manager.remove_group_members("acme", "research", ["alice"])
    assert (await c.post(url, json=body, headers=headers)).status_code == 200
    assert write.call_args.kwargs["ctx"].group_ids == ()


async def test_fixed_account_and_account_deletion(studio):
    c = studio.client
    await sign_in(studio)
    studio.app.state.studio_login.config.default_account = "acme"
    assert (
        await c.post(
            RESET,
            headers={"X-API-Key": ROOT},
            json={**TARGET, "account_id": "other", "password": PASSWORD},
        )
    ).status_code == 403
    await studio.manager.delete_account("acme")
    assert (await c.get(PREFIX + "/me")).status_code == 401
    directory = studio.app.state.studio_login.directory
    assert not directory or not list(directory.iterdir())


async def test_viking_fs_access_matches_key(studio, service, monkeypatch):
    """Run the actual HTTP read through VikingFS with both credentials."""
    from openviking.server.identity import RequestContext, Role
    from openviking_cli.session.user_id import UserIdentifier

    monkeypatch.setattr(content, "get_service", lambda: service)
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
    await service.viking_fs.write_file("viking://resources/test.txt", "same data", ctx=ctx)
    headers = await sign_in(studio)
    for auth in (headers, {"X-API-Key": studio.key}):
        response = await studio.client.get(READ + "&raw=true", headers=auth)
        assert response.status_code == 200, response.text
        assert response.json()["result"] == "same data"


@pytest.fixture
def key_storage():
    return "default"


@pytest.mark.parametrize("key_storage", ["encrypted"])
async def test_named_keys(studio, key_storage):
    c = studio.client
    headers = await sign_in(studio)
    path = PREFIX + "/keys"

    async def status(key):
        return (await c.get(READ, headers={"X-API-Key": key})).status_code

    async def create(name):
        result = await c.post(path, headers=headers, json={"name": name})
        assert result.status_code == 200, result.text
        return result.json()

    assert (await c.post(path, headers=headers, json={"name": "   "})).status_code == 422
    assert (await c.post(path, json={"name": "bad"})).status_code == 403
    before = await studio.manager.get_user_key_fingerprint("acme", "alice")
    a = await create("开发")
    b = await create("SDK")
    assert (
        await status(studio.key) == await status(a["api_key"]) == await status(b["api_key"]) == 200
    )
    assert (
        await studio.manager.get_user_key_fingerprint("acme", "alice", fingerprint=before) == before
    )
    fp = await studio.manager.get_user_key_fingerprint("acme", "alice", api_key=a["api_key"])
    assert fp and fp != before
    assert await studio.manager.get_user_key_fingerprint("acme", "alice", key_id=a["id"]) == fp
    response = await c.get(path, headers=headers)
    assert (
        len(response.json()) == 3
        and a["api_key"] not in response.text
        and studio.key not in response.text
    )
    url = path + "/" + a["id"]
    assert (await c.patch(url, headers=headers, json={"name": " 新名称 "})).status_code == 200
    assert (await c.get(path, headers=headers)).json()[1]["name"] == "新名称"
    r = await c.post(url + "/reveal", headers=headers, json={})
    assert r.status_code == 200 and r.json()["api_key"] == a["api_key"], r.text
    assert r.headers["cache-control"] == "no-store"
    assert (
        await c.post(url + "/reveal", headers={"X-API-Key": studio.key}, json={})
    ).status_code == 403
    new = (await c.post(url + "/rotate", headers=headers, json={})).json()["api_key"]
    assert await status(a["api_key"]) == 401
    assert await status(new) == await status(b["api_key"]) == 200
    assert await studio.manager.get_user_key_fingerprint("acme", "alice", fingerprint=fp) is None
    assert (await c.delete(url, headers=headers)).status_code == 200
    assert await status(new) == 401
    assert (await c.post(url + "/reveal", headers=headers, json={})).status_code == 404
    assert await status(studio.key) == await status(b["api_key"]) == 200
    legacy = "/api/v1/admin/accounts/acme/users/alice/key"
    assert (await c.post(legacy, headers={"X-API-Key": studio.admin}, json={})).status_code >= 400
    r = await c.post(legacy, headers={"X-API-Key": b["api_key"]}, json={})
    assert r.status_code == 200, r.text
    assert await status(studio.key) == await status(r.json()["result"]["user_key"]) == 200
    assert await status(b["api_key"]) == 401
    other = {**LOGIN, "user_id": "other"}
    assert (await c.post(RESET, headers={"X-API-Key": ROOT}, json=other)).status_code == 200
    token = (await c.post(PREFIX + "/login", json=other)).json()["csrf"]
    foreign = path + "/" + b["id"]
    assert (
        await c.post(foreign + "/reveal", headers={"X-Studio-CSRF": token}, json={})
    ).status_code == 404
    assert (await c.delete(foreign, headers={"X-Studio-CSRF": token})).status_code == 404


@pytest.mark.parametrize("key_storage", ["hash"])
async def test_legacy_hash_survives_named_key_and_reload(studio, key_storage):
    c = studio.client
    headers = await sign_in(studio)
    path = PREFIX + "/keys"
    old = (await c.get(path, headers=headers)).json()[0]
    assert not old["revealable"]
    assert (await c.post(f"{path}/{old['id']}/reveal", headers=headers, json={})).status_code >= 400
    new = (await c.post(path, headers=headers, json={"name": "mobile"})).json()
    assert (
        await c.patch(f"{path}/{old['id']}", headers=headers, json={"name": "desktop"})
    ).status_code == 200
    if studio.app.state.studio_login.directory:
        await studio.manager.load()
        result = await c.post(f"{path}/{new['id']}/reveal", headers=headers, json={})
        assert result.json()["api_key"] == new["api_key"]
    for key in (studio.key, new["api_key"]):
        assert (await c.get(READ, headers={"X-API-Key": key})).status_code == 200
    assert (await c.delete(f"{path}/{old['id']}", headers=headers)).status_code == 200
    assert (await c.get(READ, headers={"X-API-Key": studio.key})).status_code == 401
    assert (await c.get(READ, headers={"X-API-Key": new["api_key"]})).status_code == 200
