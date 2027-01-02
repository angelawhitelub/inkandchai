'use strict';

/**
 * Order lines as a customer may receive them. `_clone` holds what the team
 * wrote when it copied an order: which login made it, the internal note, the
 * original's AWB (admin-clone-order). None of that leaves the admin. Nor does the
 * day the shop expects the books of a split shipment: nobody promised it.
 */
function customerLines(cart) {
  if (!Array.isArray(cart)) return cart;
  return cart.map((line) => {
    if (!line || typeof line !== 'object' || !(line._clone || line._split)) return line;
    const { _clone, ...rest } = line;
    if (rest._split) { const { wait, ready_at, ...split } = rest._split; rest._split = split; }
    return rest;
  });
}

module.exports = { customerLines };
