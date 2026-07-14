import { generateViewerId } from './utils.js';

const TICKET_TTL_MS = 10 * 60_000;

/**
 * One-time play tickets so two instances of the same player (e.g. 2× VLC)
 * that share a cached master playlist still get distinct sessions.
 *
 * Flow:
 *  1) Bare share link → master with media URL ?t=TICKET
 *  2) First client hits media+ticket → claim ticket → 302 to clean /p/viewerId/ (no ?t=)
 *  3) That client re-polls clean URL → same session
 *  4) Second client hits same media+ticket (cached master) → ticket already claimed → 302 to NEW viewerId
 */
export class PlayTicketStore {
  constructor() {
    /** @type {Map<string, { token: string, viewerId: string, claimed: boolean, createdAt: number }>} */
    this.tickets = new Map();
    this._timer = setInterval(() => this._purge(), 60_000);
    if (this._timer.unref) this._timer.unref();
  }

  /**
   * @param {string} token
   * @returns {{ viewerId: string, ticket: string }}
   */
  issue(token) {
    this._purge();
    const viewerId = generateViewerId();
    const ticket = generateViewerId();
    this.tickets.set(ticket, {
      token,
      viewerId,
      claimed: false,
      createdAt: Date.now(),
    });
    return { viewerId, ticket };
  }

  /**
   * Claim ticket for first open, or signal fork for second client.
   * @returns {{ action: 'claim', viewerId: string } | { action: 'fork', viewerId: string } | { action: 'invalid' }}
   */
  claim(ticket, token, pathViewerId) {
    this._purge();
    if (!ticket) return { action: 'invalid' };
    const meta = this.tickets.get(ticket);
    if (!meta || meta.token !== token) return { action: 'invalid' };
    // Path viewer should match what we issued (unless attacker rewrote URL)
    if (pathViewerId && meta.viewerId !== pathViewerId) {
      // Still honor ticket binding to issued viewer for claim; fork uses new id
    }

    if (!meta.claimed) {
      meta.claimed = true;
      meta.claimedAt = Date.now();
      return { action: 'claim', viewerId: meta.viewerId };
    }

    // Already claimed — second player (or cached master). New unique session.
    const viewerId = generateViewerId();
    return { action: 'fork', viewerId };
  }

  _purge() {
    const now = Date.now();
    for (const [k, v] of this.tickets) {
      if (now - v.createdAt > TICKET_TTL_MS) this.tickets.delete(k);
    }
  }

  destroy() {
    clearInterval(this._timer);
    this.tickets.clear();
  }
}
