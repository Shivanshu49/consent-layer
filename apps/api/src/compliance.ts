/**
 * What the audit log can show for a rule, and what it cannot. In docs/compliance.md too: a test
 * compares them.
 */
export const COMPLIANCE = [
  {
    rule: "EU AI Act, Article 12 (record-keeping)",
    shows:
      "Every tool call that an agent asked for, with its time, its risk, where the instruction came from and what was decided.",
    events: "action.*",
    not: "What the model was asked and what it answered. Your AI system must log that itself.",
  },
  {
    rule: "EU AI Act, Article 14 and Article 26(2) (human oversight)",
    shows:
      "Which person approved, denied or stopped a call, and each use of the kill switch.",
    events:
      "action.approved, action.approval_added, action.denied, action.cancelled, kill_switch.*, team.*",
    not: "That the person had the training, the time and the authority to judge the call.",
  },
  {
    rule: "EU AI Act, Article 19 and Article 26(6) (keep the logs for at least six months)",
    shows:
      "The age of the oldest event, and that no event is missing since then.",
    events: "all of them",
    not: "That you keep the database and its backups. You have to do that. An erasure of details stays visible as data.erased.",
  },
  {
    rule: "SOC 2, CC6.1 to CC6.3 (access)",
    shows:
      "Who was added with which role, each change of a role, who left, and each sign-in and passkey.",
    events: "team.*, auth.*",
    not: "Access to the computer, the database and the tools themselves.",
  },
  {
    rule: "SOC 2, CC7.2 and CC7.3 (monitoring and evaluation)",
    shows:
      "Blocked calls, calls that content asked for, changed tool definitions and failed sign-ins.",
    events: "action.proposed, tools.*, auth.*failures, proposal.rate_limited",
    not: "That somebody looked at them in time.",
  },
  {
    rule: "SOC 2, CC8.1 (change management)",
    shows:
      "Each change of the rules, with the hash of its content and who confirmed or rejected it.",
    events: "policies.*, tools.confirmed, gateway.*, trust.*",
    not: "Changes of the software and of the computer.",
  },
] as const;
