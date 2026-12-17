# What changed on 2025-12-16, part two

**This is the second half of the page for the 2025-12-16. The first
half is [WHAT-CHANGED-ON-2026-12-16.md](WHAT-CHANGED-ON-2026-12-16.md),
and it stops where the other side answered.**

**—— And the split is there because the page went past the limit that
the next day set for it (700 lines), and a page that grows without a
limit stops being a day's account and becomes a pile.**

---

## What the other machine changed, and what it taught

**He answered, and he was right about two things that I had wrong.**

`
what he runs: not the zip in release/, but a dist/chrome he built
  himself from the source, and it matches the repository byte for byte.
  The zip in release/ is the one a person unpacks when they install
  for the first time. Both are real. I took one for the other.

and the button's bug was real after all: I was wrong that it was not
on his machine.
`

**And he found the deeper thing, which was not what I had:**
> **The gateway judges by the address it sees, and a request through the
> tunnel looks like it came from the tunnel.**

**So same_network says something about the connection and not about
the person who asked. And the fix he made is the right way round: ask
each address whether it answers, and say out loud which ones cannot be
reached.**

**—— And the suggestion this side had written — "believe same_network" —
is the wrong way round, so it was removed.**

**And two of the guards he wrote did not work here:**
`
the escape hatch said LUMEO_ALLOW_BIG_DELETION=1 and the script never
  looked at that variable, so a deletion that was meant could not get
  through at all
and the hook said python, and python here is a Python 2.7, so the
  guard could not run — and a commit went through a guard that was not
  there. To git it looked the same as a guard that had stopped it.
`

**—— And that last one is the shape of the day once more:**
> **A guard that stops a commit and a guard that is broken look the
> same from the outside. The difference is only visible when it is
> tried.**

---

## Two copies of the same source, and nothing that keeps them in step

**The extension lives in two places:**
`
the upstream clone on the machine that builds it:  lumeo/
the copy in this repository:                       extension/
`
**And they are kept in step by hand. scripts/build-extension.sh builds
from the first and copies the zip into 
elease/; nothing checks that
the two trees are the same.**

**This was checked for today's change, and it was complete:**
`
lib/audio-utils.js   askAnAddress()        there
options.js           the button using it   there
tests/audio-utils.test.mjs  the test for it there
`

**—— But the check that was done on the other machine does not catch
this: it compares the repository's copy with the build that machine
made, and both of those are on that machine. A change that was made in
lumeo/ and not copied over would not be noticed by it.**

**—— So the shape of the day, one more time:**
> **What was compared was not the thing that mattered. The two things
> that were compared were both on one side of the gap.**

---

## One place where the number does not say what it means

**The health endpoint reports:**
`
"billed_tokens_estimate": fresh_prompt + completion + reasoning
`
**And the name says "billed tokens", but the number is the one where the
cached tokens are counted at the full price instead of the price they
were actually charged at.**

**—— Is that right? It depends on what the provider's allowance
counts, and this side does not know that:**
`
if the allowance is a number of tokens -> the cached ones are tokens
  too, and this number is right
if the allowance is money -> the cached ones were charged at a tenth,
  and this number overstates what was used
`

**So the number is written down with its reason next to it, and the
reason says that the question is open. It is not changed, because
changing it in the wrong direction would make the remaining balance
look bigger than it is.**

**—— And this is what the rule about a tool that can only judge half
of what it is asked about looks like when it is about a number and not
about a tool:**
> **A number that depends on something nobody checked has to say so
> next to it.**

---

## The name in the commit is not always the person

**The commits of the 2025-12-16, by author:**
`
42  che77a38   this side
 2  DSH Agent   this side too, under another name
 2  ZEROKO14    the other side, and both of them are merges
`

**And the three extension files with the button that asks each address
whether it answers — those were written by the other side, under the
name DSH Agent.**

**—— So "whose code is this" is not answered by the person's name.**
**It is answered by the author in the history, whatever that says.**

**And this matters today because two thirds of the mistakes came from
mixing up what runs where and who wrote what:**
> **The rule about asking whose code it is before reporting a bug is
> only worth anything if the answer is read from the history and not
> from a guess about who did what.**

---

## The last three of the day, which happened after midnight

**—— The day turned over while the work was going on, and the work
belongs to the day before, because that is when it happened.**

### One check was written and never ran

`
scripts/test_the_measured_numbers_say_when.py
it was put in the folder pytest runs in
-> pytest collected it and found no test in it
`

**—— And it looked like it was running, because its name was in the
list of what ran.**

### The one command now finds the checks instead of naming them

`
a new check does not have to be added to a list to be run
`

**—— And running them that way showed four things that were not known
before:**
`
the running-code check needs an address, and without one it prints its
  own help — and the words inside that help read like a finding
the simplified check needs OpenCC, which is not installed here
the speech check needs a key and a file
the cache check asks the provider eight times, and this command runs
  every day
`

**—— The first one was given the address it needs. The other three say
why they are left out, because a check that cries wolf is worse than no
check.**

**—— And the one that was given the address found a real thing: a
change that was on the disk and not in the server, from this side's own
work. That is what it is for, and it had never been given the chance.**

### And then a check for the checks

`
scripts/test_the_checks_are_really_run.py
`

**—— It looks for the two shapes: a file that pytest collects with no
test in it, and a check that is run without the thing it needs.**

**—— The first time it ran it found two things: one rule of this side's
that was too strict, and the change that was not deployed. The first
was dropped and the second was deployed.**

**—— And the three things that are not the same:**
> **A check was found. A check was run. A check was run and it said what
> it saw. The third one looks like the first one.**

---

## The things that are worth taking away

**The day was mostly small things. These are the ones that changed how
the work is done, and each of them is in the document where that kind
of thing lives.**

`
1. 报了一个数,就要把原因放在旁边
   ACCEPTANCE.md 十一
   A number that is reported without the reason next to it is half a
   report, and half a report looks like a conclusion.

2. 没有判据的时候,工具要说出来
   ACCEPTANCE.md 十二
   A tool that can only judge half of what it is asked about has to say
   that, rather than looking like it knows.

3. 写下来的数会过期
   ACCEPTANCE.md 十三
   An out of date number is worse than no number, because whoever reads
   it does not know it is old.

4. 你测的是「这台机器上的这个目录」,不是「那个东西」
   TESTING.md
   A fresh clone is what a person setting a machine up gets, and it is
   not the same as this machine's checkout.

5. 一个检查一直报「0」,你分不清它是「没问题」还是「它根本没在看」
   TESTING.md 十二之四
   And a check that cries wolf is worse than no check, because a check
   that is not looked at is a check that is not there.

6. 一个没被试过的修复,只是一个信念
   (this page, above)
   The fix for the watchdog taking the port was made at 21:40 and the
   next real deploy was at 03:36. For six hours it was a belief.
`

**And the shape they all have:**
> **They are all the same sentence: the thing that was checked was not
> the thing that mattered.**
>
> The number was there but not the reason. The tool was there but only
> half of it. The number was there but stale. The test was there but in
> the wrong place. The check was there but looking at nothing. The fix
> was there but never tried.

**And the two that are not rules but are worth the same:**
`
7. 发现一个 bug 之前,先问「这是谁的代码」和「它在谁那里跑」
   (the other side's correction, in the middle of the day)
   A bug that is in the repository is not a bug on the other machine, and
   the other way round. The button was mine, it was on his machine, and
   it was real there.

8. 被比的那两个东西,都在缺口的同一侧
   (this page, above)
   The extension lives in two trees. The check that was done compared
   two things that were both on one side of the gap.
`

**—— 而第七和第八**是同一句话的两半**:**
> **一个东西在哪儿,和它对谁有影响,是两件不同的事。而今天我一次又一次
> 把它们当成了一件。**

## The one thing to remember

**The other side of this project was sent fourteen letters in nine hours
on the 2025-12-15, and answered one.**

**The rule that came out of that:**
```
A letter is sent when this side did something that changes what the
other side sees. Everything else goes into the repository, where it can
be read whenever there is a reason to.
```

**A finding that is written down is read once and can be found again.
A finding that is sent in a letter is read once and then it is gone.**

**And on the 2025-12-16 the rule grew a second half, because five of the
letters that day were corrections:**
`
a letter that says "this side did something that changes what the other
side sees"

and the second kind:
a letter that says "the last letter said something that is not true"
`

**The second kind is not padding. It is the one that matters most,
because the reader takes the first letter as true and acts on it.**

**—— And the test of whether a correction is worth sending is the same
as the test of the first kind:**
> **Does the other side see something different because of it?**
>
> On the 2025-12-16 three of the letters were corrections, and two of
> those were about the same thing: the other side was told a bug was on
> their machine when it was not, and then was told it was after all.
> Both changed what they would do about it.**
