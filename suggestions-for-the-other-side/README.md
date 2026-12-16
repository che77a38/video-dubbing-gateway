# Suggestions for the other side

**Patches that were not applied, because the files they touch belong to
the other machine's agent.**

**They are here so that the work is not a letter that is read once, and
so that the other side can look at a patch instead of reading a
description of one.**

---

## `the-button-that-asks-the-gateway.patch`

**What it is about.** The button that asks the gateway which addresses
can reach it fills the fallback address with the first address of the
list that is not the one already in the box.

**Why that is wrong.** The list holds every address the machine has, and
which one comes first is not decided by anything. On this machine the
first one was the address of a virtual network of its own, which only
works for a machine inside that network. The fallback was filled with an
address that could not be used.

**Why it did not show.** The main address was the tunnel, which was the
quicker one, so the broken fallback was never used. It would have shown
the day the tunnel stopped working: the fallback that was there would
not have been a way in.

**The patch.** The gateway says which address the machine that is asking
can reach, and it says so in `preferred_base`. That is one address and
it is the right one. When the caller is not on the same network, the
only way in is the tunnel, and an address on the local network cannot be
reached from there — so nothing is filled in, and the person is told
why.

**What it changes.** `extension/options.js`, the branch that runs when
the button says "gateway-ask". Nothing else. No other file, no other
behaviour.

**How to use it.** It is a normal patch:
```
git apply suggestions-for-the-other-side/the-button-that-asks-the-gateway.patch
```
**It was checked: it applies cleanly to a copy of the file as it is now,
and the file that comes out of it parses.**
**And it has not been applied here, on purpose** — the file belongs to
the other side, and a change to it that the other side did not make is
a change that the other side does not know about.**

---

**The rule this folder follows:**
```
A patch for somebody else's code is a patch, not a change. It is put
where it can be found, and it is not applied.
```
