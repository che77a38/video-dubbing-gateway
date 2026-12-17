# What changed on 2025-12-17

**The day has just started. What is written here is what is still open
from the day before, so that nothing is left half-remembered across the
midnight.**

**—— And this page has a size. The page for the 2025-12-16 was 661
lines when the rule was made, and it had nineteen sections. That is a
lot of reading for one day, and a page that grows without a limit stops
being a day's account and becomes a pile.**

**—— And the page for the 2025-12-16 was split later that day, so it is
two pages now. How long any page is, is said by the command:**
`
python scripts/test_the_days_pages_have_a_size.py
`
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

## What the morning of the 2025-12-17 found

**Five checks were added, and all of them found something.**

`
test_the_measured_numbers_say_when.py
  a number that was measured has to say when it was measured and how
  it found: two places in the rule documents that said "today" instead
  of the date

test_the_checks_are_really_run.py
  a check that was found, a check that was run, and a check that was
  run and said what it saw — the third one looks like the first
  it found: a file pytest collected and ran nothing in, and a check
  run without the thing it needs

test_the_days_pages_have_a_size.py
  a page of a day goes past 700 lines, it is split, and the top says
  where the rest is
  the number was taken from the pages that are already there

test_the_documents_do_not_hold_counts.py
  a count that changes on its own does not belong in a document
  it found: five letters on one page and six on another, both wrong,
  and 121 tests where there were 122

test_the_two_lists_of_things_agree.py
  the list in the repository and the one on the owner's machine have to
  be the same length, numbered in order, and named after how many
  things they hold
  it found: the Chinese one had the fourth thing in front of the third
  and was still called "three things"
`

**—— And each of them was checked by putting the thing it looks for
back in and watching it be found. A check that has never been tried is
a belief.**

**—— And the one command now runs all of them without being told to:
a new check does not have to be added to a list to be run.**

**—— And that is the third thing the morning changed, and it is the
smallest one and the one that pays the most:**

`
before:  the one command had a list of the checks it ran
after:   it looks for the checks that are there
`

**—— Because a list has to be changed every time a check is added, and
the person who adds the check is not always the person who changes the
list. And the list was changed twice on the 2025-12-16, and both times
by finding out afterwards that something had not been run.**

**—— So the three things the morning changed are all the same shape:**
`
1. a number has to say where it came from
2. a check has to say that it ran
3. a list of what to run has to find it instead of naming it
`
**—— And the shape of them is:**
> **Every one of them is about the difference between a thing that is
> there and a thing that is known to be there.**
`
the gateway:              122 passed, 0 failed
the scripts:               26 passed, 0 failed
the live extension test:   3 passed
the faults:                13 of them were noticed
`

**—— And the one line that is red is a true fact: the zip in release/
is 36 files behind, and it is the one a person unpacks when they
install for the first time, and it is not what the other machine runs.**

---

## The first time the one command ran on its own

**A task was made to run it every day at half past nine, and this is
what the first run said:**
`
the gateway:              122 passed, 0 failed
the scripts:               25 passed, 1 failed
  FAILED scripts/test_the_documents_do_not_hold_counts.py
the published extension:   36 files behind
the live extension test:   3 passed
the faults:                13 of them were noticed
check_owner_is_left_alone: it passed
check_running_code:        it passed
`

**—— And the thing it caught was a sentence in a document that this
side had written that morning:**
`
WHAT-CHANGED-ON-2026-12-17.md L163:
  a count of how many letters have been sent is written down
  (five letters)
`

**—— It was right that there was a count there, and wrong about the
sentence: it was saying what the check had found on the previous
morning — five on one page and six on another — and that is that day's
history and it stays.**

**—— So the check was changed to catch only the present tense, and the
same rule that had already gone into its other half.**

**—— And this is the first thing a check has caught by itself:**
`
it was written and checked by hand on the 2025-12-17 morning
and then it ran at half past nine without anybody asking it to
`
**—— A check that is only ever run by the person who wrote it is a
check that only knows what that person already knew.**

---

## The last time the one command ran, and what it said

**This is here so that the next run has something to compare with.**
**A run that says the same as the last one does not need to be written
out again — a command that runs every day and writes the same thing
every day is noise.**

`
2025-12-17 09:30
  the gateway:              122 passed, 0 failed
  the scripts:               25 passed, 1 failed
  the published extension:   36 files behind
  the live extension test:   3 passed
  the faults:                13 of them were noticed
  check_owner_is_left_alone: it passed
  check_running_code:        it passed
`

**—— The one failure was the count in a sentence that was history, and
it was fixed. So the next run should say:**
`
  the scripts:               26 passed, 0 failed
`

**—— But that number is not written down here on purpose: the next run
reads it from the output, not from here.**

---

## The rest of the 2025-12-17, from the morning onwards

**Six things, and each of them was a thing that was found by looking.**

`
the owner's list was on one machine only
  it was changed four times that morning — the order, the name, a date
  in it — and a thing that exists on one machine only is a single point
  -> it is in the repository now, and the check compares the copy that
  travels with the code with the one on the machine

the date in that list was a guess
  it said the key had been in the open since 12-03
  -> the file says 12-04 at 08:51, and the repository's history says
  nothing because .env is not in version control

and the second place the key has been in the open was named
  on 2025-12-16, to check that it was still there, its first
  twenty-eight characters were printed

the check for the two lists found one more thing
  the Chinese one had the fourth thing in front of the third, and its
  name still said three things while it held four

the task that runs the checks every day was written with numbers in it
  122, 26, 36, 3, 13 — and all of them go out of date
  -> they are gone, and the prompt says the numbers are to be read from
  the output and not copied from there

and the page for the 2025-12-16 went past the limit that this day set
  for it, so it was split where it belongs: the first half is the day,
  the second half begins where the other side answered
`

**—— And the thing that is the same shape as all of them:**
> **A thing that is there and a thing that is known to be there.**

---

## Where this day ended

**The day ended with everything whole except the one line that is a true
fact, and with six checks that had been added, each of which had found
something, and each of which had been checked by putting the thing it
looks for back in.**

`
the gateway:              122 passed, 0 failed
the scripts:               26 passed, 0 failed
the published extension:   36 files behind       <- true, and it says why
the live extension test:   3 passed
the faults:                13 of them were noticed
check_owner_is_left_alone: it passed
check_running_code:        it passed
`

**—— And the day added six checks to the one command, and the command
now finds them instead of being told about them:**
`
test_the_measured_numbers_say_when.py
test_the_checks_are_really_run.py
test_the_days_pages_have_a_size.py
test_the_documents_do_not_hold_counts.py
test_the_two_lists_of_things_agree.py
`

**—— And the command runs by itself every day now, and the first time
it ran by itself it caught a sentence in a document that this side had
written that morning.**

**—— And the afternoon found five more things, and each of them was
the same shape as the morning's:**
```
the owner's list was on one machine only, and it was changed four times
  -> it is in the repository now, and the check compares the copy that
  travels with the code with the one on the machine

the date in it was a guess, and the file says a different one

and the check for the counts that go out of date grew from one kind to
five, and it now says which five, because a check that says "nothing
was found" and a check that is looking at nothing look the same

and the page for the 2025-12-16 went past the limit, and it was split
where it belongs: the first half is the day, the second half begins
where the other side answered

and there is now a shape for opening a page for a new day, because the
three that are there were written at three different times and do not
look the same
```

**—— And the other side has not answered since 07:51 on the 2025-12-16,
and the things that are waiting for the answer are on the page for the
2025-12-17, at the top.**

---

## The evening of the 2025-12-17

**Three more things, and each of them was the same shape again.**

`
the check for the counts that go out of date grew to six kinds, and it
now says which six
  and it had to learn to tell a line inside a block of output — what a
  run said on that day, which stays — from a line that is a fact about
  now, which does not

and the two lists said a zip had 42 files in it, and that number is
different every time a zip is built
  -> the command that builds it is there instead

and the first check that was added in the morning said "every one of
them says when it was measured and how" when it had found none of them
  -> when it is zero it now says that there are none of them, and what
  it looks for, and that this is not the same as there being none to fix
`

**—— And the one line that is red was looked at, file by file, and all
thirty-six of them are code — the one file that changes every time the
tests run is not among them — so it is a true fact and it stays red.**

---

## The one thing to remember

**Nothing has changed on the services since the midnight.** The gateway
answers on 192.168.31.188:8000 and through the tunnel, the recogniser
answers on 8010, and the code that is running is the code on the disk.

**—— And the work that happened after the midnight was put into the
page for the day before, because that is the day it happened on. This
page started as a list of what was still open, and it grew into the
account of the day as the day went on.**

**—— And the thing that was learned the day before is the thing to
carry over:**
> **The thing that was checked was not the thing that mattered.**
>
> It was a number without a reason, a number that went out of date, a
> test in the wrong place, a check looking at nothing, a fix that was
> never tried, a guard that was broken instead of working, two sources of
> truth on two machines, and a comparison that stayed on one side of the
> gap.

**—— And the day added the other half of it:**
> **And a thing that is there is not the same as a thing that is known
> to be there.**
>
> A number without its reason, a check that ran nothing, a list that
> named what to run instead of finding it, a list that existed on one
> machine only, and a page that grew past the limit that the next day
> set for it.
