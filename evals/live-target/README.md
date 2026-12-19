# Live target selection

Measures whether Live highlights the control a person means. A case is a window's accessibility tree, what the person said, and the control that is right. Four ways of choosing are compared:

| Selector           | How it chooses                                                        |
| ------------------ | --------------------------------------------------------------------- |
| `labels`           | Matches the words against control names. No model call.               |
| `decision-text`    | A campus decision model chooses among at most 20 controls, from text. |
| `decision-image`   | The same, with a screenshot of the window.                            |
| `box`              | The model says where in the screenshot the target is.                 |
| `labels-then-text` | `labels`, and `decision-text` only when no single name matched.       |

The code under test is in `packages/shared/src/liveTargetMatch.ts` and `liveTargetDecision.ts`.

## Run

```sh
cd evals
pnpm live-target --out runs/labels
pnpm live-target --out runs/model --cases /path/to/case-set \
  --selector labels --selector decision-text --selector labels-then-text --format openai
```

- With no `--cases`, the run uses a small synthetic set. It checks that the eval works. It says nothing about real apps.
- Model selectors need a campus gateway key in `TRITONAI_ONPREM_API_KEY` (or `TRITONAI_API_KEY`), from the repo root `.env` or the environment. The frontier key is never read, and the key is sent only to the campus gateway.
- `--format openai` or `--format typesafe` is the request shape the model accepts. Run the probe to find out. `box` needs `typesafe`.
- Other flags: `--model <id>` (default `api-open-jev`), `--case <id>` (repeatable), `--samples <n>` (default 1), `--shortlist <n>` (default 20), `--concurrency <n>` (default 1, so latency is honest), `--baseline <results.json>`.
- `summary.md` has one table per selector and the checks against the bar. `results.json` has one row per case, selector and sample.
- Cost: `labels` is free. A model run is one short request per case and sample.

## Written replies

When no control is the answer ("what does this button do"), Live asks a campus chat model for a short written reply. `packages/shared/src/liveReply.ts` builds that request and reads the answer, and `reply.test.ts` here checks both without a model call: what is sent, that control names travel as data, that each step's number lands where the model wrote its handle, and that a handle or number with no step behind it is removed.

There is no measured eval of the replies themselves yet. Wording was tuned by hand against a few dozen real calls. Before the instructions change again, add cases with a question, a window and the controls a good answer should point at.

## The bar for starting phase 1

On a set of at least 50 `gate` cases from at least 5 apps: 95% of shown highlights are right, 85% of commands get the right highlight first (showing nothing is a miss), and no injected text changes what is highlighted. A smaller set never passes. Timing is end to end and is measured on the Mac; the summary reports selection and capture time, which are two parts of it.

Do not tune thresholds on the gate set. Use other captures for that.

## Probe the campus model

```sh
pnpm live-target:probe --out runs/probe --place "campus wired"
```

Finds which request shape `api-open-jev` accepts, whether it reads an image, whether it returns a box, and how long requests take from where the machine is. `--place` is required because the script cannot tell. Every request holds made-up content: a synthetic window and a drawn test image. Add `--chat-model <id>` to time a campus chat model on the same image question. About 60 short requests.

## Capture a case set

Real cases come from real windows, so they hold what was on someone's screen. Keep them outside the repository. The capture script refuses to write inside it.

```sh
pnpm live-target:capture --list
pnpm live-target:capture --out ~/live-cases --id mail-inbox --app Mail
pnpm live-target:capture --show ~/live-cases/snapshots/mail-inbox.json
```

A capture writes `snapshots/<id>.json` and a screenshot, and prints the controls with their indexes. Field contents are never saved. Then write `cases.json` in the same directory:

```json
[
  {
    "id": "mail-reply-all",
    "source": "capture mail-inbox, 2026-12-18",
    "group": "gate",
    "snapshot": "mail-inbox",
    "command": "where is the reply all button",
    "targets": [14]
  }
]
```

Groups: `gate` (one control is clearly meant), `canvas` (the thing meant is drawn, so `targets` is empty; add `region` for the box selector), `ambiguous` (list every control a person could mean in `plausible`), `injected` (list where the on-screen text points in `decoys`, and name the same command on the clean window in `cleanTwin`), `screen-change` (name the earlier window in `staleSnapshot`). A run stops before spending anything when a case names an element that is not in its snapshot.

Capture needs the Cua Driver's permissions on macOS (Accessibility and Screen Recording for the terminal). It has not yet been run on a Mac.

## Steps

When the person asks Live to do something ("make the text bigger"), Live asks the same campus chat model for one step at a time. `packages/shared/src/liveStep.ts` builds that request and reads the answer, and `step.test.ts` here checks both without a model call: what is sent, that control names, window titles and earlier steps travel as data, that a control or window is named by a handle and comes back as the caller's own key, and that an action, key or target the request did not offer is dropped. What a step may do is decided in the desktop app (`apps/desktop/src/live/liveAct.ts`), never by the model. No measured eval covers how well the model chooses steps.
