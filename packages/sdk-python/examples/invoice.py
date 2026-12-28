"""An agent that reads a contact and sends an invoice. No model and no mail server are needed.

Start Consent Layer with `npx consent-layer up`. Then run this example and approve the email.
"""

from consent_layer import Consent, NotAllowed

consent = Consent("invoice-agent", wait=120)


@consent("crm.get_contact")
def get_contact(name: str) -> str:
    return f"{name.lower()}@example.com"


@consent("mail.send_message")
def send(to: str, subject: str) -> None:
    print(f"Sent to {to}: {subject}")


if __name__ == "__main__":
    # The user asked for an invoice.
    consent.user_turn()
    to = get_contact("Ada")
    try:
        send(to, subject="Invoice 7")
    except NotAllowed as no:
        print(no)
