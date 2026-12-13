# The gateway's own paths

**These are the paths the gateway serves.** A caller that may only reach a
known set of paths reads this list and builds its list from it, so a new
path does not have to be told twice.

**Every path is served under its own name and under `/v1`.** The two are
the same path; an OpenAI client expects the second.

## The paths a dubbing caller uses

| Path | What it does |
|---|---|
| `/audio/transcriptions` | Recognise the audio and return the text. |
| `/audio/transcriptions/segments` | Recognise it and return the sentences with the time each one starts and ends. With `granularity=word` it returns the words with their own times instead, and with `boundary` it cuts the text at that many milliseconds and joins what is left. |
| `/audio/transcribe-and-translate` | Recognise it and translate it, in one request. On a slow link every request is paid for twice, so a chunk that needs both should ask for both at once. It takes the same `granularity` and `boundary`. |
| `/chat/completions` | Translate a line, or ask the provider anything else. |
| `/audio/speech` | Turn text into speech. |
| `/voices` | The voices that are available. |

## The paths that check the gateway itself

| Path | What it does |
|---|---|
| `/health` | Whether it is up, and what it can do. |
| `/v1/voices` | The voices, under the name an OpenAI client expects. |
| `/v1/provider-models` | The models the provider offers. |
| `/v1/translate-check` | Whether the provider is reachable and the key is good. |

## Adding a path

**Add the path to this list in the same commit that adds it.** A caller that
reads this list should not have to be told that a path is new.

**The list is for the tests, not for the safety of the caller.** A caller
still keeps its own list of the paths it will reach, because that list is
what stops it from reaching anything else. A path that is here and not
there is a path the caller does not reach yet, and that is on purpose.

**The path is written the way the caller writes it, without the `/v1`.**
The list is of the paths themselves, not of the two names each one has.
