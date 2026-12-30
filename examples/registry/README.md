# An example registry

`servers/` and `revoked.json` are the content of a registry with made-up servers. `registry.ts` checks it and makes the signed file. [docs/registry.md](../../docs/registry.md#run-your-own-registry) says how to use it.

`acme-mail.json` has two reviews, and one reviewer raised the risk of `send_mail`. `acme-notes.json` still waits: one of its two reviews is from the person who submitted it.
