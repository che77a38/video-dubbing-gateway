# The gateway's access token

The extension asks the gateway for a bearer token. This is the token that
is currently in use on the deployment that `voice.lingzixv.site` points at.

## The rule for rotating it

**The token changes. When it changes, this file changes in the same commit
as the deployment that made the change.**

That is the whole point of the file. The other side asked for a way to
learn the new value without asking, and a file in the repository that is
updated with every rotation is the simplest thing that works.

**Do not wait for a release.** A release note is a good place to say it
again, but the file is the record.

## What is in here

The value below is the live token. It is in the repository on purpose: the
gateway is reached over a public address, and the token is the only thing
between that address and a GPU.

**That means the repository's readers can use the gateway.** Before you
publish a copy of this repository anywhere public, change the token on the
gateway, change it here, and do not carry the old value over.

The token is not a secret from the people who work on this project. It is
a secret from everyone else, and the way to keep it that way is to rotate
it, not to hide the file.

## The value

```
GATEWAY_TOKEN = c2717462bc7265df2e886e5d89495344c8aeb50c1c91c331f539aaa8644a7bc3
```

Checked on 2026-12-13: the gateway answers 200 with this value over the
local address and over the public one, and answers 401 without it.

## How to change it

```powershell
# 1. write a new value into .env
$new = -join ((1..64) | ForEach-Object { "0123456789abcdef"[(Get-Random -Maximum 16)] })
$env = Get-Content .env -Raw -Encoding UTF8
$env = $env -replace "(?m)^GATEWAY_TOKEN=.*$", "GATEWAY_TOKEN=$new"
Set-Content .env -Value $env -Encoding UTF8 -NoNewline

# 2. restart the gateway so it reads the new value
powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1 -Background

# 3. check that the new value works and the old one does not
$token = (Select-String -Path .env -Pattern "^GATEWAY_TOKEN=").Line -replace "^GATEWAY_TOKEN=",""
curl.exe -s -o NUL -w '%{http_code}' -H "Authorization: Bearer $token" http://127.0.0.1:8000/v1/voices
```

**Step 3 is the one that gets skipped.** Write the value down from the
file, not from memory: a token that was written from memory is a token
that was never checked.

## The extension

The extension keeps the token in its own settings, so after a rotation
the extension has to be given the new value:

```
chrome://extensions/ -> Lumeo -> options -> the gateway's token
```

An old token answers 401, and the gateway says so plainly:

```json
{"detail": "Invalid gateway token."}
```
