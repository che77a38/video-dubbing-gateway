# The tools that were used on one machine

**These are not tests and they do not run on any other machine.**

They were written while working out how to load an unpacked extension
into a browser that is already running, and they all point at one
machine: the path to the extension is written down, and some of them
expect a browser that was started with a debugging port open on it.

They are kept here so that the work is not lost, and they are kept out
of the folder the tests live in so that nobody thinks they are part of
the test suite. A file that cannot run is a file that nobody runs, and
a file that nobody runs is a file that rots.

**The tests never touch the browser the owner uses.** That one is a
different matter and it is not negotiable: Chrome's data folder is
".../Chrome", and "Default" inside it is one profile of that browser.
Handing the profile folder to a browser as if it were the whole data
folder makes the browser build a fresh set of settings there, and the
extensions that were registered in it are lost.