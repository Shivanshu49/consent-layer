import { createHash, randomUUID } from "node:crypto";
import { serve } from "./pack.ts";

interface Upload {
  "dist-tags": Record<string, string>;
  _attachments: Record<string, { data: string }>;
}
interface Staged {
  version: string;
  tag: string;
  sha256: string;
}

const REPO = "/repos/Shivanshu49/consent-layer/environments";
/** An environment as docs/releasing.md sets it up, and as GitHub's API shows it. */
export const environment = () => ({
  can_admins_bypass: false,
  protection_rules: [
    {
      type: "required_reviewers",
      reviewers: [{ type: "User", reviewer: { login: "Shivanshu49" } }],
    },
    { type: "branch_policy" },
  ],
  deployment_branch_policy: {
    protected_branches: false,
    custom_branch_policies: true,
  } as { custom_branch_policies: boolean } | null,
  policies: [{ name: "v*", type: "tag" }],
});

/**
 * npm's registry as far as `npm stage publish` uses it, by the rules of
 * https://docs.npmjs.com/staged-publishing, and what the release asks GitHub for.
 */
export async function fakeNpm(port = 0) {
  const npm = {
    url: "",
    calls: [] as string[],
    close: () => {},
    /** Runs while npm uploads the file. */
    during: (): unknown => undefined,
    /** What npm answers instead, on a bad day. */
    broken: undefined as { status?: number; body: unknown } | undefined,
    /** A token of the owner, or "" if there is none. */
    token: "",
    /** Whether the package has this workflow as its trusted publisher. */
    trusted: false,
    tags: {} as Record<string, string>,
    /** Every version that was ever public, also one that is gone again. */
    versions: [] as string[],
    unpublished: [] as string[],
    staged: new Map<string, Staged>(),
    environments: {
      "release-images": environment(),
      "release-npm": environment(),
    } as Record<string, ReturnType<typeof environment> | undefined>,
    /** What you do on npmjs.com with your second factor. */
    approve(id: string) {
      const { version, tag } = npm.staged.get(id)!;
      npm.staged.delete(id);
      npm.versions.push(version);
      npm.tags[tag] = version;
    },
    /** What a workflow with `id-token: write` gets from GitHub. */
    github: () => ({
      GITHUB_ACTIONS: "true",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${npm.url}/id-token?api-version=2.0`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "of-this-job",
    }),
  };
  const server = await serve((request, body, headers) => {
    const [method, path] = request.split("?")[0]!.split(" ") as [
      string,
      string,
    ];
    const bearer = headers.authorization?.replace(/^Bearer /, "");
    if (path.startsWith(REPO)) {
      const [, name, more] = path.slice(REPO.length).split("/");
      const { policies, ...rest } = npm.environments[name!] ?? {};
      if (!policies) return { status: 404, body: { message: "Not Found" } };
      return { body: more ? { branch_policies: policies } : rest };
    }
    if (path === "/id-token")
      return bearer === "of-this-job"
        ? {
            body: {
              value: `h.${btoa('{"repository_visibility":"private"}')}.s`,
            },
          }
        : { status: 401, body: {} };
    if (path === "/-/npm/v1/oidc/token/exchange/package/consent-layer")
      return npm.trusted && bearer?.startsWith("h.")
        ? { body: { token: "npm_of_the_workflow" } }
        : {
            status: 404,
            body: { error: "OIDC token exchange error - package not found" },
          };
    if (request.startsWith("GET /consent-layer")) {
      if (npm.broken) return npm.broken;
      const all = npm.versions.filter((one) => !npm.unpublished.includes(one));
      if (all.length === 0)
        return { status: 404, body: { error: "Not found" } };
      return {
        body: {
          name: "consent-layer",
          "dist-tags": npm.tags,
          versions: Object.fromEntries(
            all.map((version) => [
              version,
              { name: "consent-layer", version, dist: {} },
            ]),
          ),
          time: Object.fromEntries(
            npm.versions.map((one) => [one, "2026-01-01T00:00:00.000Z"]),
          ),
        },
      };
    }
    if (method !== "POST" || path !== "/-/stage/package/consent-layer")
      return undefined;
    npm.during();
    if (
      !bearer ||
      ![npm.token, npm.trusted && "npm_of_the_workflow"].includes(bearer)
    )
      return { status: 401, body: { error: "Unauthorized" } };
    const upload = JSON.parse(body) as Upload;
    const [[tag, version]] = Object.entries(upload["dist-tags"]) as [
      [string, string],
    ];
    if (npm.versions.includes(version))
      return {
        status: 403,
        body: {
          error: "You cannot publish over the previously published versions",
        },
      };
    if ([...npm.staged.values()].some((one) => one.version === version))
      return {
        status: 409,
        body: { error: "This version is already staged" },
      };
    // A package that is new gets a public version with nothing in it.
    if (npm.versions.length === 0) {
      npm.versions.push("0.0.0-stage");
      npm.tags.latest = "0.0.0-stage";
    }
    const id = randomUUID();
    const [file] = Object.values(upload._attachments);
    const sha256 = createHash("sha256")
      .update(Buffer.from(file!.data, "base64"))
      .digest("hex");
    npm.staged.set(id, { version, tag, sha256 });
    return { status: 201, body: { stageId: id } };
  }, port);
  npm.url = server.url;
  npm.calls = server.calls;
  npm.close = () => server.close();
  return npm;
}
