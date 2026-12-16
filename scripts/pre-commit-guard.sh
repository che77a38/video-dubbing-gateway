#!/usr/bin/env bash
# Guard the commit.
#
# A commit that deletes a lot of files in one go is usually a mistake,
# not a decision: the files were not deleted, the working tree was
# pointed at an older version of the code and the missing files were
# taken for deletions.
#
# A real deletion is a decision, and a decision can be written down.
set -u

DELETED=$(git diff --cached --name-only --diff-filter=D | wc -l | tr -d ' ')
if [ "${DELETED}" -gt 5 ]; then
  # A real deletion is a decision, and a decision can be written down.
  # Two ways to write it down, and both of them are read here: the
  # environment variable, and a sentence in the commit message.
  #
  # Before this, the message said "run this again with
  # LUMEO_ALLOW_BIG_DELETION=1" and the script did not look at that
  # variable, so a deletion that was meant could not get through at all.
  if [ "${LUMEO_ALLOW_BIG_DELETION:-0}" = "1" ]; then
    exit 0
  fi
  # The message of the commit that is being made is in the file git is
  # about to read it from — but only when the message is typed into an
  # editor. "git commit -m" does not write that file, so a sentence in
  # the message is not something the guard can see.
  if [ -f "$(git rev-parse --git-dir)/COMMIT_EDITMSG" ] && \
     grep -qi "allow big deletion" "$(git rev-parse --git-dir)/COMMIT_EDITMSG"; then
    exit 0
  fi

  echo "This commit deletes ${DELETED} files at once." >&2
  echo "That is usually a working tree that was pointed at an older version" >&2
  echo "of the code, and the missing files were taken for deletions." >&2
  echo >&2
  echo "The files that would go:" >&2
  git diff --cached --name-only --diff-filter=D | head -10 | sed 's/^/  /' >&2
  echo >&2
  echo "If the deletion is meant, run it again with" >&2
  echo "  LUMEO_ALLOW_BIG_DELETION=1" >&2
  echo "and say in the commit message that the deletion was meant." >&2
  exit 1
fi
exit 0
