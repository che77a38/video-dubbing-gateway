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
  echo "This commit deletes ${DELETED} files at once." >&2
  echo "That is usually a working tree that was pointed at an older version" >&2
  echo "of the code, and the missing files were taken for deletions." >&2
  echo >&2
  echo "The files that would go:" >&2
  git diff --cached --name-only --diff-filter=D | head -10 | sed 's/^/  /' >&2
  echo >&2
  echo "If the deletion is meant, write it down in the commit message and" >&2
  echo "run this again with LUMEO_ALLOW_BIG_DELETION=1." >&2
  exit 1
fi
exit 0
