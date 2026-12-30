import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import {
  HOOK_APPROVED,
  PHONE_SHOW_ALL,
  TOO_LARGE,
  describeAction,
  describeHeader,
  describeParams,
  stillNeeded,
  tooLargeToReview,
} from "@consent-layer/core/describe";
import {
  type Action,
  ActionSchema,
  CAP,
  type Params,
  denyFirst,
  outcome,
  plain,
} from "@consent-layer/web/lib/actions";
import { ApiError, api, reasonOf } from "@consent-layer/web/lib/api";
import { errorDetail } from "@consent-layer/web/lib/passkey";
import {
  confirmPendingKey,
  denyWithPhone,
  paramsHash,
  prepareApproval,
  readParams,
} from "@consent-layer/web/lib/phone-actions";
import { signedOut } from "./KillSwitch";
import { authenticator, store } from "./phone";
import { reasonFor } from "./SignIn";
import {
  Alert,
  Button,
  MONO,
  Text,
  announce,
  useColors,
  useEvery,
  timeLeft,
  useNow,
} from "./ui";

const NOT_PAIRED =
  "Your computer does not know the key of this phone any more. Unpair it under Phone, then pair it again.";
const refused = (err: unknown) =>
  err instanceof ApiError && err.code === "DEVICE_KEY";

/** What was read for one action: everything, or why not. */
interface Read {
  action: Action;
  params: Params | null;
  /** The hash of the parameters on the screen. Without it there is no Approve. */
  shown: string | null;
  tooLarge: boolean;
}

/** One action, with every parameter on the screen, then Deny or Approve. */
export function Approval({
  id,
  onBack,
  onSignedOut,
}: {
  id: string;
  onBack: () => void;
  onSignedOut: () => void;
}) {
  const colors = useColors();
  const now = useNow();
  const [read, setRead] = useState<Read | null>(null);
  const [full, setFull] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  const [result, setResult] = useState("");
  const [doing, setDoing] = useState<"" | "loading" | "deny" | "approve">(
    "loading",
  );
  const busy = useRef(false);
  // A finger that you give after you left this action must not approve it.
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);
  const settle = (text: string) => {
    setResult(text);
    announce(text);
  };

  async function load() {
    setDoing("loading");
    setError("");
    setDetail("");
    try {
      const action = await api("GET", `/actions/${id}`, ActionSchema);
      let params: Params | null = null;
      let shown: string | null = null;
      let tooLarge = false;
      if (action.status === "pending_approval")
        try {
          // The key of a new pairing, if the API did not answer about it before.
          await confirmPendingKey(store);
          params = await readParams(id, store);
          if (
            params.held &&
            (params.omitted || tooLargeToReview(params.params))
          )
            tooLarge = true;
          else if (params.held) shown = await paramsHash(params.params);
        } catch (err) {
          if (signedOut(err)) return onSignedOut();
          setError(
            refused(err)
              ? NOT_PAIRED
              : `This phone cannot show the full action. ${err instanceof ApiError ? reasonOf(err) : "It has text that cannot be signed. Deny it."}`,
          );
        }
      setRead({ action, params, shown, tooLarge });
    } catch (err) {
      if (signedOut(err)) return onSignedOut();
      setError(reasonOf(err));
    } finally {
      setDoing("");
    }
  }
  useEffect(() => {
    void load();
    // The screen is made again for another action (its key is the id).
  }, []);

  const status = read?.action.status;
  const waiting = status === "pending_approval" && !result;
  const running = status === "approved" || status === "executing";

  // While it waits, somebody else can decide. After your approval, the result comes.
  useEvery(waiting ? 5_000 : 2_000, async () => {
    if (busy.current || !(waiting || running)) return;
    const next = await api("GET", `/actions/${id}`, ActionSchema);
    // A read from before the decision can arrive after it.
    if (
      busy.current ||
      next.status === status ||
      next.status === "pending_approval"
    )
      return;
    setRead((r) => r && { ...r, action: next });
    setError("");
    setDetail("");
    if (running && next.status === "done") settle("Done.");
    else if (next.status !== "executing" || !running) settle(outcome(next));
  });

  async function decide(what: "deny" | "approve") {
    if (busy.current || !read) return;
    busy.current = true;
    setDoing(what);
    setError("");
    setDetail("");
    const name = plain(read.action.action, CAP.name);
    let sent = false;
    try {
      if (what === "deny") {
        await denyWithPhone(id, { store }).catch((err: unknown) => {
          // A deny needs no key.
          if (!refused(err)) throw err;
          return denyWithPhone(id, { store, proof: false });
        });
        setRead({ ...read, action: { ...read.action, status: "denied" } });
        settle(`${name} denied. Nothing was sent.`);
      } else {
        if (!read.shown) return;
        const change = await prepareApproval(id, read.shown, store);
        if (gone.current) return;
        // Just before the question: the kill switch asks with the same authenticator.
        authenticator.prompt = `Approve ${plain(read.action.action, 60)}`;
        sent = true;
        const more = await change.run();
        if (more) {
          // It waits for other people, and you can still deny it.
          setRead({ ...read, action: { ...read.action, approvals: more } });
          return announce(stillNeeded(more));
        }
        setRead({ ...read, action: { ...read.action, status: "executing" } });
        settle(read.action.hook ? HOOK_APPROVED : "Approved. It runs now.");
      }
    } catch (err) {
      if (signedOut(err)) return onSignedOut();
      // The request can have arrived, although its answer did not.
      const lost = err instanceof ApiError && err.status === 0;
      setError(
        what === "deny"
          ? `${lost ? `${name} may not be denied.` : `${name} is not denied.`} ${reasonOf(err)}`
          : sent && lost
            ? "No answer came, so it may be approved. This screen looks again every few seconds."
            : `Not approved. ${refused(err) ? NOT_PAIRED : reasonFor(err)}`,
      );
      if (what === "approve") setDetail(errorDetail(err));
    } finally {
      busy.current = false;
      setDoing("");
    }
  }

  const { action, params } = read ?? {};
  // The clock draws this screen again each second: an action can have thousands of lines.
  const lines = useMemo(() => {
    if (!action) return null;
    const texts = params?.held
      ? [
          ...describeHeader(action),
          ...describeParams(
            params.params,
            params.secrets_files ?? [],
            full,
            PHONE_SHOW_ALL,
            params.omitted,
          ),
        ]
      : describeAction(action);
    return texts.map((line, i) => (
      <Text key={i} selectable size="small" style={{ fontFamily: MONO }}>
        {line}
      </Text>
    ));
  }, [action, params, full]);

  const back = (
    <Button kind="quiet" style={{ alignSelf: "flex-start" }} onPress={onBack}>
      Back to the inbox
    </Button>
  );
  const alerts = (
    <>
      <Alert>{error}</Alert>
      {detail !== "" && (
        <Text size="small" tone="muted">
          {detail}
        </Text>
      )}
    </>
  );
  if (!read || !action)
    return (
      <>
        {back}
        <Text size="title">Review action</Text>
        {alerts}
        {doing === "loading" ? (
          <Text tone="muted">Loading the action.</Text>
        ) : (
          <Button kind="secondary" onPress={() => void load()}>
            Try again
          </Button>
        )}
      </>
    );

  const { shown, tooLarge } = read;
  const left = action.expires_at ? Date.parse(action.expires_at) - now : null;
  const first = denyFirst(action);
  // Each person approves once.
  const voted = action.approvals?.you ? action.approvals : undefined;

  return (
    <>
      {back}
      <Text size="title">Review action</Text>
      {/* The lines of the terminal. Core has removed what could fake or hide text. */}
      <View
        style={{
          borderWidth: 1,
          borderColor: colors.lineStrong,
          borderRadius: 10,
          padding: 16,
          gap: 2,
        }}
      >
        {lines}
      </View>
      {params?.held && !full && (
        <Button kind="quiet" onPress={() => setFull(true)}>
          Show everything
        </Button>
      )}
      {alerts}
      {result !== "" ? (
        <Text style={{ fontWeight: "600" }}>{result}</Text>
      ) : (
        !waiting && <Text style={{ fontWeight: "600" }}>{outcome(action)}</Text>
      )}
      {waiting && left !== null && left <= 0 ? (
        <Text style={{ fontWeight: "600" }}>
          The time to approve this is over.
        </Text>
      ) : (
        waiting && (
          <>
            {tooLarge && <Text style={{ fontWeight: "600" }}>{TOO_LARGE}</Text>}
            {voted && (
              <Text style={{ fontWeight: "600" }}>{stillNeeded(voted)}</Text>
            )}
            {!shown && !tooLarge && !voted && (
              <Button
                kind="secondary"
                pending={doing === "loading"}
                onPress={() => void load()}
              >
                Load the full action again
              </Button>
            )}
            {left !== null && (
              <Text tone="muted">Expires in {timeLeft(left)}</Text>
            )}
            {/* Deny is always on the left, Approve always on the right. */}
            <View style={{ flexDirection: "row", gap: 12 }}>
              <Button
                kind={first || !shown ? "primary" : "secondary"}
                style={{ flex: 1 }}
                pending={doing === "deny"}
                disabled={doing === "approve"}
                onPress={() => void decide("deny")}
              >
                Deny
              </Button>
              {shown && !voted ? (
                <Button
                  kind={first ? "secondary" : "primary"}
                  style={{ flex: 1 }}
                  pending={doing === "approve"}
                  disabled={doing === "deny"}
                  onPress={() => void decide("approve")}
                >
                  Approve
                </Button>
              ) : (
                <View style={{ flex: 1 }} />
              )}
            </View>
          </>
        )
      )}
    </>
  );
}
