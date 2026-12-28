# The trust model

[Learned trust](./policies.md#learned-trust) is strict: it knows only the people that you approved before. An email to a new colleague asks you again. The trust model can help there. It is a small program on your computer that says how sure it is that you would approve a call.

It is off unless you start it. It is only in a checkout of this repository, not in the npm package and not in the container images.

## Start it

You need [uv](https://docs.astral.sh/uv/). In your checkout, in a terminal that stays open, run:

```bash
pnpm consent:trust-model
```

Stop it with Ctrl-C. If it does not run, Consent Layer asks you, as before.

The model listens on a socket, `trust-model.sock`, in your key directory. It has no network port. Only your own user can open that directory.

The API must run on the same computer, outside a container. If you use `consent-layer up`, the API does not see the model.

## What it changes

The model never decides alone. All of these must be true, or the call asks you:

1. You listed your own domains as [`my_domains`](./policies.md#the-summary-line) in `consent.config.json`, and everybody who gets the call has an address there. A domain where everybody can get an address, such as `gmail.com`, does not count.
2. You approved such calls ten times in 30 days, for at least three different people, without a denial.
3. You then confirmed the wider kind, "anybody at example.com", with `pnpm consent:trust <id> confirm` or on your phone. The agent, the tool and every parameter but the text must still be the same. A call to one person and a call to twenty people are the same wider kind.
4. The model is at least 95 % sure that you would approve this call, and it has seen enough of your decisions to say that. This usually takes 20 to 30 approvals.

The call then waits for its undo window. It is never allowed at once. Everything in [learned trust](./policies.md#learned-trust) that still asks or denies does so here too: risk 3, untrusted content, your policies and limits, and a changed tool.

If you deny or cancel one of these calls, the wider kind ends, and so does the one for that person. If you reset the trust in one person, the wider kind for their domain ends too.

## What the model gets

The API sends your last 200 decisions about calls that change something, and the new call. Each one has only these values:

| Value                  | Meaning                                                   |
| ---------------------- | --------------------------------------------------------- |
| `same_tool`            | The same server and tool as the new call                  |
| `same_agent`           | The same agent as the new call                            |
| `risk`                 | The risk tier                                             |
| `provenance`           | Where the call came from                                  |
| `known_target`         | How often you approved exactly this kind before           |
| `own_domain`           | If everybody has an address in one of your domains        |
| `hour`                 | The hour of the day                                       |
| `recent_approval_rate` | The part of the ten decisions before it that you approved |
| `approved`             | Your decision (not for the new call)                      |

It gets no address, no name and no text. It keeps nothing and writes no log about your calls.

It is a Bayesian logistic regression. It starts with fixed, careful assumptions and learns from your decisions each time that it is asked. It answers with two numbers: `p_approve`, the probability that you would approve, and `uncertainty`, the standard deviation of the log odds. The API uses the answer only if `p_approve` is above 0.95 and `uncertainty` is below 1.5.

## How good is it

**These numbers are from a synthetic dataset.** A random number generator makes 100 users, with an agent that makes 8 to 30 calls that change something on each of 14 days. We do not know how real people compare. Run `uv run python evaluate.py` in `apps/trust-ml` to get the same numbers.

The careful user confirms a kind only if they would approve every such call, whatever its text and its time. The other user confirms every offer. "Unsafe" counts calls that ran without a question although the user would have refused them, if nobody uses the undo window.

| User                                | Fewer questions | In the last two days | Calls without a question | Unsafe |
| ----------------------------------- | --------------- | -------------------- | ------------------------ | ------ |
| Careful, learned trust alone        | 3.4 %           | 7.3 %                | 894                      | 0      |
| Careful, with the model             | 4.9 %           | 9.4 %                | 1,295                    | 0      |
| Confirms all, learned trust alone   | 5.8 %           | 12.8 %               | 1,529                    | 33     |
| Confirms all, with the model        | 8.1 %           | 16.1 %               | 2,145                    | 39     |
| Confirms all, the wider kind always | 12.2 %          | 20.8 %               | 3,225                    | 98     |

- The zero for the careful user is a requirement, and a test makes sure of it. That user confirms a kind only if every call of it is fine for them. So the zero says that a careful confirmation is enough, not that nobody makes a mistake.
- The simulation has its own short version of the rules. It does not test the real code. What counts as the same kind there has its own tests, with random calls: two calls of the same kind go to the same people and differ only in their text.
- The other rows show what a confirmation without thought costs. With the model, 28 of the 39 calls had a text that the user did not want, and 11 came at night. No rule and no model here reads the text.
- The last row has no model. Of its 98 unsafe calls, 20 went to a colleague whom the user never approves. With the model there was none of these.
- The first two weeks have few trusted kinds. So "in the last two days" is closer to later use.
