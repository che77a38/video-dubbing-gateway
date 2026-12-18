# The documents, and which one to read

**Twenty-two documents. This is which one to read for what.**

---

## I want to use the gateway

| | |
|---|---|
| **How do I call it?** | [INTEGRATION.md](INTEGRATION.md) — every endpoint, every field, every parameter |
| **Which paths exist?** | [GATEWAY-PATHS.md](GATEWAY-PATHS.md) |
| **What does the health say?** | [INTEGRATION.md](INTEGRATION.md#17-get-v1health--状态) |

---

## I want to set a machine up

| | |
|---|---|
| **Windows, from nothing** | `scripts\setup-windows.ps1` — it prints what to do at the end, including the thing that is easy to miss |
| **Mac, from nothing** | `scripts\setup.sh` |
| **Windows, as services that come back by themselves** | [WINDOWS-SERVICE.md](WINDOWS-SERVICE.md) |
| **The recogniser on its own** | [ASR-DEPLOY.md](ASR-DEPLOY.md) |
| **The whole thing, the long version** | [DEPLOY.md](DEPLOY.md) — *this is the guide from the beginning; it says so at the top* |
| **The token** | [DEPLOY-TOKEN.md](DEPLOY-TOKEN.md) |

---

## I want to check that everything still works

`
python scripts/run-every-check.py
`

**It runs the gateway's tests, the scripts' tests and the fault
injection, and says how many each part had.** Nothing else runs
everything, and a number without the name of the part next to it does
not say what was run.

---

## I want to know what changed, and what is wrong

| | |
|---|---|
| **What happened on a day** | [WHAT-CHANGED-ON-2026-12-15.md](WHAT-CHANGED-ON-2026-12-15.md), [WHAT-CHANGED-ON-2026-12-16.md](WHAT-CHANGED-ON-2026-12-16.md) and its [second half](WHAT-CHANGED-ON-2026-12-16-PART-TWO.md), [WHAT-CHANGED-ON-2026-12-17.md](WHAT-CHANGED-ON-2026-12-17.md), [WHAT-CHANGED-ON-2026-12-18.md](WHAT-CHANGED-ON-2026-12-18.md) — and how to start a new one: [A-NEW-DAY.md](A-NEW-DAY.md) |
| **What is waiting for a person** | [WHAT-NEEDS-A-HUMAN.md](WHAT-NEEDS-A-HUMAN.md) — and the owner's own copy of it, in Chinese: [待办-四件事.md](待办-四件事.md) |
| **The pitfalls, one by one** | [TESTING.md](TESTING.md) — how to write a test that is really testing something |
| **The judgements, one by one** | [ACCEPTANCE.md](ACCEPTANCE.md) — how to say whether something is right |

---

## I want to work on the extension

| | |
|---|---|
| **How do I use it on a site?** | [BILIBILI-USAGE.md](BILIBILI-USAGE.md) |
| **What went wrong on that site** | [BILIBILI-NOTES.md](BILIBILI-NOTES.md) |
| **How the boundary between two recordings is worked out** | [CHUNK-BOUNDARY.md](CHUNK-BOUNDARY.md) |

---

## I am the agent on the other machine

| | |
|---|---|
| **What to deploy** | [REMOTE-AGENT-BRIEF.md](REMOTE-AGENT-BRIEF.md) |
| **How to put it behind the tunnel** | [REMOTE-AGENT-HANDOFF.md](REMOTE-AGENT-HANDOFF.md) |
| **The old version of that** | [AGENT-DEPLOY.md](AGENT-DEPLOY.md) |

---

## The four that are worth reading even if you do nothing else

```
TESTING.md      怎么写一个真的在测的测试
ACCEPTANCE.md   怎么判断一件事是对的
INTEGRATION.md  怎么用它
WINDOWS-SERVICE.md  这台机器上那两个服务到底是什么
```

**The first two are the rules that came out of a day of things being
wrong, and they are written so that a person who was not there can use
them. The third is the reference. The fourth is what a person on this
machine needs to know about this machine.**
