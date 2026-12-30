# consent-layer

Asks [Consent Layer](https://github.com/Shivanshu49/consent-layer) before a function of your AI agent runs. You approve on your paired phone or in the terminal.

```python
from consent_layer import Consent

consent = Consent("invoice-agent", wait=120)


@consent("mail.send_message")
def send(to: str, subject: str) -> None: ...
```

> **Version 0.2.0 is not on npm yet.** Until it is, [run Consent Layer from a checkout](https://github.com/Shivanshu49/consent-layer/blob/main/CONTRIBUTING.md#run-it-from-a-checkout).

It needs a running Consent Layer: `npx consent-layer up`. If it gets no answer, the function does not run.

Read [the guide](https://github.com/Shivanshu49/consent-layer/blob/main/docs/sdks.md) and try [the example](./examples/invoice.py).

MIT licence.
