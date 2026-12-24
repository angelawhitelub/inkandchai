'use strict';

/**
 * Order lines as a customer may receive them. `_clone` holds what the team
 * wrote when it copied an order: which login made it, the internal note, the
 * original's AWB (admin-clone-order). None of that leaves the admin.
 */
function customerLines(cart) {
  if (!Array.isArray(cart)) return cart;
  return cart.map((line) => {
    if (!line || typeof line !== 'object' || !line._clone) return line;
    const { _clone, ...rest } = line;
    return rest;
  });
}

module.exports = { customerLines };
