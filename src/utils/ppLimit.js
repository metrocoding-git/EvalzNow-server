/**
 * Each Unit/Capsule can have a maximum of 750000 performance points (+/-) per candidate:
 * Direct PP IDs 1 … 750000 and Indirect PP IDs -1 … -750000.
 */
const MAX_PP_ID = 750000;

const PP_LIMIT_MESSAGE = `Each Unit/Capsule can have a maximum of ${MAX_PP_ID} performance points (+/-) per candidate.`;

/** true when the PP ID is outside -750000 … 750000 */
function overPpLimit(ppId) {
  const n = Number(ppId);
  return Number.isFinite(n) && Math.abs(n) > MAX_PP_ID;
}

module.exports = { MAX_PP_ID, PP_LIMIT_MESSAGE, overPpLimit };
