/**
 * Each Unit/Capsule can have a maximum of 2500 performance points (+/-) per candidate:
 * Direct PP IDs 1 … 2500 and Indirect PP IDs -1 … -2500.
 */
const MAX_PP_ID = 2500;

const PP_LIMIT_MESSAGE = `Each Unit/Capsule can have a maximum of ${MAX_PP_ID} performance points (+/-) per candidate.`;

/** true when the PP ID is outside -2500 … 2500 */
function overPpLimit(ppId) {
  const n = Number(ppId);
  return Number.isFinite(n) && Math.abs(n) > MAX_PP_ID;
}

module.exports = { MAX_PP_ID, PP_LIMIT_MESSAGE, overPpLimit };
