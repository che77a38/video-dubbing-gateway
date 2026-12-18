@echo off
rem Starts the watchdog that keeps the two services up.
rem
rem This is a .cmd and not a long command on purpose: the task
rem scheduler has a limit of 261 characters on what it will run, and
rem the full command with the paths does not fit in that.
rem
rem The watchdog itself is started with --loop so that it stays up, and
rem the task runs this every minute so that if it has died, a new one
rem is started. The second one finds the first one is already there
rem and leaves it alone.
rem
rem --pause-file is the marker that says a deployment is going on. The
rem watchdog does not start the services while it is there.

set "ROOT=D:\project\FORai\video-dubbing-gateway"
set "PY=D:\project\FORai\IndexTTS\.venv\Scripts\python.exe"

cd /d "%ROOT%"
"%PY%" "%ROOT%\scripts\keep-the-gateway-up.py" --loop --every 60 --pause-file "%ROOT%\build\deploying" >> "D:\project\FORai\build\watchdog.log" 2>> "D:\project\FORai\build\watchdog.err.log"
