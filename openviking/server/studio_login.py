# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Same-origin Studio sessions for file and MySQL accounts."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import secrets
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, SecretStr, StringConstraints

from openviking.server.auth import get_request_context
from openviking.server.config import StudioLoginConfig
from openviking.server.identity import RequestContext, ResolvedIdentity, Role
from openviking_cli.exceptions import PermissionDeniedError, UnauthenticatedError

logger = logging.getLogger(__name__)
PREFIX = "/api/v1/studio-auth"
COOKIE = "ov-studio"
RESET = PREFIX + "/reset-password"


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


@dataclass(frozen=True)
class Principal:
    account: str
    user: str
    role: str
    binding: str


@dataclass
class Session:
    principal: Principal
    csrf: str
    expires: float
    last_seen: float


class StudioLogin:
    def __init__(self, config: StudioLoginConfig, *, mysql: bool = False):
        self.config = config
        self.directory = None if mysql else Path(config.credential_dir)
        if self.directory:
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            stat = self.directory.stat()
            if self.directory.is_symlink() or stat.st_mode & 0o077 or stat.st_uid != os.geteuid():
                raise ValueError("Studio credential_dir must be private to the server user (0700)")
        self.hasher = PasswordHasher()
        self.dummy = self.hasher.hash(secrets.token_urlsafe())
        self.workers = asyncio.Semaphore(2)
        self.sessions: dict[str, Session] = {}
        self.attempts: dict[tuple, int] = {}
        self.window = time.monotonic()

    def key_cipher(self) -> AESGCM:
        """Keep the file-store wrapping key outside the account registry."""
        assert self.directory
        path = self.directory / "api-keys.aes"
        if not path.exists():
            with tempfile.NamedTemporaryFile(dir=self.directory, delete=False) as f:
                f.write(AESGCM.generate_key(bit_length=256))
            try:
                os.link(f.name, path)
            except FileExistsError:
                pass
            finally:
                os.unlink(f.name)
        return AESGCM(path.read_bytes())

    def limit(self, request: Request, account: str, user: str) -> None:
        now = time.monotonic()
        if now - self.window >= 60:
            self.window = now
            self.attempts.clear()
        host = request.client.host if request.client else ""
        for key, maximum in [(("host", host), 40), (("user", account, user), 8)]:
            self.attempts[key] = self.attempts.get(key, 0) + 1
            if self.attempts[key] > maximum:
                raise HTTPException(429, "Try again later")

    def check_origin(self, request: Request) -> None:
        origin = request.headers.get("origin")
        if (
            (request.method != "GET" or origin is not None) and origin != self.config.origin
        ) or request.headers.get("sec-fetch-site", "same-origin") != "same-origin":
            raise HTTPException(403, "Same-origin request required")
        if (
            request.url.path.startswith(PREFIX + "/")
            and request.method == "POST"
            and request.headers.get("content-type", "").split(";")[0].strip() != "application/json"
        ):
            raise HTTPException(415, "JSON required")

    async def current(self, request: Request, account: str, user: str) -> Principal | None:
        if self.config.default_account and self.config.default_account != account:
            return None
        record = await request.app.state.api_key_manager.studio_binding(account, user)
        return Principal(account, user, *record) if record else None

    async def verify(self, request: Request, who: Principal | None, password: SecretStr) -> bool:
        stored = None
        if who and who.binding:
            if self.directory is None:
                stored = await request.app.state.api_key_manager.studio_password_hash(
                    who.account, who.user
                )
            else:
                try:
                    stored = (self.directory / digest(who.binding)).read_text()
                except FileNotFoundError:
                    pass
        return await asyncio.to_thread(self._verify, stored, password.get_secret_value())

    def _verify(self, stored: str | None, password: str) -> bool:
        try:
            self.hasher.verify(stored or self.dummy, password)
        except VerificationError:
            return False
        return stored is not None

    async def set_password(
        self, request: Request, who: Principal, password: SecretStr, *, create: bool = False
    ) -> None:
        manager = request.app.state.api_key_manager
        async with self.workers:
            credential = await asyncio.to_thread(self.hasher.hash, password.get_secret_value())
        # Publish the new file before switching the registry pointer. Existing
        # logins keep working if the registry write fails.
        if self.directory:
            with tempfile.NamedTemporaryFile("w", dir=self.directory, delete=False) as f:
                f.write(credential)
            credential = secrets.token_hex(32)
            os.replace(f.name, self.directory / digest(credential))
        try:
            if create:
                await manager.create_studio_user(who.account, who.user, who.role, credential)
            elif not await manager.studio_binding(
                who.account, who.user, expected=(who.role, who.binding), credential=credential
            ):
                raise HTTPException(409, "Identity changed")
        except Exception:
            if self.directory:
                self.remove_binding(credential)
            raise
        if who.binding:
            self.remove_binding(who.binding)

    def remove_binding(self, binding: str) -> None:
        self.revoke(binding)
        if self.directory is None:
            return
        try:
            (self.directory / digest(binding)).unlink(missing_ok=True)
        except OSError:
            # Registry removal has already invalidated the credential.
            logger.exception("Could not remove obsolete Studio password hash")

    def revoke(self, binding: str) -> None:
        for key, session in list(self.sessions.items()):
            if session.principal.binding == binding:
                del self.sessions[key]

    def expired(self, session: Session, now: float) -> bool:
        return (
            now >= session.expires
            or now - session.last_seen >= self.config.session_timeout_minutes * 60
        )

    async def resolve(self, request: Request) -> ResolvedIdentity:
        route = request.scope.get("route")
        path = getattr(route, "path", "")
        if (
            not path.startswith("/api/v1/")
            or path == "/api/v1/admin/accounts/{account_id}/users/{user_id}/key"
        ):
            raise UnauthenticatedError("API key required")
        key = digest(request.cookies.get(COOKIE, ""))
        session = self.sessions.get(key)
        if not session:
            raise UnauthenticatedError("Sign in to Studio")
        self.check_origin(request)
        who = session.principal
        current = await self.current(request, who.account, who.user)
        now = time.monotonic()
        if current != who or self.expired(session, now) or self.sessions.get(key) is not session:
            self.sessions.pop(key, None)
            raise UnauthenticatedError("Studio session expired")
        if request.url.path != PREFIX + "/me" and not secrets.compare_digest(
            session.csrf.encode(), request.headers.get("x-studio-csrf", "").encode()
        ):
            raise PermissionDeniedError("Invalid Studio request token")
        session.last_seen = now
        request.state.studio_session = session
        return ResolvedIdentity(role=Role.parse(who.role), account_id=who.account, user_id=who.user)


class Target(BaseModel):
    account_id: str = Field(min_length=1, max_length=256)
    user_id: str = Field(min_length=1, max_length=256)


class Login(Target):
    password: SecretStr = Field(min_length=1, max_length=256)


class NewPassword(BaseModel):
    password: SecretStr = Field(min_length=6, max_length=256)


class ResetPassword(Target, NewPassword):
    pass


class KeyName(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]


class Change(NewPassword):
    old_password: SecretStr = Field(min_length=1, max_length=256)


async def guard(request: Request, response: Response) -> None:
    request.app.state.studio_login.check_origin(request)
    response.headers["Cache-Control"] = "no-store"
    if request.url.path != RESET and (
        "authorization" in request.headers or "x-api-key" in request.headers
    ):
        raise HTTPException(403, "Unexpected authorization header")


router = APIRouter(prefix=PREFIX, tags=["studio-auth"], dependencies=[Depends(guard)])


@router.post("/reset-password")
async def reset_password(
    body: ResetPassword, request: Request, ctx: RequestContext = Depends(get_request_context)
):
    studio: StudioLogin = request.app.state.studio_login
    if ctx.from_oauth or ctx.role not in (Role.ADMIN, Role.ROOT):
        raise PermissionDeniedError("Administrator required")
    if ctx.role != Role.ROOT and ctx.account_id != body.account_id:
        raise PermissionDeniedError("Account mismatch")
    target = await studio.current(request, body.account_id, body.user_id)
    if not target or (ctx.role != Role.ROOT and target.role != Role.USER):
        raise PermissionDeniedError("Invalid password target")
    await studio.set_password(request, target, body.password)
    logger.info(
        "Studio password reset by %s/%s for %s/%s",
        ctx.account_id,
        ctx.user.user_id,
        target.account,
        target.user,
    )
    return {"status": "ok"}


async def _keys(request: Request, action: str, key_id: str | None = None, name: str | None = None):
    who = request.state.studio_session.principal
    return await request.app.state.api_key_manager.personal_keys(
        who.account, who.user, who.binding, action, key_id=key_id, name=name
    )


@router.get("/keys", dependencies=[Depends(get_request_context)])
async def list_keys(request: Request):
    return await _keys(request, "list")


@router.post("/keys", dependencies=[Depends(get_request_context)])
async def create_key(request: Request, body: KeyName):
    return await _keys(request, "create", name=body.name)


@router.patch("/keys/{key_id}", dependencies=[Depends(get_request_context)])
async def rename_key(request: Request, key_id: str, body: KeyName):
    return await _keys(request, "rename", key_id, body.name)


@router.delete("/keys/{key_id}", dependencies=[Depends(get_request_context)])
async def revoke_key(request: Request, key_id: str):
    return await _keys(request, "revoke", key_id)


@router.post("/keys/{key_id}/{action}", dependencies=[Depends(get_request_context)])
async def use_key(request: Request, key_id: str, action: Literal["rotate", "reveal"]):
    return await _keys(request, action, key_id)


def summary(session: Session) -> dict:
    who = session.principal
    return {"account_id": who.account, "user_id": who.user, "role": who.role, "csrf": session.csrf}


@router.post("/login")
async def login(body: Login, request: Request, response: Response):
    studio: StudioLogin = request.app.state.studio_login
    studio.limit(request, body.account_id, body.user_id)
    async with studio.workers:
        who = await studio.current(request, body.account_id, body.user_id)
        verified = await studio.verify(request, who, body.password)
    # A reset or self-service password change may have finished during Argon2.
    if not verified or not who or await studio.current(request, who.account, who.user) != who:
        raise UnauthenticatedError("Invalid login")
    now = time.monotonic()
    studio.sessions = {k: v for k, v in studio.sessions.items() if not studio.expired(v, now)}
    studio.sessions.pop(digest(request.cookies.get(COOKIE, "")), None)
    token = secrets.token_urlsafe(32)
    lifetime = studio.config.session_max_hours * 3600
    session = Session(who, secrets.token_urlsafe(32), now + lifetime, now)
    studio.sessions[digest(token)] = session
    response.set_cookie(
        COOKIE,
        token,
        httponly=True,
        samesite="lax",
        max_age=lifetime,
    )
    logger.info("Studio login for %s/%s", who.account, who.user)
    return summary(session)


@router.get("/me")
async def me(request: Request, ctx: RequestContext = Depends(get_request_context)):
    return summary(request.state.studio_session)


@router.post("/logout")
async def logout(request: Request):
    studio: StudioLogin = request.app.state.studio_login
    key = digest(request.cookies.get(COOKIE, ""))
    if key in studio.sessions:
        try:
            await studio.resolve(request)
        except UnauthenticatedError:
            pass
        studio.sessions.pop(key, None)
    response = Response(status_code=204, headers={"Cache-Control": "no-store"})
    response.delete_cookie(COOKIE, httponly=True, samesite="lax")
    return response


@router.post("/password")
async def change_password(
    body: Change, request: Request, ctx: RequestContext = Depends(get_request_context)
):
    studio: StudioLogin = request.app.state.studio_login
    who = request.state.studio_session.principal
    studio.limit(request, who.account, who.user)
    async with studio.workers:
        if not await studio.verify(request, who, body.old_password):
            raise HTTPException(403, "Invalid password")
    await studio.resolve(request)
    await studio.set_password(request, who, body.password)
    logger.info("Studio password changed for %s/%s", who.account, who.user)
    return {"status": "ok"}
