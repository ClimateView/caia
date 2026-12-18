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
bun run parity:record   # needs next/.venv (next/INSTALL.md)
bun test ts
bun run typecheck
```

A function joins `TARGETS` in `record_calls.py` once its TypeScript copy
exists. If a test patches something a function calls, so that the same input
gets two different answers, neither answer is kept, and neither is an error the
test raised itself. CI records the cases again and fails if they differ from
the committed ones (`.github/workflows/ts.yml`).

`src/py.ts` holds the places where Python and JavaScript disagree:
- what `\s` and `\d` match;
- `str.strip()` and `str.split()`;
- `float()` on digits in other scripts;
- `repr()`.

A regex or string method copied across goes through it.

## Names

Functions are camelCase (`a0_word` is `a0Word`). Data keeps the Python's keys
(`a0_factor`, `ef0_per`), because the data is what crosses between steps and
gets saved, and the parity cases compare it as the Python writes it.

## No I/O

The port reads no files and calls no model by itself. A step is handed what it
needs: the municipality's profile as data, and a function that asks the model.
Whoever runs the port decides where a model call goes and what it costs.

## Ported so far

| Python (`next/src/caia/`) | TypeScript (`ts/src/`) |
| --- | --- |
| `mode.py` | `mode.ts` |
| `pipeline.py` | `pipeline.ts` |
| `calc/units.py` | `calc/units.ts` |
