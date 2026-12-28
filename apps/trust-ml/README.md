# trust-ml

The trust model: says how sure it is that you would approve a call. [docs/trust-model.md](../../docs/trust-model.md) explains what it is for and what it gets.

```bash
pnpm consent:trust-model        # from the repository: runs it
uv run python evaluate.py       # here: measures learned trust on a SYNTHETIC dataset
```

- `trust_ml/model.py` is the model and its input and output.
- `trust_ml/app.py` is the HTTP service: `POST /predict` and `GET /health`.
- `trust_ml/main.py` runs it on a Unix socket in the key directory.
- `evaluate.py` simulates users and the rules of learned trust.

`pnpm test:python` in the root of the repository runs the linter, the type checker and the tests.
