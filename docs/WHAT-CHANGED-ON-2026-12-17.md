# What changed on 2025-12-17

**The day has just started. What is written here is what is still open
from the day before, so that nothing is left half-remembered across the
midnight.**

**—— And this page has a size. The page for the 2025-12-16 is 661
lines, and it has nineteen sections. That is a lot of reading for one
day, and a page that grows without a limit stops being a day's account
and becomes a pile.**
**—— So the rule is:**
```
a day's page holds that day
the days are separate
and a page that gets long is split, with a line at the top saying where
the rest is
```

**—— And "long" is a number, not a feeling. It is taken from the
documents that are already there:**
```
the page for the 2025-12-15:  322 lines
the page for the 2025-12-16:  661 lines
the pages that are always there:  from 41 to 1192 lines
```

**—— So a day's page that goes past about 700 lines is split.**
**—— The two long documents that are not a day's account — the testing
one and the deployment one — are 886 and 1192 lines, and they are the
ones a person goes to when they want to know how to do something, not
the ones a person reads to find out what happened.**

**—— Because a thing that grows without a limit is the same shape as a
number that goes out of date: it is right when it is written and it is
not right later, and the reader has no way of knowing.**

---

## What was waiting for an answer when the day turned over

```
the other side has not answered since 07:51 on the 2025-12-16
  (that was the letter that said the premise was the wrong way round,
   and that the button's bug was real on his machine)

letters went out on the 2025-12-16, at
  00:35, 04:36, 06:05  the earlier ones, before the day turned over
  08:09  the two mistakes in one of my earlier letters, and his deeper cause
  08:38  his guard did not run here; two things were wrong with it
  12:05  the one command that runs everything; the red line explained;
         the cache measured
  12:36  the extension's source lives in two trees and nothing checks
         they match
  14:35  one question only he can answer: is the allowance counted in
         tokens or in money
```

**How many that is: do not write it down, count it.**
```
agently-cli message +list --dir sent --limit 12
```

**—— Because this side wrote "five" on one page and "six" on another
on the same morning, and both were wrong. A number that is counted by
hand goes out of date the moment one more is sent.**

**So: the last one changes a number in the health endpoint, and the
others change what he would do about the things they are about.**

---

## The two things that were waiting for a person, and still are

```
1. install the two services as services (needs an administrator)
   powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
2. replace the MiniMax key, and revoke the Kaggle token
```

**Neither of them is urgent. The gateway has been up, with a watchdog
checking it every 60 seconds, since the 2025-12-15 morning.**

---

## The questions that are still open

**Ten were asked. Six have answers. Four do not:**

```
6.  what stopped the gateway at 16:35 on the 2025-12-15 — the logs say
    nothing, and a watchdog came after it so it cannot happen unseen again
9.  how long a round of nine chunks takes, and how far apart they are —
    only the other side can measure it
10. is the provider's allowance counted in tokens or in money — asked on
    the 2025-12-16, and it changes a number the health endpoint reports
and one that came out of the 2025-12-16:
    the extension's source lives in two trees (the upstream clone on the
    machine that builds it, and the copy in this repository), they are
    kept in step by hand, and the check that was done compares two things
    that are both on one side of the gap
```

---

## The one command was a check too, and it had never been checked

**The command that runs everything is a check. And a check that has
never been tried is a belief.**

**So it was tried, on the 2025-12-17 morning:**
`
a file was put in scripts/ that was named like a check and was not one
-> the one command said 2 parts did not come out whole
-> and the check for the checks named the file and said why
`

**—— And it is all whole now, except the one line that is a true
fact:**
`
the gateway:              122 passed, 0 failed
the scripts:               23 passed, 0 failed
the published extension:   36 files behind     <- true, and it should say so
the live extension test:   Tests  3 passed (3)
the faults:                All 13 were noticed.
check_owner_is_left_alone: it passed
check_running_code:        it passed
`

**—— And the running-code check was made quieter on the way:**
`
it said the server had to be put on again after any commit, and most
commits only move a paragraph. The server runs the code, not the words
about the code. So it compares gateway/ — between the two commits and
in the working tree — and when the commits are different but no code
is, it says that, and it passes.
`

---

## The one thing to remember

**Nothing has changed on the services since the midnight.** The gateway
answers on 192.168.31.188:8000 and through the tunnel, the recogniser
answers on 8010, and the code that is running is the code on the disk.

**—— And the work that happened after the midnight was put into the
page for the day before, because that is the day it happened on. This
page holds only what is still open.**

**—— And the thing that was learned the day before is the thing to
carry over:**
> **The thing that was checked was not the thing that mattered.**
>
> It was a number without a reason, a number that went out of date, a
> test in the wrong place, a check looking at nothing, a fix that was
> never tried, a guard that was broken instead of working, two sources of
> truth on two machines, and a comparison that stayed on one side of the
> gap.
