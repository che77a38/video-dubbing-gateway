# What changed on 2025-12-18

**The day has just started. What is written here is what is still open
from the day before, so that nothing is left half-remembered across the
midnight.**

**—— And what was still open when the day turned over:**
```
the other side has not answered since 07:51 on the 2025-12-16
  and the two things that are waiting for that answer are in the list of
  the things that need a human:
  docs/WHAT-NEEDS-A-HUMAN.md   (and the owner's own copy of it, in
  Chinese: docs/待办-四件事.md)

  1. is the provider's allowance counted in tokens, or in money
     -> it decides whether the billed_tokens_estimate in the gateway is
     right, because that counts the cached part as if it were paid for
     in full
  2. does the extension get a new version number, and if so, which one
     -> the zip in release/ was built on the 2025-12-10, and how far
     behind the repository it is changes every day:
     python scripts/check_the_release_is_current.py
```

**—— And the two things that this side has to do, which are not waiting
for anybody:**
```
1. install the two services as Windows services, so they survive a
   restart of the machine
   -> powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
   -> and then turn the watchdog into one that only watches
   -> the exact command is in docs/WINDOWS-SERVICE.md
2. turn the MiniMax key, and revoke the Kaggle token
   -> both are written in plain text in places that are not secrets
```

**—— And this page has a size. A day's page holds that day, the days are
separate, and a page that gets long is split with a line at the top
saying where the rest is. How long any page is, is said by the command:**
```
python scripts/test_the_days_pages_have_a_size.py
```

**—— And the command that runs everything, and that runs by itself every
day at half past nine:**
```
python scripts/run-every-check.py
```

**—— And the shape of this page, for whoever opens it:**
```
docs/A-NEW-DAY.md
```

---

## The one thing to remember
