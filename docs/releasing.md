# Release a version

A tag `v<version>` on `main` starts [`release.yml`](../.github/workflows/release.yml). It stops three times and waits for you: before the images, before the npm package, and at the end on npmjs.com.

**Only your approval on npmjs.com makes a version public on npm.** It needs your second factor.

| Job              | What it does                                                                                               | What it can change |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | ------------------ |
| `check`          | Refuses a wrong tag, a commit that `main` never was, a version that npm has, and an open environment.      | Nothing            |
| `ci`             | Runs all tests for this commit, and builds the images.                                                     | Nothing            |
| `release-images` | **Waits for you.** Pushes the images that passed the tests to GitHub's registry (GHCR).                    | GHCR only          |
| `pack`           | Downloads the images as everybody does, compares them, and packs the npm package with their digests in it. | Nothing            |
| `up`             | Runs `consent-layer up` with this packed file, with Docker and with Podman.                                | Nothing            |
| `release-npm`    | **Waits for you.** Compares the file with the tested one, then gives it to npm.                            | npm only           |

npm keeps the file under "Staged Packages" until you approve it there. A version like `0.2.0-rc.1` always gets the npm tag `next`. A version like `0.2.0` always gets `latest`. The release refuses every other kind of version.

- [Once, before the first release](#once-before-the-first-release)
- [Release v0.2.0-rc.1](#release-v020-rc1)
- [Between v0.2.0-rc.1 and v0.2.0](#between-v020-rc1-and-v020)
- [Release v0.2.0](#release-v020)
- [If a step fails](#if-a-step-fails)
- [Withdraw a bad release](#withdraw-a-bad-release)
- [What protects a release](#what-protects-a-release)
- [Test the release](#test-the-release)

## Once, before the first release

### Private reports

[SECURITY.md](../SECURITY.md) sends people there.

1. On GitHub, open the [settings](https://github.com/Shivanshu49/consent-layer/settings) of the repository.
2. In the sidebar, click "Advanced Security".
3. Next to "Private vulnerability reporting", click "Enable".

### The two environments

Do all of these steps two times: for the name `release-images`, then for the name `release-npm`.

1. In the sidebar of the settings, click "Environments".
2. Click "New environment".
3. Type the name.
4. Click "Configure environment".
5. Select "Required reviewers".
6. Add your own account.
7. Make sure that "Prevent self-review" is off. You start each release yourself, so nobody else could approve it.
8. Clear "Allow administrators to bypass configured protection rules".
9. Click "Save protection rules".
10. Under "Deployment branches and tags", select "Selected branches and tags".
11. Click "Add deployment branch or tag rule".
12. As the type, select "Tag".
13. As the pattern, type `v*`.
14. Click "Add rule". Add no other rule.

If an environment is missing or has other rules, the job `check` stops the release and says what is wrong.

### Pinned actions

1. In the sidebar of the settings, click "Actions", then "General".
2. Select "Require actions to be pinned to a full-length commit SHA".
3. Click "Save".

### Your npm account

1. Sign in on [npmjs.com](https://www.npmjs.com), or make an account.
2. In the account settings, turn on two-factor authentication.
3. Open [npmjs.com/package/consent-layer](https://www.npmjs.com/package/consent-layer). It must say "not found". If somebody else has the name, stop: the package needs another name.
4. Search there for `consentlayer`, too. npm [refuses a new name](https://blog.npmjs.org/post/168978377570/new-package-moniker-rules) that differs from another one only by a `-`, `_` or `.`.

## Release v0.2.0-rc.1

### Make the tag

1. Merge the pull request that puts the version `0.2.0-rc.1` into `packages/cli/package.json`.
2. Wait until CI on `main` is green.
3. Get this commit: `git switch main && git pull --ff-only`.
4. Make the tag: `git tag -a v0.2.0-rc.1 -m "v0.2.0-rc.1"`.
5. Look at its commit: `git show --no-patch v0.2.0-rc.1`.
6. Push only this tag: `git push origin v0.2.0-rc.1`.

### Approve the images

1. Open the run of this tag under [Release](https://github.com/Shivanshu49/consent-layer/actions/workflows/release.yml).
2. Compare its commit with the one that you tagged. If it is another one, click "Cancel workflow", and find out who made the tag.
3. Wait until `check` and all jobs that start with `ci /` are green. This takes about 30 minutes.
4. Click "Review deployments".
5. Select `release-images`.
6. Click "Approve and deploy".

### Make the images public

Only the first release needs this. GitHub keeps new images private, so the job `pack` fails with "Nobody can download".

1. Wait until `pack` fails.
2. Open [your packages](https://github.com/Shivanshu49?tab=packages).
3. Click `consent-layer-api`.
4. Click "Package settings".
5. At the bottom, click "Change visibility".
6. Select "Public". **You cannot undo this later.** There is [no secret in an image](./images.md#what-is-inside).
7. Type the name of the package to confirm.
8. Click "I understand the consequences, change package visibility".
9. Do steps 2 to 8 again for `consent-layer-web`.
10. In the run, click "Re-run jobs", then "Re-run failed jobs".

### Make the token

Only this release needs a token: npm cannot trust a workflow for a package that does not exist yet. The token can only stage. It cannot make a version public.

1. Wait until `pack` and the three `up` jobs are green. Do not make the token earlier.
2. On npmjs.com, click your picture, then "Access Tokens".
3. Click "Generate New Token".
4. Type a name for it, for example `consent-layer rc.1`.
5. Make sure that "Bypass two-factor authentication" is off.
6. Under "Packages and scopes", select the permission "Read and write (stage only)".
7. Select "All Packages". A token cannot be limited to a package that does not exist yet.
8. As the expiration, select tomorrow. npm takes no shorter time.
9. Click "Generate Token".
10. Copy the token.
11. On GitHub, open the settings of the repository, then "Environments", then `release-npm`.
12. Click "Add environment secret".
13. As the name, type `NPM_TOKEN`.
14. As the value, paste the token.
15. Click "Add secret".
16. In the sidebar, open "Secrets and variables", then "Actions". Make sure that there is no `NPM_TOKEN` under "Repository secrets". Every branch could read it there.

### Approve the npm package

1. At the bottom of the run's page, find "The npm package 0.2.0-rc.1", and write down its SHASUM.
2. Click "Review deployments".
3. Select `release-npm`.
4. Click "Approve and deploy".
5. Wait until the job is green.
6. On npmjs.com, open your account settings, then "Staged Packages".
7. Compare the name (`consent-layer`), the version, the tag (`next`) and the SHASUM. If one of them is different, click "Reject" and stop.
8. Wait until npm has examined the file. "Approve" is off until then, usually for 5 to 15 minutes.
9. Click "Approve", and use your second factor. **The version is public now.** Its number can never be used again.

### Remove the token

Do this at once.

1. On GitHub, delete the secret `NPM_TOKEN` of the environment `release-npm`.
2. On npmjs.com, delete the token under "Access Tokens".

### Try it

1. Run `npm view consent-layer dist-tags`. It must show `next: '0.2.0-rc.1'` and `latest: '0.0.0-stage'`.
2. Run `cd ~`.
3. Run `npx consent-layer@0.2.0-rc.1 up`. If this computer has data of v0.1.0, `up` [asks before it uses it](./up.md#upgrade-from-v010).

npm made the empty version `0.0.0-stage` public when the first file was staged. It does this for every new package. Until v0.2.0, `npx consent-layer` without a version finds nothing to run.

## Between v0.2.0-rc.1 and v0.2.0

**`release.yml` stays as it is.** npm first asks GitHub which workflow this is, and takes the file without a token if you told npm to trust this workflow. A token is only used if that does not work. This is all that you change:

| Where                              | For v0.2.0-rc.1                              | For v0.2.0                                                         |
| ---------------------------------- | -------------------------------------------- | ------------------------------------------------------------------ |
| `packages/cli/package.json`        | version `0.2.0-rc.1`                         | version `0.2.0`                                                    |
| `CHANGELOG.md`                     | the heading `[Unreleased]` stays             | it becomes `[0.2.0]` with the date                                 |
| GitHub, environment `release-npm`  | the secret `NPM_TOKEN`                       | **no secret**                                                      |
| npmjs.com, access tokens           | one token: stage only, all packages, one day | **no token**                                                       |
| npmjs.com, settings of the package | there is no package yet                      | a trusted publisher. After v0.2.0 is public, also: disallow tokens |

## Release v0.2.0

### Trust the workflow

Do this on the day of the release. If nothing is published within two days, npm drops the setting: delete it then, and make it again.

1. Make sure that the secret and the token of v0.2.0-rc.1 are gone.
2. On npmjs.com, open the package `consent-layer`, then "Settings".
3. Under "Trusted Publisher", click "GitHub Actions".
4. As the organization or user, type `Shivanshu49`.
5. As the repository, type `consent-layer`.
6. As the workflow filename, type `release.yml`.
7. As the environment name, type `release-npm`.
8. Make sure that `npm publish` and `npm dist-tag` are off. `npm stage publish` is always allowed, and the release needs nothing else.
9. Save it.

### Publish

1. Do [Make the tag](#make-the-tag) with the version `0.2.0` and the tag `v0.2.0`.
2. Do [Approve the images](#approve-the-images).
3. Wait until `pack` and the three `up` jobs are green. The images are public already, so nothing fails.
4. Do [Approve the npm package](#approve-the-npm-package). The version is `0.2.0`, and the tag is `latest`.
5. Run `npm view consent-layer dist-tags`. It must show `latest: '0.2.0'`.

For every later version, do only this block.

### Disallow tokens

1. On npmjs.com, open the settings of the package, then "Publishing access".
2. Select "Require two-factor authentication and disallow tokens".
3. Click "Update Package Settings".

### If npm does not trust the workflow

`release-npm` then fails, and npm says that you must be logged in. npm has an [open bug](https://github.com/npm/cli/issues/9969) with some new GitHub repositories, and this one is new. Nothing is public. Use a token once more:

1. Compare the four names in [Trust the workflow](#trust-the-workflow), letter by letter. If one is wrong, delete the setting, make it again, and go to step 3.
2. Do [Make the token](#make-the-token). For step 7, select "Only select packages and scopes", then only `consent-layer`.
3. In the run, click "Re-run jobs", then "Re-run failed jobs".
4. Do [Approve the npm package](#approve-the-npm-package).
5. Do [Remove the token](#remove-the-token).
6. Do not do [Disallow tokens](#disallow-tokens) until a release worked without a token.

## If a step fails

Every step can run again. "Re-run failed jobs" keeps what the other jobs made, also the tested images and the tested package. It asks you again for each approval. GitHub allows it for 30 days.

**Do not use "Re-run all jobs" after the images were pushed.** It builds the images again, they are not the same, and the release then refuses to push them.

| What failed                                                                  | What is public now               | What you do                                                                                                                                              |
| ---------------------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`: a wrong tag, or not on `main`                                       | Nothing new                      | Delete the tag: `git push --delete origin <tag>`, then `git tag --delete <tag>`. Make the right one.                                                     |
| `check`: an environment, or `NPM_TOKEN`                                      | Nothing new                      | Correct what the message says, then "Re-run failed jobs". If the token was a secret of the repository, delete it on npmjs.com too.                       |
| `check`: npm has this version                                                | Nothing new                      | Delete the tag. Release a new version.                                                                                                                   |
| `ci`                                                                         | Nothing new                      | If the cause was the network or a slow machine: "Re-run failed jobs". Else delete the tag, correct `main`, and make the same tag again.                  |
| `release-images`: it stopped halfway                                         | None, one, or both of the images | "Re-run failed jobs". It pushes only what is missing.                                                                                                    |
| `release-images`: "exists already, with another content"                     | The images of an earlier run     | Release a new version. The images of this version were pushed before, and are never replaced.                                                            |
| `release-images`: GitHub refuses the login or the push                       | None, one, or both of the images | In the settings of the image's package, under "Manage Actions access", give this repository the role "Write". Then "Re-run failed jobs".                 |
| `pack`: "Nobody can download"                                                | The images                       | Do [Make the images public](#make-the-images-public). If they are public already: "Re-run failed jobs".                                                  |
| `up`                                                                         | The images                       | If the cause was the network or a slow machine: "Re-run failed jobs". Else correct `main`, and release a new version.                                    |
| `release-npm`: npm says that you must be logged in                           | The images                       | For v0.2.0-rc.1: the token is wrong or too old. Make a new one, then "Re-run failed jobs". For v0.2.0: [see above](#if-npm-does-not-trust-the-workflow). |
| `release-npm`: the version is staged already                                 | The images                       | An earlier try worked, but its answer was lost. Go on with step 6 of [Approve the npm package](#approve-the-npm-package).                                |
| `release-npm`: another answer of npm, or none                                | The images                       | Look at "Staged Packages" on npmjs.com. If the version is there, go on with step 6. If not: "Re-run failed jobs".                                        |
| Any job: "is not the one that was tested", or "not the file that was tested" | The images, or nothing new       | **Do not run it again, and approve nothing.** Something changed a file between two jobs. Find out what, then release a new version.                      |
| npmjs.com: npm refuses the file, or you rejected it                          | The images                       | Correct `main`, and release a new version.                                                                                                               |

"The images" are public then, but nobody uses them: an installation takes its images by the digests in the npm package. You can leave them.

Only one release runs at a time. A run that waits for you blocks the next one. If you do not want it any more, click "Cancel workflow".

## Withdraw a bad release

### You did not approve it on npmjs.com yet

1. On npmjs.com, open "Staged Packages".
2. Click "Reject". It was never public.

### It is public and broken

Do not remove it: people who use it could not install it again.

1. Give the npm tag back to the last good version: `npm dist-tag add consent-layer@<good version> latest`. If there is none, give it to `0.0.0-stage`, which is empty. For a pre-release, write `next` instead of `latest`. If there is no good one, run `npm dist-tag rm consent-layer next`.
2. Mark the bad version: `npm deprecate consent-layer@<bad version> "Do not use this version. Use <good version>."`
3. Correct `main`.
4. Release a new version. npm never takes a number twice.
5. Leave the images. `up` downloads them by digest, so without them the bad version cannot even start again.

### It is public and does harm

For example, it has a secret in it, it deletes data, or somebody else made it.

1. Remove the version: `npm unpublish consent-layer@<bad version>`. npm allows this for 72 hours, and later only [if almost nobody uses the package](https://docs.npmjs.com/policies/unpublish). If npm refuses, do the steps for a broken version, and write to [npm support](https://www.npmjs.com/support).
2. If an image does harm, delete this version of it: [your packages](https://github.com/Shivanshu49?tab=packages), the image, "Package settings".
3. If there was a secret in it, replace that secret. Somebody has it.
4. Publish an [advisory](https://github.com/Shivanshu49/consent-layer/security/advisories) that says what people must do.
5. Release a new version.

If you did not make this release yourself, do this first:

1. On npmjs.com, delete all access tokens.
2. In the settings of the package, delete the trusted publisher.
3. Change your passwords of npm and GitHub, and end all other sessions there.
4. On GitHub, delete the tag, then look at the last changes of `main` and at the settings of both environments.

## What protects a release

- **npm asks you.** The workflow can only stage, with a token and also with trusted publishing. So nothing on GitHub alone can make a version public.
- **The file that was tested is the file that npm gets.** The digests of the images and the sha256 of the package go from job to job as outputs. Another job can replace a file, but not such an output. Each job compares before it uses a file, and you compare the SHASUM on npmjs.com.
- **Two jobs can write,** each to one place. No dependency of ours runs in them. All other jobs can only read.
- **The token** is a secret of the environment `release-npm`. Only a run for a tag `v*` that you approved gets it, and there only the last step. A pull request, a fork or a branch cannot read it.
- Every action is pinned to a commit, and a release uses no cache.

This does not protect against:

- **A program that runs as you, or somebody with your GitHub login.** They can make a tag, approve on GitHub, read `NPM_TOKEN` while it is there, and push images from a branch. They cannot approve on npmjs.com. So never approve a version there that you did not release. Changed images do nothing to an installation, because its package names the tested ones by digest.
- **A stolen token.** It can stage versions, change tags and mark versions as deprecated, for all your packages. It cannot publish. So make it late, and delete it at once.
- **A dependency that is bad when we build.** It is in the tested file too.

## Test the release

CI runs the steps of `release.yml` for every pull request (the job "Release, dry run"), with an image registry and a fake npm on its own machine. It tries wrong tags, a changed image, a changed package, and a failure between the two images. Then it runs `up` with the packed file. [CONTRIBUTING.md](../CONTRIBUTING.md#test-the-release) says how to run it.

Two things cannot be tested before the first real release: the login to GHCR, and the answers of the real npm.
