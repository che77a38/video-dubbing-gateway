# What needs a human

**Three things. One of them will cost something if it is left alone,
and one of them is a security matter that only the owner can do.**

---

## 1. Install the two services — this one waits for nothing

**What to run, in a PowerShell opened as administrator:**

```powershell
cd D:\project\FORai\video-dubbing-gateway
powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
```

**Then, in the same window, put the watchdog into the mode that only
watches** (the exact command is in `docs/WINDOWS-SERVICE.md`, under
「装完之后：把看门狗换成「只看不启动」」).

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

**What it does not affect right now.** The translation works today. The
quota was used up once on the 2025-12-15 and came back on its own.

---

## 3. A key for the international site — only if the Chinese one is
not enough

**The account in use reaches `api.minimaxi.com`. The international
site is `api.minimax.io`, and it is a different account.**

**Only worth doing if the Chinese one runs out and the plan is not
renewed.** With a working key today, this is not urgent.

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
