# CAIA in TypeScript

A port of CAIA, Karlstads kommun's Climate Action Impact Analysis, to
TypeScript. ClimateView builds it so that CAIA can run inside Aurora, but
nothing here knows about Aurora. Like the rest of the repository, it is
licensed under the EUPL-1.2; [NOTICE](../NOTICE) says what this fork changes.

## Version 1 is faithful

The first version does exactly what the Python under `next/` does: the same
steps, the same Swedish prompts word for word, the same reading of the model's
text and the same calculation. It is not a redesign. Changes to the method come
later, one at a time, and go back to Karlstads kommun as suggestions.

The Python stays where it is and keeps its own tests. It is what the port is
held to.

## How the port is held to the Python

`parity/record_calls.py` is a pytest plugin. While CAIA's own test suite runs,
it records every call made to a function the port copies: the arguments and the
answer, or the error and its message. That gives the port the suite's own
inputs, about 1 950 tests with hand-checked answers. `test/parity.test.ts` then
makes every one of those calls again in TypeScript and requires the same
answer.

```sh
bun install
bun run parity:record     # needs next/.venv (next/INSTALL.md)
bun run parity:prompts
bun run parity:pipeline
bun test ts
bun run typecheck
```

A function joins `parity/targets/<module>.json` once its TypeScript copy
exists. One that reads the municipality profile is listed under `with_kommun`:
the port takes the profile as its first argument, and the recorder passes the
bundled profile the Python had active. If a test patches something a function calls, so that the same input
gets two different answers, neither answer is kept, and neither is an error the
test raised itself. CI records the cases again and fails if they differ from
the committed ones (`.github/workflows/ts.yml`).

Two more checks hold what the cases cannot:
- `parity/prompts.py` writes every prompt the Python holds or builds, for both
  bundled profiles and both modes; `test/prompts.test.ts` requires the port's
  to be the same, byte for byte.
- `parity/pipeline.py` drives one whole analysis through the Python's web
  endpoints the way the page does, with the model answering from the recorded
  fixtures: an intake question answered, a comment at two gates, every gate
  approved. `test/pipeline.test.ts` runs the same analysis through `job.ts` and
  requires the same model calls in the same order, the same history, the same
  calculation and the same report.

`src/py.ts` holds the places where Python and JavaScript disagree: what `\s`,
`\d`, `\w`, `^` and `$` match, possessive runs, `str.strip()`, `split()`,
`splitlines()` and `casefold()`, `float()` and `int()`, `repr()` and `str()` of
a float, f-string number formats, `round()`, `sum()` and `**`. A regex, string
method or number copied across goes through it.

## Names

Functions are camelCase (`a0_word` is `a0Word`). Data keeps the Python's keys
(`a0_factor`, `ef0_per`), because the data is what crosses between steps and
gets saved, and the parity cases compare it as the Python writes it.

## No I/O

The port reads no files and calls no model by itself. A step is handed what it
needs: the municipality's profile as data, and a function that asks the model.
Whoever runs the port decides where a model call goes and what it costs.

The bundled profiles under `next/src/caia/kommuner/` travel inside the port as
data: `bun run kommuner:bundle` writes `src/kommuner/bundled.ts`, and CI fails
when it is out of date.

## Running an analysis

`src/job.ts` is the whole of what a host needs. `startAnalysis` makes a state,
`runStep(state, { model })` runs the next step and answers the state after it,
`reply` answers an intake question or comments at a gate, `approve` passes a
gate, and `report` gives the finished report. A state is plain JSON the host
stores; `parseState` reads it back. `model` gets one `ModelCall` (the step, the
model and effort the method sets for it, the system prompt, the turns and the
token ceiling) and answers the text and why the model stopped. `src/steps.ts`
is what each of the Python's step routes does around its agent.

## Ported

Everything an analysis runs, from `next/src/caia/`: `mode`, `pipeline`,
`kommun`, the method's half of `api_client`, `logsafe`, `data/parameters`,
`profiles`, `evidence`, `feedback`, `calc/units`, `calc/schema`,
`calc/engine`, `appendix`, `kallmarkering`, `godkant` and every agent under
`agents/`. Not ported: the Flask app and its page (`web/`), `calc/portfolj`
(the portfolio view) and `tools/`.
