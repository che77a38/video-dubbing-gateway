# How to start a page for a new day

**There is one page for each day, in this folder, named
`WHAT-CHANGED-ON-<the day>.md`. The day before it is the one to look
at, and this is the shape of it.**

```
# What changed on <the day>

**What is still open from the day before, so that nothing is left
half-remembered across the midnight.** And the things that are waiting
for a person are on the page for the day before, at the top.

**—— And this page has a size.** When it goes past the limit, it is
split, and the top of each half says where the other one is.

---

## What the morning found

**And each thing that is found here is one that was found by looking,
and the one that is worth writing down is the one that changes how the
next day is done.**

---

## What the rest of the day found

---

## The one thing to remember
```

**—— And the rules for the page are these, and they are the rules
that were found while writing them:**
```
1. A number that changes on its own does not go in the page. The
   command that says it does.
2. The page goes past 700 lines, it is split, and the top of each half
   says where the other one is.
3. "Today" is not written in it. The date is.
4. A claim that stops being true is not written in it. The place to
   look is.
```

**—— And the two lists of the things that need a human are checked
against each other, so that they hold the same things in the same order
and the name says how many:**
```
python scripts/test_the_two_lists_of_things_agree.py
```

**—— And the command that runs everything, and that runs by itself
every day at half past nine:**
```
python scripts/run-every-check.py
```
