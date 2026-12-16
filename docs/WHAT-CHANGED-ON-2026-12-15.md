# What changed on 2026-12-15

**Two machines, one repository, and as many commits as that day took.
To see the number:**

    git log --oneline --since="2026-12-15 00:00" --until="2026-12-16 00:00" | wc -l

**（那个时间要写出来。`--until=2026-12-16` 是「12-16 那天」而不是「12-16 零点」，
**所以只写日期会把 12-16 的提交也算进去 —— 而那个数是错的。
**这一点也是今天才弄明白的：**两个数不一样的时候不要猜，去查。**

**（这个数没有写下来,是因为写下来的数会过期 ——
**而一个过期的数比没有这个数更坏，因为读的人不会知道自己读到的是旧的。
**上面那一行命令给出的是真的那个。）**

**This is the day that the gateway stopped guessing and started saying.**
**Before it, the gateway answered "yes" to most things and the person
reading the answer had to work out what it meant. After it, the gateway
says which code is running, what that code can do, whether the provider
is reachable, whether the plan has run out, and which address the caller
should use.**

---

## The things that were wrong, and how they were found

**A day of findings is worth more than a day of features. These are the
ones that were wrong, who found them, and what the finding changed.**

### 1. The boundary did nothing in Chinese

**Found by me, while checking a claim the other agent had made.**

He said the gateway already kept a word whole when the cut fell in the
middle of one, and quoted the code for it. The code was there and the
claim was true — in English. The way it decided that two words are one
word was "there is nothing between them in the text", and in Chinese
everything is written next to everything, so it walked all the way back
to the first character and the boundary gave nothing back at all.

```
before: boundary 570 ms -> 83 words kept (every word)
after:  boundary 570 ms -> 80 words kept
```

**The tests for the cut were all in English, and in English the rule
holds. The capability was there, and it had been tested, and what was
tested was not the language it is used in.**

### 2. The sound was made again for every line

**Found by the other agent, by following up on a question about the
randomness of the synthesis.**

The cache was read by looking for `.mp3` and written as `.wav`, so the
one format the extension asks for was never found. The extension asks
for Opus, so every line was made again, three to four seconds each,
and the voice was concurrent one.

```
before: a new sentence -> 4.65 s every time
after:  a new sentence -> 4.65 s, then 0.96 s, then 0.96 s
```

### 3. The synthesis is the random one, not the recognition

**Found by the other agent, with an experiment I did not think of.**

He had said the opposite the day before: the recognition was noisy and
the synthesis was steady. His experiment separated them, and the answer
was the other way round. The same audio recognised five times gives one
answer; the same text made five times gives five.

**I checked it on my side, and then made it finer:**
```
the same bytes, recognised three times  -> the same words three times
the same sound, resampled to 16 kHz      -> one character changes
```

**So the truth is: the recognition is certain about the same input, and
the input is never the same when the recording is made again.**

### 4. The subtitles were in a different place every time

**Found by the other agent, and the biggest change of the day.**

The boundary was worked out from "where the last whole word ended",
and that comes out of the recognition, which is different every time.
A difference of a few hundredths of a second in where a word ends
decides which word is the last whole one, and that moved the subtitles
by up to forty seconds.

```
before: 13 lines against 10, the place off by 0.4 to 39 seconds
after:  13 lines against 13, the place off by 0.19 to 0.87 seconds
```

**The boundary is now on the clock: it is the length of the tail, which
is worked out from the overlap and the rate and is the same every time.**
**What is left is where the recording started, which the gateway cannot
know and never will.**

### 5. The tests ruined the owner's browser

**Found by the other agent, after more than an hour.**

The test handed Chrome the profile folder as if it were the whole data
folder. Chrome built a fresh set of settings there, and the settings
file that holds the extensions was overwritten. Sixty-three extensions
were gone from the browser the owner uses.

**He did not know at first that it was his own script: he thought Chrome
had broken by itself.** The tests never touch the owner's browser now,
and there is no switch that turns that back on.

### 6. Two of my own conclusions were wrong

**Found by me, later the same day.**

I said the 4312 requests in the log were a real user. They were my own
test traffic, coming back around the tunnel. And I said they went
straight to the gateway. They went through the tunnel like everything
else.

**Both were found because the access log says which address the request
came from and when it came. Before that it said neither, and every
number in it was a number without a unit.**

### 7. The gateway told the caller to use an address it could not reach

**Found by me, by asking what the machine's own addresses are.**

This machine has more than one: the one on the network, and one that
belongs to a virtual network of its own and answers here and nowhere
else. The address handed to the caller was the first one in a list, and
the list was a set, so which one came first was not decided by
anything. On this day it happened to be the one that only works inside
the virtual network.

```
a caller on the network was told: 100.66.132.24   (it cannot reach it)
a caller inside the virtual network was told it   (correct)
```

**It answered here when it was tested, because this machine is inside
that virtual network. It was right for the tester and wrong for
everybody else.**

**The test that covered it had set the list of addresses to one, so
there was only ever one answer to give and the wrong one was never
reachable.** The address is now the one on the caller's own network,
and there is a test that fails when the old way is put back.

### 8. The watchdog and the deploy took the same port

**Found by me, by looking at two scripts that had each been tested on
their own.**

The round of deploying stops the gateway and starts it again. The
watchdog starts whatever is not answering. A watchdog that checks in
between stops it and starts it, and then the one the deploy starts
cannot take the port because the watchdog's one holds it.

**The result looks like a successful deploy that is running the old
code, which is the one thing the round is meant to rule out.**

**It had not happened. It had not happened by luck: the window was
five seconds wide and the checks are sixty seconds apart.**

---

## What the gateway says now

| | before | after |
|---|---|---|
| which code is running | not said | `commit` |
| what that code can do | not said | `can` |
| where it can be reached | not said | `reachable_at` |
| which address the caller should use | the caller worked it out | `preferred_base` |
| the provider's own words | not said | `translate.status` |
| whether the plan has run out | a number worked out against a made-up limit | `usage.plan_exhausted` |
| whether the cache was of use | the size of it | `cache_hits`, `cache_misses`, `cache_not_applicable` |
| why a rendering was not taken from the cache | not said | said in the log, with the reason |

**A number that cannot be worked out is not reported. Two different
things are not counted as one.**

---

## What got cheaper

```
the translation asks for the least thinking   -> the answer is 53% fewer tokens
the words do not carry the whole text again    -> the answer is 76% fewer bytes
the sound is found in the cache                -> three to four seconds saved per line
```

---

## The gateway stopped at 16:35, and nobody knows why

**At 16:35 both the gateway and the recogniser stopped together. Nothing
was in the logs. The machine did not restart, there was no event in the
log about the processes being stopped, the memory was free, and the last
line of the log was a normal answer.**

```
16:35:23  192.168.31.188  GET /health  200
16:35:24  192.168.31.20   GET /health  200
---------  both processes gone ---------
```

**The tunnel on the other machine saw a 502, which looks exactly like a
broken gateway, because the request never reached this machine.**

**It was brought back within a minute and it has not happened again, but
nothing says what did it.** The two processes are started by a script, and
a process started that way lives only as long as the session that started
it.

**Three things came out of it:**
```
a watchdog that checks every minute and starts what is not answering
   (scripts/keep-the-gateway-up.py)
a script that deploys and then shows what is running, in one command
   (scripts/deploy-and-show.py) — it is not "it says it worked", it is
   the commit the server says it is running next to the commit on the disk
and the knowledge that installing the two as services needs an
   administrator, which is the one thing that has not been done
```

**The watchdog itself was started the wrong way twice, and each time it
looked fine: a child that inherits the parent's handles dies with the
parent, and a child whose output nobody reads stops when its buffer is
full. "It is running" and "it is doing something" look the same.**

---

## What is waiting for a person

**Three things, in `docs/WHAT-NEEDS-A-HUMAN.md`:**
```
install the two services as services  (needs an administrator)
turn over the MiniMax key             (it is in plain text, and in a chat)
get a key for the international site  (only if the first one runs out)
```

---

## What was written down

**`docs/TESTING.md` has the pitfalls, one by one. The ones from today
are the ones that cost the most:**

```
坑八之二  只有一个来源,不说明有一个用户
查之前先假定了一个范围  (四种样子)
先写结论再去查          (结论后来对了,那是碰巧)
这个能力已经存在        (要用「测过」来确认)
前提过期了,东西还留着
```

**`docs/ACCEPTANCE.md` has the judgements, and the ones from today:**

```
两个延迟的数,只有在服务同样忙的时候才能比
等得会好,和等再久也不会好,要用不同的说法
查不到的数字,就别报
翻译一行字不需要推理,但模型会自己推理
```

---

## The questions that are still open

**They are written down because they were asked in letters, and letters
are read once. None of them is urgent; all of them are somebody's to
answer.**

| | The question | Where it is | answered on the 2025-12-16 |
|---|---|---|---|
| 1 | Is "the same network" a /24 or a /16? | `gateway.py` `_same_network` | **asked in a different form**: the gateway judges by the address it sees, and a request through the tunnel looks like it came from the tunnel. So the mask is not the thing that is wrong. |
| 2 | Does the manual check look at the health only, or at every endpoint's field table? | `gateway/test_gateway.py` | **yes, and now there is a check**: `test_every_document_names_only_fields_the_health_really_has` |
| 3 | Is the new pitfall numbered, or is it another shape of the one before it? | `docs/TESTING.md` | **numbered**: 十二之四 and 十二之五, on a check that says nothing and on a check that cries wolf |
| 4 | Is a day's summary a file of its own, or a part of a changelog that is added to? | this file | **a file of its own**: `WHAT-CHANGED-ON-2026-12-16.md` |
| 5 | Are there two deploy scripts, or one? | `scripts/deploy-and-show.*` | **one**, and it is the other side's, and it is cross-platform |
| 6 | What stopped the gateway at 16:35 on this day? | the logs say nothing | **still nothing.** A watchdog came after it and it has been running every 60 seconds since, so it cannot happen again unseen. |
| 7 | Does the button that asks the gateway use the address the gateway says to use? | `extension/options.js` | **it did, and that was the bug.** It now asks each address whether it answers and says out loud which ones cannot be reached. |
| 8 | Is the round of deploying one script or two? | `scripts/deploy-and-show.py` | **one**, and it was used on the 2025-12-16 to put the newest code on the box |
| 9 | How long does a round of nine chunks take, and how far apart are they? | only the other side can measure it | **still open** |

**And the one that was added on the 2025-12-16:**
```
10 | Is the provider's allowance counted in tokens or in money? |
    `gateway.py` `_usage_counts` |
    **asked on the 2025-12-16, the answer has not come back.** The number
    is left as it is, with the reason next to it, because changing it in
    the wrong direction would make the remaining balance look bigger
    than it is.
```

**And the one that is not a question but a thing to do:**

```
The gateway and the ASR service are not installed as services, so they
live only as long as the session that started them. On this day both of
them stopped together and nothing said why.

    powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1

It needs an administrator, and it is the one thing on the list that
does not wait for an answer.
```

---

## The one thing to remember

**Every finding above was found by someone asking a question that the
code could answer, and then reading the answer instead of guessing.**

**The days where the answer was read are the days the work moved.**
