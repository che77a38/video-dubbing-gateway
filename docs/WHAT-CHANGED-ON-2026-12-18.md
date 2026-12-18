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
python scripts/test_the_days_pages_have_the_shape_they_should_have.py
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

## What the morning found

**Four things, and each of them was found by looking.**

`
the page for the 2025-12-17 said the page for the 2025-12-16 was 661
lines, and it had been split an hour later, so the number was true when
it was written and not true later
  -> the command that says how long each page is is there instead

the two lists of the things that need a human named a zip and said how
many files it had, and the watchdog was said to have done a number of
rounds that grows every minute
  -> both of those numbers change on their own, and the commands are
  there instead

and the first thing that needs an administrator said the exact command
was in a section of another document, and the person doing it is in an
elevated window with the list open
  -> the command is in the list as well, and so is why it has to be
  turned

and the check for the counts that go out of date now looks for seven
kinds of thing, and it says which seven
`

**—— And at half past nine the one command ran by itself, and it said
the same as the last time — except that the scripts are 27 now and not
26, and the check for the watchdog is in the list of what ran:**
`
the gateway:              122 passed, 0 failed
the scripts:               27 passed, 0 failed
the published extension:   36 files behind   <- a true fact, and it says why
the live extension test:   3 passed
the faults:                13 of them were noticed
check_owner_is_left_alone: it passed
check_running_code:        it passed
check_the_watchdog_is_the_right_one: it passed
`
**—— And the only line that is red is the one that is a true fact.**

**—— And the gateway is still at what it was: 122 tests, and the code
that runs is the code on the disk.** The tests were run on the file and
not on the folder, because pytest cannot walk into the gateway folder on
this machine — a leftover folder from the 2025-12-08 denies access.

**—— And three more rules were added to the check for a day's page, and
each of them was tried before it was believed:**
`
a page cannot have two sections with the same name
the section for the morning comes before the section for the rest of
  the day
the top of the page says what was still open when the day turned over
`
**—— And the rule that was there the longest — a page that goes past
the limit — had never been tried. So it was tried on a page of its own,
made in a folder of its own: one with the line at the top passes and one
without it is reported.**

**—— And the check now says all four of the things it looks for, because
a check that says two things and does four is the same shape as a check
that says "nothing was found" when it is looking at nothing.**

**—— And the watchdog that had been running since the 2025-12-16 was an
old copy:**
`
it was started before the --pause-file flag was added, so it did not
know about the marker that says a deployment is going on
and on the 2025-12-16, in the middle of the evening, the log said
"that is a real gap: the running watchdog is an old copy. Let me restart
it with the new one" — and the restart did not happen
`
**—— And it was found two days later, by looking at the processes
rather than at the log.** And the reason it was found is the same as
the reason a check that says "0" cannot be told from a check that is
looking at nothing: the log said the watchdog was answering every
minute, and it was — it just was not the copy that was meant to be
there.

**—— And it was stopped and started again, and it has the flag now, and
the services were answering all the time it was being done.**

**—— And the same thing happened when it was looked for: six processes
answered, and three of them were the commands that were looking. A
thing that is there and a thing that is known to be there are the same
shape in a process list as they are in a document.**

**—— And so there is now a check that says whether the watchdog that is
running is the one from this repository, and running it with --loop and
--pause-file. And the first version of that check cried wolf: it
looked at every flag the script has, and a flag with a default is a
choice — --once, --gateway, --asr and --check-only say what this run
should do, and a run without any of them is the ordinary one. Only the
ones without a default are something the run cannot do without.

**—— And it was tried: the watchdog was stopped and an old copy was
started, and the check caught that. And then the right one was started
again, and the services were answering all the time.**

**—— And three things were checked in the morning, and they are three
different things that have to agree:**
`
the running code and the code on the disk: they are the same as far as
  what runs, and the commits are different only because the changes
  were documents and scripts
the extension: nothing in it was touched today, apart from the file
  the tests write
the published zip: it is thirty-six files behind, which is a true fact
  and it is the one a person unpacks when they install for the first
  time
`

**—— And the services were down for twenty-six minutes in the afternoon,
and nobody knew, and the reason is the shape of the whole day:**
`
the watchdog's log said the gateway was answering every minute
and the log stopped being written at 15:39 and the process was gone
the gateway and the ASR were gone as well
and the documents said the watchdog checks every sixty seconds
`
**—— And the reason is that the watchdog was started by a command in a
session, and a process started that way lives only as long as the
session that started it. It died twice in one afternoon, and both times
it was found by looking at the processes and not at the log.**

**—— And so it is a task now, and not a process:**
`
the task scheduler runs it every minute
the command is in scripts\start-the-watchdog.cmd, because the scheduler
  will not take a command longer than 261 characters and the full one
  with the paths does not fit
and it was checked by waiting two minutes: it was still there, and the
  log was still growing, and the services were answering
`
**—— And this is the first thing in the owner's list, and it is now
known to be needed: the watchdog has to survive the session that
started it, and the task does that without an administrator.**

**—— And a change to the words a check prints broke a test, and it was
the encoding:**
`
the check for the shape of a day's page started printing a dash, and
the test that calls it read the output with whatever encoding the
machine has, and this machine's encoding cannot read that character
and the test crashed
`
**—— And the places that read the output of a program now say which
encoding they read it as. And one of them was safe by accident — it read
Chinese and this machine's encoding happens to be Chinese — and now it
does not depend on that.**

**—— And the check for the shape of a day's page was renamed, because it
looks for five things and its name said one:**
`
it was called the check for a day's page having a size
and it looks for five things: a page past the limit that does not say
  where the rest is, two sections with the same name, the morning after
  the rest of the day, a top that does not say what was still open, and
  a number at the top of a section that is not the number of items in
  the list below it
`
**—— And a thing called one thing and doing another is the same shape as
a check that says two things and does four — and the file that refers
to it was changed with it, and the page for today was changed with it,
and the pages before it were not, because they are history.**

**—— And the index said seventeen documents and there were twenty-two, so
the check for the counts that go out of date looks for that too now:**
`
the index links to twenty-two of the .md files in the folder, and it
does not count itself
`
**—— And it was tried: the number was changed back to seventeen and the
check found it.**

**—— And the number at the top of the morning section was wrong twice
before it was right, and now it is checked:**
`
it said eight, and then ten, and both of those were guesses
the list below it had had four items in it since it was written
the number has to say how many are in the list and not how many things
  were found during the day
`
**—— And the check counts the items by the blank lines between them,
because a line that starts with an arrow is where one of them ends but
not every item has one — the fourth one ends with its own words. And it
was tried: the number was changed to ten and the check found it.**

**—— And the task that runs the checks by itself was told three more
things, and each of them stops it from writing something that is wrong:**
`
where to write: in the section for the morning or the one for the rest
  of the day, and not in a new section — a section says one thing
that "today is the same as yesterday" goes in that section and is not a
  new section of its own — a command that runs every day and writes the
  same thing every day is noise
and to look before it adds the page to the index, because two links to
  the same place look like a mistake
`

---

## The one thing to remember

**The day has just started, and everything it opened is in the list of
the things that need a human, in the owner's own copy of it as well.**

**—— And the shape of this page was written before it was needed, so
that the task that runs the checks could open it by itself:**
`
docs/A-NEW-DAY.md
`

**—— And the thing that was learned over two days is the thing to
carry over:**
> **A thing that is there is not the same as a thing that is known to
> be there.**
>
> A number without its reason, a check that ran nothing, a list that
> named what to run instead of finding it, a list that existed on one
> machine only, a page that grew past the limit that the next day set
> for it, and a command that was in a document but not in the list that
> the person was holding.
