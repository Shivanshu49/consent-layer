# @consent-layer/sdk-ts

Asks [Consent Layer](https://github.com/Shivanshu49/consent-layer) before a function of your AI agent runs. You approve on your paired phone or in the terminal.

```ts
import { Consent } from "@consent-layer/sdk-ts";

const consent = new Consent("invoice-agent", { wait: 120 });
const send = consent.tool("mail.send_message", sendMail);
```

It needs a running Consent Layer: `npx consent-layer up`. If it gets no answer, the function does not run.

Read [the guide](https://github.com/Shivanshu49/consent-layer/blob/main/docs/sdks.md) and try [the example](./examples/invoice.ts).

MIT licence.
