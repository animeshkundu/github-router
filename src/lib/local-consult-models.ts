/**
 * The two ids the local endpoint publishes for its consultants.
 *
 * These are opaque wire ids, not observations about what answers behind them:
 * nothing here claims a model name, window, price, speed or effort ladder for
 * either one. That is why they live in a leaf module — the profile contracts
 * declare them, and the egress module sends them, without either side having to
 * guess a backend identity.
 *
 * Neither id may become a Claude Code `/model` row. A picker row selects the
 * LEAD a session runs on; these two are consult roles. Pi deliberately mirrors
 * both as models.json rows because on that surface a consultant is itself a
 * model row, which is the one exception to the rule.
 */
export const LOCAL_CONSULT_MODELS = Object.freeze({
  advisor: "advisor",
  oracle: "oracle",
} as const)
