# A hosted Consent Layer: design, costs and risks

This is a design. Nothing here is built or running, and nobody has to pay for anything. It helps the owner to decide.

## The short answer

- **Do not host the decisions yet.** Today the gateway believes the API. If the API says that a call may run, it runs. On your own computer that is right. In our cloud, somebody who breaks into our server could run calls for every customer.
- **Do not sell a hosted installation to single users.** One customer needs about 530 MB of memory. That costs about $9 a month with a second server. Such a customer pays $8.
- **If you want to earn money soon,** sell support to teams that run it themselves. It needs no server and no customer data of ours.
- **Before any of this,** ask ten people who use it. This document has no numbers about users, because there are none yet.

## What a cloud could mean

|                                    | A. Relay                                                                                                                                                            | B. Hosted API                                                                                                            | C. Hosted API and gateway                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| What runs with us                  | Something that carries encrypted traffic between the phone and the customer's computer                                                                              | The API, the approvals app and the database, one for each customer                                                       | That, and the tools                             |
| What we can read                   | Addresses and times, not the content                                                                                                                                | Every parameter while the API decides. After that the preview (addresses, subjects, paths), until the customer erases it | That, and the tokens of Gmail, GitHub and so on |
| If somebody breaks into our server | They can stop the traffic. They can also get a certificate for a customer's name, and then read and approve, unless the phone uses the mobile app with a pinned key | They can read, and run calls (see below)                                                                                 | They can use the tools of every customer        |
| If we are down                     | Nobody can approve until the relay is back, or until the owner removes the phone in the terminal. Deny and stop still work there                                    | Agents can only read                                                                                                     | Agents cannot do anything                       |
| Instead of                         | [Tailscale](../../phone.md). Its free plan is for up to six people, for private use                                                                                 | `consent-layer up` on a computer or server of the customer                                                               | Everything                                      |

**C is out.** It makes us the place with the most tokens, and the product exists to protect those.

## What has to change first

These are facts about the code of today. The review of this document tried the first one: with an API that lies, the gateway ran a risk 3 delete, and a send after untrusted content, without an approval.

| Today                                                                                                                                                                                                                                      | What a hosted version needs                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The gateway runs a call if the API answers `ALLOW`. Its own check refuses only what its own file forbids. Always blocked are only protected files and commands, and a risk 3 call after untrusted content. The API counts the limits alone | **The gateway decides itself.** It takes rules, manifests, known tools and trust only if a key of the customer signed them. If its own answer is ASK, it never runs a call because the API says `ALLOW` or `DELAY`. It counts the limits itself |
| The gateway runs a held call if the API returns it as approved (`via: "approval"`). It does not check who approved                                                                                                                         | The API passes on the signature of the phone, or of `approver.key`, and the gateway checks it. For a team it also knows each person's key, their role and how many people must approve                                                          |
| The phone signs the operation, the id and a hash of the parameters. The name of the action, the server, the agent, the risk and the provenance are not in it. A changed server can show "read file" for "delete file"                      | Sign the whole action. This is in the backlog of PLAN.md already                                                                                                                                                                                |
| The API makes the token for the pairing and compares the code that you type. A changed API can accept any key                                                                                                                              | Put a secret into the QR code, and let the terminal check the code and keep the phone's key for the gateway. The first half is in the backlog already                                                                                           |
| A signature for "kill switch off" or for an older revision could be used again, if the API did not remember it                                                                                                                             | Each signed change has a number that only goes up. The gateway remembers the highest one. This counts for all eight operations that loosen something                                                                                            |
| The approvals app is a web page. Whoever serves it can change it                                                                                                                                                                           | Approve only in the [mobile app](../../mobile.md). It must first learn rules, tools, gateways and trust, tell people what waits, and be in the stores. Today it does none of these                                                              |
| `approver.key` is on the owner's computer, and the API listens only there. A thief needs both                                                                                                                                              | A hosted API is open to the internet, so a thief needs only the key. We never replace `approver.pub` when somebody asks. A lost key means a new installation, confirmed at the gateway                                                          |
| `data.key` encrypts waiting parameters. It is a file                                                                                                                                                                                       | One key for each customer in a key service. It costs $1 a month for each                                                                                                                                                                        |

Two things fit already. One installation is one customer ([teams](../../teams.md)), so no mistake in a query can show one customer the data of another. Keep that: each customer gets an own process, database, database user and key. And the API makes about 40 decisions a second on one laptop ([performance](../../performance.md)), which is enough for one customer.

With all of this, a broken-in server can still read the parameters, and hide a deny, a cancel or a stop. The kill switch in the customer's own file keeps working.

**These changes also make the version on your own computer safer,** so they are worth building without a cloud.

## A: the relay

The customer's computer opens a connection to us, and we give it a name such as `k3f9.example.net`. The phone opens that name. We pass the bytes on. The TLS connection ends on the customer's computer, not with us, so we see only addresses, times and sizes.

- **The name belongs to us.** So we, or somebody who breaks in, can get a second certificate for it and sit in between. This is visible in the public lists of certificates, but nobody looks there. The phone must check a key of the installation, which comes with the QR code. The mobile app can do that. A web page cannot.
- Passkeys belong to the name. If the customer leaves, they pair their phones again.
- People will try to use a free relay for other traffic. It needs an account, a limit for each customer, and a check that the other end is Consent Layer.
- **Its value is small.** Tailscale does the same, and it is better tested. The relay only removes one account and about ten minutes of setup.

## B: a hosted API for teams

```text
the customer                             we
agent -> gateway -> tools                one for each customer:
            |                              API  +  its own database  +  its own key
            +------- HTTPS ------------>   web page that shows and stops
phone app --+------- HTTPS ------------>
owner's terminal with approver.key --->
```

- The gateway and the tokens of the tools stay with the customer.
- The data is stored in one region in the EU first. If one of us reads it from India, that is a transfer under the GDPR, and it needs a contract for that.
- Backups each day, encrypted with the customer's key, kept for 30 days in a second place. A test restore each month, by a program.
- A customer can take their database and run the same version themselves. The software is open, so they are never locked in.
- Deleting a customer deletes the database, the key and, after 30 days, the last backup.
- **Goal: 99.9%, which is 43 minutes a month.** If the API is down, agents can only read. That is the safe way to fail, and customers will notice it at once. It needs two servers, and two people who can get up at night.

What a hosted version needs and we do not have: accounts and billing, a page for the state of the service, error tracking that never gets a parameter, uptime and cost alerts, limits for each customer, updates for all customers one after the other, and a written plan for a break-in.

## Costs

The memory was measured on 2026-12-30 on a laptop, during a short browser test. Prices are from the sources below. "Estimate" means that there is no source for it.

| For one customer                  |                 Memory |
| --------------------------------- | ---------------------: |
| API                               |                 295 MB |
| Approvals app                     |                 185 MB |
| A database in a shared PostgreSQL | about 50 MB (estimate) |
| Redis                             |                   4 MB |
| **Together**                      |       **about 530 MB** |

A server with 8 GB (Hetzner CCX13) costs €43.49 a month without tax. It holds 13 customers, if 10% stays free for the system. With a second server for a failure, one customer costs about €7 a month. With $1.15 for €1 and $1 for the key, that is about $9.

**What is left of a payment.** A seller of record such as Paddle takes 5% and $0.50 of each payment, and handles the sales tax of each country. Under $10 the price is by agreement, so the first line is a guess.

| Plan                                  | Customer pays |    Fee |           Servers |                       Left |
| ------------------------------------- | ------------: | -----: | ----------------: | -------------------------: |
| One person, monthly, hosted           |            $8 |  $0.90 |                $9 | a loss of about $2 a month |
| One person, yearly, relay             |    $96 a year |  $5.30 | in the next table |           about $90 a year |
| Team of 5, monthly, hosted, $15 each  |           $75 |  $4.25 |                $9 |          about $62 a month |
| Team of 5, monthly, hosted, $25 each  |          $125 |  $6.75 |                $9 |         about $109 a month |
| Team of 5, yearly, runs it themselves |   $900 a year | $45.50 |              none |          about $854 a year |

**What it costs before the first customer,** in the first year and without any salary:

|                                              |                    A. Relay |                   B. Hosted for teams |      Teams run it themselves |
| -------------------------------------------- | --------------------------: | ------------------------------------: | ---------------------------: |
| Servers, backups, monitoring                 |           $1,200 (estimate) |                     $3,000 (estimate) |                           $0 |
| Test by an outside security company          |           $5,000 to $15,000 |                    $15,000 to $30,000 |            $5,000 to $15,000 |
| SOC 2, Type II                               |                  not needed |                    $15,000 to $50,000 |                   not needed |
| Lawyer: terms, privacy policy, data contract | $3,000 to $8,000 (estimate) |           $3,000 to $8,000 (estimate) |  $2,000 to $5,000 (estimate) |
| Insurance                                    |            ask for an offer |                      ask for an offer |             ask for an offer |
| **Together**                                 |       **$9,200 to $24,200** |                **$36,000 to $91,000** |        **$7,000 to $20,000** |
| **Customers to pay for that**                | **about 100 to 270 people** | **about 28 to 70 teams of 5, at $25** | **about 9 to 24 teams of 5** |

The app stores cost about $125 more in the first year. The work of building and running it is not in these numbers. For B it is the biggest part: two people on call cost more than everything else together.

## Prices

PLAN.md says: Free, Pro for about $8 a month, Teams for about $15 for each person and month. Others in this market, as listed in December 2026: Preloop has Pro for $12 and Team for $120 a month, a free open edition, and one that customers run themselves for $6,000 a year with up to 25 people. Scalekit has $99 a month with 5 people, and $10 for each more.

A proposal:

| Plan             | Price                                                         | What is in it                                                                                                                            |
| ---------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Free             | $0                                                            | Everything that is there today, for one person and for teams. This stays, and the license says so                                        |
| Pro              | $96 a year, no monthly payment                                | The mobile app from the store, ready to use, and the relay if people want it                                                             |
| Teams            | $15 for each person and month, at least 5 people, paid yearly | Help by email in one working day, a license without the duties of the AGPL, and help with [the report for an audit](../../compliance.md) |
| Hosted for teams | At least $25 for each person and month                        | B, and only after everything in "What has to change first" is done                                                                       |

- No plan may sell safety. The kill switch, approvals, the audit log, security updates and news about security holes are free for everybody, at the same time.
- Yearly payment, because the fixed $0.50 of each payment is 6% of $8.
- **What does a team buy?** Mostly the help. The AGPL asks for the source from those who give copies to others, and from those who change the program and let others use it over a network. A team that runs it unchanged for itself has few duties. Some companies forbid the AGPL, and only those need the other license.
- A license without the AGPL needs the right to all of the code. So each outside contributor must agree to that before their first change is merged. Today there is no such agreement.

## Risks

| Risk                                               | How bad                                                | What helps                                                                                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Somebody breaks into the hosted API and runs calls | It ends the product                                    | The gateway decides itself and checks signatures. Do not start B before that                                                                                                      |
| Somebody steals a customer's `approver.key`        | They can remove the phones, pair their own and approve | A message to every phone when a phone is added or removed. A day of waiting before a new phone may approve, and before the key itself may approve after the last phone is removed |
| Somebody takes over a customer's account with us   | They ask us for a new key                              | We never replace a key                                                                                                                                                            |
| Somebody reads the parameters of all customers     | Very bad, and we must report it                        | One database and one key for each customer, access only with two people, no parameters in logs. It never gets to zero                                                             |
| We are down                                        | Agents of all customers stop                           | Two servers, a tested plan. Never "let everything run" as a way out                                                                                                               |
| One of us, or a police order                       | We can read what the API can read                      | Say it openly. Offer the version for the customer's own server                                                                                                                    |
| A bad update reaches all customers                 | All agents stop, or a rule fails                       | One customer first, then 10%, then all. The upgrade makes a checked backup already                                                                                                |
| Too few customers                                  | $36,000 to $91,000 are gone                            | Sell first. See the next part                                                                                                                                                     |
| One person runs all of it                          | Illness or a holiday stops it                          | No B with one person                                                                                                                                                              |
| A bigger company offers the same                   | We cannot win with a cloud                             | Stay the open one that runs with the customer                                                                                                                                     |
| Payouts to India                                   | Late or less money                                     | Paddle pays in 13 currencies, and the rupee is not one of them. Ask a bank and an accountant first                                                                                |

**The law.** This is not legal advice. These are questions for a lawyer.

- With A and B we process data for our customers. Under the GDPR that needs a contract with each customer (Article 28), a list of the companies that we use, and a report to the customer after a break-in without undue delay (Article 33). A needs less, because we see less.
- India is not on the EU's list of countries with enough protection. Which contract do we need to read data from there, and do we need a representative in the EU?
- The Cyber Resilience Act of the EU: since September 2026, makers of software must report a hole that attackers use within 24 hours. Does this count for us as soon as we sell the license or support? One person cannot always do that.
- The rules of the DPDP Act in India come into force in May 2027 for most duties.
- A privacy policy must say: what we keep, why, where, for how long, who else gets it, and how to get or delete it. The terms must say: what we promise, what we do not promise, what happens to the data at the end, and that a customer is responsible for their agents.
- "Consent Layer approved it" must never sound like our promise. A person approves. We only ask.

## Order, and when to stop

1. **Ask.** Ten talks with people who use it. Three questions: what stopped you at the setup, who else has to say yes, and what would you pay for. Cost: time.
2. **Ask the lawyer** about the Cyber Resilience Act and the license, then **sell support and the license** to three teams, before anything new is built. If nobody pays in three months, stop here, and keep the project open and free.
3. **Let the gateway decide itself and check signatures.** It makes every installation safer, so it does not depend on the cloud.
4. **The relay,** only if at least half of the people in step 1 stopped at Tailscale, and only if the phone checks the installation's own key.
5. **The hosted API,** only if ten teams say in writing that they would pay, if everything in "What has to change first" is done and tested by an outside company, and if there are two people to run it.

## Decisions for the owner

1. Is this a business, or an open project that others may support?
2. May a company buy a license without the AGPL? Then add an agreement for contributors now, while there are few.
3. Is Pro worth a price without a relay? If not, have only Free and Teams.
4. Who is the second person?

## Sources

Read on 2026-12-30. Prices change, so look again before you decide. The fees of the app stores ($99 a year at Apple, $25 once at Google) and the exchange rate were not looked up.

- Servers: [Hetzner](https://www.hetzner.com/cloud/general-purpose/), the price for Nuremberg. Helsinki costs €36.99
- Keys: [AWS KMS](https://aws.amazon.com/kms/pricing/)
- Payments: [Paddle's prices](https://www.paddle.com/pricing) and [its payouts](https://www.paddle.com/help/manage/get-paid/can-i-be-paid-in-my-local-currency)
- SOC 2: [Drata](https://drata.com/grc-central/soc-2/how-much-does-a-soc-2-audit-cost) says $25,000 to $50,000 for the first year of a small company, [Probo](https://www.probo.com/blog/2025-03-04-what-is-soc2-cost) about $15,000 for fewer than 15 people. Both sell tools for it
- Security test: [Blaze](https://www.blazeinfosec.com/post/how-much-does-penetration-testing-cost/) and [Astra](https://www.getastra.com/blog/penetration-testing/cost/). Both sell tests. A and the last column count one small test, B counts the API, the web page and the mobile app
- Other products: [Preloop](https://toolradar.com/tools/preloop), by another company, and [Scalekit](https://www.scalekit.com/pricing/agent-gateway)
- Private use: [Tailscale's plans](https://tailscale.com/pricing)
- EU: [transfers of data](https://edpb.europa.eu/system/files/2023-02/edpb_guidelines_05-2021_interplay_between_the_application_of_art3-chapter_v_of_the_gdpr_v2_en_0.pdf), [countries with enough protection](https://commission.europa.eu/law/law-topic/data-protection/international-dimension-data-protection/adequacy-decisions_en), [reports under the Cyber Resilience Act](https://digital-strategy.ec.europa.eu/en/policies/cra-reporting)
- India: [DPDP Rules, press office of the government](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf)
