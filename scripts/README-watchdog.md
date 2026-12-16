# The watchdog

**It checks every minute whether the gateway and the recogniser are
answering, and starts the one that is not.**

**It is started by hand, and a thing started by hand lives only as long
as the session that started it.** The way it is started is in
`docs/WINDOWS-SERVICE.md`, under 「需要管理员的三件事」.

**Two things it must not do, and both of them came from something that
happened:**

```
Do not start anything while the round of deploying is in the middle.
  The round stops the gateway and starts it again. A watchdog that checks
  in between starts it, and then the one the deploy starts cannot take
  the port because the watchdog's one holds it. The result looks like a
  successful deploy that is running the old code.

Do not start anything once the services are installed.
  The service manager does that. A watchdog that starts it by hand fights
  the service for the port.
  Use --check-only for that.
```

**The first one is handled by a file that the deploy writes and the
watchdog watches. The second one is a flag.**

**The watchdog that is running may be an old copy of this file.**
**After changing it, stop it and start it again — a copy that is running
is a copy of the code as it was when it started, not the code on the
disk.** That is the same thing the gateway has with its commit, and it
is worth remembering in both places.