/**
 * An agent that reads a contact and sends an invoice. No model and no mail server are needed.
 * Start Consent Layer with `npx consent-layer up`. Then run this example and approve the email.
 */
import { Consent, NotAllowedError } from "@consent-layer/sdk-ts";

const consent = new Consent("invoice-agent", { wait: 120 });

const getContact = consent.tool(
  "crm.get_contact",
  ({ name }: { name: string }) => `${name.toLowerCase()}@example.com`,
);
const send = consent.tool(
  "mail.send_message",
  ({ to, subject }: { to: string; subject: string }) => {
    console.log(`Sent to ${to}: ${subject}`);
  },
);

// The user asked for an invoice.
await consent.userTurn();
const to = await getContact({ name: "Ada" });
try {
  await send({ to, subject: "Invoice 7" });
} catch (error) {
  if (!(error instanceof NotAllowedError)) throw error;
  console.log(error.message);
}
