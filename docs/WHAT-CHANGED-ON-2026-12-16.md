# What changed on 2026-12-16

**The day after. The gateway was checked across the midnight and one
thing was found, and one thing was made clearer.**

---

## The check across the midnight

**The first thing after a day is to check that what was sealed away is
still there, because a thing that was running yesterday is a thing that
was running yesterday's code.**

```
the running code and the code on the disk : the same
what runs (gateway/, extension/)           : not one byte different
the watchdog                               : a copy of today's code
```

**It was all right, and not by luck:**
```
The watchdog that was running had been started before the marker was
added, so it did not know about the marker. It was restarted, and the
new one knows.
```

**That is the same thing the gateway has with its commit, and it is
worth remembering in both places: a running process runs the code it was
started with, not the code on the disk.**

---

## The count in the sealed day was wrong

**The summary of the 2025-12-15 said fifty-three commits. It was
sixty-two.**

**Not because the commits were not there — the number was written down
at nine in the evening and nine more were made after it.**

**A number that is written down goes out of date, and a number that is
out of date is worse than no number, because whoever reads it does not
know that what they are reading is old.**

**The number now says that it is the number at the end of that day.**

---

## One field that a person can read

**The health said when the gateway started, and it said it as a number
of seconds since 1970.**

```
"started_at": 1797340610.7092
```

**A number without a unit is not a number. Nobody reading it knows
whether it is seconds, milliseconds, or something else, and getting it
wrong is invisible.**

**Now there is the same time written out next to it:**
```
"started_at_readable": "2025-12-15 21:16:50 CST"
```

**And the test that compares the manual with what the health answers
caught that the manual had not been changed — which is the third time
today that test caught exactly that.**

---

## The clone, and what it found

**Everything was tested in this machine's checkout. A fresh clone is a
different thing, and it is the thing a person setting a machine up gets.**

**So a clean clone was made and the scripts were run from it. Three
things came out of that:**

`
the scripts work from a clone: the paths they use are worked out from
where the script itself is, so a clone knows about the clone and not
about this machine

five one-off probes were in the root of the repository, where the files
that are meant to be run are. They point at one machine and they are
used by nothing. They are now in a folder of their own, with a note.

and the setup scripts told a person to start the two services by hand
and said nothing about what that means: a process started by hand lives
only as long as the session that started it. So a machine set up from
the README got a service that was gone after a restart.
`

**The lesson is the one of the day, in a new shape:**
> **Everything was tested in this machine's checkout. A fresh clone is a
> different thing.**

**And it is the same as the shape of the two bugs found in the evening:
> right for the tester, wrong for everybody else.**

---

## The marker, in the field

**The fix for the watchdog taking the port during a deploy was made at
21:40 on the 2025-12-15 and had not been tried against a real deploy
until 03:36 on the 2025-12-16.**

`
03:36  the gateway was deployed. The watchdog had been running for
       three and a half hours and had not taken the port.
`

**Nothing was reported, because nothing went wrong. A fix that is
never tried is a fix that is only a belief, and this one had been a
belief for six hours.**

**And the three things that are running were checked by hand:**
`
the ASR service   started 17:07
the watchdog      started 00:05
the gateway       started 03:36
`
**One of each, and nothing extra.**

---

## A number without the reason next to it

**The round of deploying said "the gateway did not answer", and left the
reason in the log where it had to be looked for. The launcher can also
fail outright, and that was not noticed at all, because the exit code
was thrown away.**

**It is a shape of the rule of the day, turned the other way round:**
> **A number that cannot be worked out is not reported. And a number that
> is reported without the reason next to it is half a report.**

**Now the round says the launcher's exit code, and when the gateway
does not come up it shows the last lines of the log with it.**

**And the pull failing does not stop the service: the round returns
before it touches anything that is running.** That was checked by
leaving a change uncommitted on purpose, and the round stopped where it
should.

---

## A rule in a document, and then a check for it

**The rules of the day were written into the two documents where the
rules live. A rule that is only written down goes soft: nothing says
that it is still there.**

**So a check was written for one of them: every document names fields
the health really has. It found two things at once —**
`
a paragraph that was in a document twice
a field that records when the plan ran out, which is only there after
  it has run out. A document that names such a field is not wrong about
  it, but it has to say that the field is sometimes there.
`

**And the check itself was checked, and it took three tries before it
noticed anything:**
`
the first three times it passed, and each time because the thing that
was changed did not change the file: the shell ate the backticks, so
what went into the file was a character that is not a backtick
then because the rule was looking for a name inside backticks with
  nothing else in them, and the documents write usage.plan_exhausted
then because the rule was looking for "the health has it and the
  document does not", and not for "the document names one it does not
  have"
`

**That is the shape of the day, one more time:**
> **A test that passed because the change did not happen is not a test
> that passed.**

---

## What was not done, and why

**Two things were left for a person, and both need an administrator:**
```
install the two services as services
start the watchdog when the machine starts
```

**They are written down in `docs/WINDOWS-SERVICE.md` and
`docs/WHAT-NEEDS-A-HUMAN.md`.**

---

## Twenty tests that had never been run

**The gateway had 121 tests at the time (it has one more now — the
number is not written down here on purpose, the command is at the end
of this section), and the fault injection says 13 of them notice a
fault. The numbers looked complete. But there were twenty more tests
in scripts/, and they had never been run by anything.**

**Two of them failed, and the reason was worth more than the failures:**
`
pypinyin was not installed, so the tool that uses it ran anyway and
gave an answer. Only half of it was a real judgement: whether two
words are said alike was always answered "no", so a word the
recogniser heard wrongly was always counted as the voice saying
another word.

Half a judgement that looks like the whole of it is worse than no
judgement, because nothing looks wrong.
`

**So the tool now says it out loud when the library is not there, and
there is a test that says the tool has to say it.** The test was
checked by taking the sentence away: it failed, and then it passed
again.

**And the rule is in ACCEPTANCE.md, as the other side of "a number
that cannot be worked out is not reported":**
> **A tool that can only judge half of what it is asked about has to
> say that, rather than looking like it knows.**

**—— And the count itself is not written down, because it changes
when a test is added. The command is:**
```
python scripts/run-every-check.py
```

---

## The published extension was five days old, and nobody knew

**The check for that was written because of the button.** The button
was found in the repository and not in the zip that the other machine
runs, and following that thread turned up the whole of it.

`
the published zip: built on the 10th
forty files, thirty-six of them different from the ones in the
  repository, and two that the repository has and it does not
the changelog of the extension: says "Unreleased"
the build metadata: gave a version and a checksum, and both were true,
  and neither said how far behind the published thing was
`

**So the other machine was running an extension without the Bilibili
support, without the caption work, without the new gateway client,
and without the button.**

**And nothing said so. That is the shape of the day again:**
> **What was tested was this machine's checkout. What was published was
> something else, and the two are not the same thing.**

**The build still works — a zip was made here and it has two more files
than the published one — so the gap was not a broken build. It was a
build that was not run again.**

**So there is a check now:**
`
python scripts/check_the_release_is_current.py
`
**and it is part of the one command that runs everything.**

---

## A test that was looking in the wrong place, and the bug it was meant to catch

**Three of the extension's tests were skipped, and one of them was
skipped for the wrong reason: it stubs the fetch and never touches the
gateway, but it was held back until the live gateway was set.**

**So it was run, with a gateway and a piece of speech taken from the
narration of the video, and it failed. And the thing it failed on was
real:**

`
the caller sends the previous lines as the context
the gateway put them in the system message
the system message is different with every chunk
so the provider's prompt cache never hit at all
and the long fixed instruction was billed again with every chunk
`

**And why nobody knew: that test was written to catch exactly this,
but it looked at a /chat/completions request. Since the 13-12 the
extension asks the gateway for the recognition and the translation
together, and the gateway builds the message — so that request never
happens, and the test was checking a path that nothing walks.**

**So it now looks at what the extension actually sends, and it runs
always. And the gateway has a test of its own, where the message is
built now. Both were checked by putting the fault back in.**

**—— And it is the shape of the day again, one more time:**
> **What was tested was not the thing that mattered. A test that looks in
> the wrong place passes for as long as it is there.**

---

## How the cache actually counts, measured against the real provider

**The fix was made on the reasoning that the system message has to be
byte-identical from one chunk to the next. That reasoning was right,
and it was not the whole truth either, and the difference was found by
asking the provider and reading what it said back.**

`
the same request twice, the context in the system message:
  the 1st time: prompt=503  cached=128
  the 2nd time: prompt=503  cached=448
  the 3rd time, with a different context: prompt=503  cached=189

the same request twice, the context in the user message:
  the 1st time: prompt=497  cached=128
  the 2nd time: prompt=497  cached=496
  the 3rd time, with a different context: prompt=497  cached=128
`

**So the provider counts a prefix, and the prefix starts at the front.**
**Whatever changes before the end of the line takes the rest of the line
with it, and whatever changes at the end only takes the end.**

**And a number came out of this — and the first one was wrong.**
`
the gateway's own default system message: about 119 tokens
  (that was worked out by dividing the characters by 3.6)
what the provider actually counted: 287 prompt tokens, 128 of them cached
`
**So the message is longer than it was thought to be, and it does reach
the cache. **The provider caches in blocks of 128, so the fixed part
that fits in one block is cached and the rest is not.**

**—— And the caller that sends a longer one caches more of it: 408
against 256. So the length of the fixed part decides how much of it is
cached, and the rule about what has to stay the same does not say
anything about that.**

**—— And then the numbers stopped being reliable, and that is worth
saying as much as the numbers were:**
`
the same request, asked three times with a context that grows:
  the context at the end of the system message:  128, 256, 189
  the context at the start of the user message:  128, 256, 256
  the context at the end of the user message:    189, 128, 189
`
**The same shape of request gave a different answer each time. So how
much is cached is not decided by the shape of the request alone — the
provider's own blocks and what it keeps decide it.**

**Which leaves the one thing that is certain:**
> **The system message has to stay the same from one chunk to the next.
> That part is not a guess: a system message that changes every chunk
> cannot be cached at all, whatever the provider does with the rest.**

**And the number that came out of this — that the gateway's own message
is 287 tokens and not the 119 it was guessed to be — was itself a guess
that was corrected by asking the provider.**

**—— So the shape of the day, one more time, and now about numbers:**
> **A number that comes from a provider is not the same as a number that
> comes from a formula, and a number that comes from a formula about a
> provider is not a number at all.**

**—— So the fix stands, and there is something else on top of it that
is worth a decision of its own: making the gateway's own message long
enough to be worth caching.**

**—— And the lesson of the measurement:**
> **A rule about what has to stay the same is right, and the amount it
> saves depends on where the changing part is and how long the fixed
> part is. Neither of those is in the rule.**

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
