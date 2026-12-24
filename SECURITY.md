# Security policy

## Report a vulnerability

Please report it in private: [open a private report](https://github.com/Shivanshu49/consent-layer/security/advisories/new). Only the maintainer can read it. Do not open a public issue, and do not put a real key, password or email in the report.

These things help:

- the version (`npm view consent-layer dist-tags`, or the commit of your checkout);
- what an attacker needs, for example "a tool result that the agent reads" or "a program that runs as the user";
- the steps to see the problem, and what you expected instead.

One person maintains this project in their free time. You get an answer as soon as possible, usually within a week. Once a fix is released, the advisory becomes public and names you, if you want that.

## Versions with security fixes

Only the newest release gets fixes. There are no fixes for older versions, and pre-releases (`-rc`) are only for testing.

## What counts

The [threat model](docs/THREAT_MODEL.md) says what Consent Layer defends against, and what it does not defend against yet. Two examples:

- **A vulnerability:** an action runs without the approval that the rules ask for; an approval counts for another action than the one shown; a key, a token or held content gets into a log, an image or the npm package; the audit log can be changed and still verifies.
- **Known, not a vulnerability:** a program that runs as you can read your keys, and a new trick to hide a command from rule 1c. These are in the threat model, with what helps against them. Please tell us in an issue if one is missing there.

## Check what you install

`npm view consent-layer@<version> dist` shows the provenance of the package: the workflow and the commit that built it. The package names our container images by digest, so an image that somebody changes later is never used. [docs/releasing.md](docs/releasing.md) says how a release is made.
