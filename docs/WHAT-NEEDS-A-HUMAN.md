# What needs a human

**Four things. One of them will cost something if it is left alone,
one of them is a security matter that only the owner can do, and one
of them belongs to the other side.**

**—— And the owner's own copy of this list is in Chinese, on the
owner's machine, next to the repository. The command that finds it:**
```
Get-ChildItem D:\project\FORai\待办-*.md
```

**—— The two of them are checked against each other, so that they hold
the same things in the same order and the name says how many:**
```
python scripts/test_the_two_lists_of_things_agree.py
```

---

## 1. Install the two services — this one waits for nothing

**What to run, in a PowerShell opened as administrator:**

```powershell
cd D:\project\FORai\video-dubbing-gateway
powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
```

**Then, in that same window, turn the watchdog into one that only
watches and does not start anything.** The exact command is in
`docs/WINDOWS-SERVICE.md`, and it is here as well so that there is no
need to go looking for it:
```
# stop the one that is running now
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match "keep-the-gateway-up" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# start it again as one that only watches
cd D:\project\FORai\video-dubbing-gateway
$cmd = 'cd /d "D:\project\FORai\video-dubbing-gateway" && "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe" "D:\project\FORai\video-dubbing-gateway\scripts\keep-the-gateway-up.py" --loop --every 60 --check-only >> "D:\project\FORai\build\watchdog.log" 2>> "D:\project\FORai\build\watchdog.err.log"'
Start-Process -FilePath "cmd.exe" -ArgumentList "/c","start","/b","/min","cmd.exe","/c",$cmd -WindowStyle Hidden
```

**—— And why it has to be turned: while the service is stopped (for
a restart, for a change of code) the watchdog starts it by hand, then
the service cannot bind the port, then the service manager sees that
the service did not come up and restarts it, and it cannot bind the
port again, and that goes round and round.**

**Why it matters.** The gateway and the recogniser are started by hand.
A process started that way lives only as long as the session that started
it. On the 2025-12-15 both of them stopped together at 16:35 with
nothing in the logs, and the tunnel on the other side reported it as a
502, which looks exactly like a broken gateway.

**What it does not fix.** The watchdog will bring them back within a
minute, but the watchdog is a process too. Only a service survives the
machine restarting.

**How long it takes.** The models load in about twenty seconds. The
script waits for the port to answer before it says anything, so it will
tell you whether it worked.

---

## 2. Turn the MiniMax key over — this one is about safety

**The key is in `.env` in plain text, and it has been in the chat
history of this project.**

**Turn it over in the MiniMax console, then put the new one in `.env`:**
```
TRANSLATE_API_KEY=...
```

**Also worth doing:** revoke the Kaggle token
`KGAT_3a91bddc3471557ad3f9b4d2906bc48b`, which is in the history of
another project on this machine.

**Why it matters.** A key that has been written down in two places that
are not secrets should be treated as known to whoever read them.

**How long it has been in the open, and where:**
```
.env was created on this machine on 2025-12-04 at 08:51 and last
changed on 2025-12-14 at 20:36
  (Get-Item .env | Select-Object CreationTime, LastWriteTime)
and .env is not in version control — .gitignore has it on its first
line — so the history of the repository says nothing about it. The
date is the file's own.

It has been in the open in two places:
  1. in plain text in .env
  2. in the chat history of this project — on 2025-12-16, to check
     that it was still there, its first twenty-eight characters were
     printed (sk-cp-MSoc...)
```

**What it does not affect right now.** The translation worked on the
2025-12-16. The quota was used up once on the 2025-12-15 and came back
on its own.

**—— And "today" is not written in this document: a day later it is
wrong, and whoever reads it does not know which day it was.**

**—— And there is one thing that is waiting for the other side, and it
is about this key. It was asked on the 2025-12-16:**
```
Is the provider's quota counted in tokens, or in money?
```
**Why it matters.** The `billed_tokens_estimate` in the gateway counts
the cached part as if it were paid for in full, and whether that is
right depends on this answer. Until the answer comes, that number can
only be read as an estimate.**

---

## 3. A key for the international site — only if the Chinese one is
not enough

**The account in use reaches `api.minimaxi.com`. The international
site is `api.minimax.io`, and it is a different account.**

**Only worth doing if the Chinese one runs out and the plan is not
renewed.** With a working key on the 2025-12-16, this is not urgent.

---

## 4. A version number for the extension, and the zip that goes with it

**The zip in `release/` is the one a person unpacks when they install
the extension for the first time. It was built on the 2025-12-10, and
how far behind the repository it is changes every day. The command that
says it:**
```
python scripts/check_the_release_is_current.py
```

**—— But the other machine does not run that zip. It builds its own
`dist/chrome` from the source, and that one matches the repository.**

**So there are two things, and both belong to the other side:**
```
the version number:  the extension says 2.0.9, and the changes since
  the 2025-11-07 are all under "Unreleased" in the CHANGELOG. Bumping
  the number is a decision about a release, and it is not this side's
  to make.

the zip:  scripts/build-extension.sh refreshes it, and it needs the
  upstream clone (lumeo/) that this machine does not have.
```

**—— A new zip was built on the 2025-12-16 without a version number in
its name, so that it would not pretend to be the published one:
D:\project\FORai\build\lumeo-chrome-2026-12-16.zip
`
**How many files are in it is not written here — that number is
different every time a zip is built:**
`
python scripts/build-extension.sh
`

**—— So: does the extension get a new version number, and if so,
which one?**

---

## Not needed, but nice to have

| | Why | What it needs |
|---|---|---|
| A voice sample of thirty to sixty seconds | So that a human can hear whether the voice is right. This machine has no audio output, so nothing here can be checked by ear | Somebody who can record |
| A look at the subtitles with your own eyes | They were checked by reading the file and by looking at frames, not by watching it | You |

---

## One thing that is already done and needs nothing

**The video is at `D:\project\FORai\光纤组网讲解-父母版.mp4`** —
two minutes five seconds, 1920 by 1080, subtitles in the picture and
the narration underneath. It was checked frame by frame and it decodes
without an error.
