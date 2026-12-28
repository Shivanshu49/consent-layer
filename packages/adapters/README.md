# consent-layer-adapters

[Consent Layer](https://github.com/Shivanshu49/consent-layer) in front of the tools of an agent framework: LangGraph, CrewAI, the OpenAI Agents SDK, the Claude Agent SDK, AutoGen and AIOS. You approve a risky call on your phone or in the terminal before it runs.

The package is not published yet. [The guide](../../docs/adapters.md) has the setup and one example for each framework.

[`upstream`](./upstream) has a fix for AIOS that nobody sent to its authors yet.

Each example in [`examples`](./examples) sends an email with a scripted model. Only the one for the Claude Agent SDK needs Claude.

```bash
sh packages/adapters/test.sh # lint, types and tests, without a key
```

The adapters are licensed under AGPL-3.0, like the rest of the repository. The [Python SDK](../sdk-python) that they use is MIT.
