/**
 * Spawn Authority
 *
 * Issues a one-time secret for every app process the supervisor starts, and lets
 * the IPC handlers check that an `app.register` call comes from that process.
 * The registered identity and capabilities come from the manifest the supervisor
 * spawned, not from what the connecting client sends.
 */

import type { PackageManifest } from "@openclawos/protocol";
import { randomBytes, timingSafeEqual } from "node:crypto";

export interface SpawnTicket {
  appId: string;
  manifest: PackageManifest;
  /** Whether a live IPC connection is currently registered with this ticket */
  bound: boolean;
}

export class SpawnAuthority {
  private tickets = new Map<string, SpawnTicket>();

  /** Issue a new secret for a freshly spawned app process. */
  issue(manifest: PackageManifest): string {
    const token = randomBytes(32).toString("hex");
    this.tickets.set(token, { appId: manifest.id, manifest, bound: false });
    return token;
  }

  /** Look up the ticket for a secret, or undefined if it is unknown or revoked. */
  verify(token: unknown): SpawnTicket | undefined {
    if (typeof token !== "string" || token.length === 0) {
      return undefined;
    }
    const candidate = Buffer.from(token);
    for (const [known, ticket] of this.tickets) {
      const expected = Buffer.from(known);
      if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
        return ticket;
      }
    }
    return undefined;
  }

  /** Mark the ticket as used by a live connection. Returns false if it already is. */
  bind(token: string): boolean {
    const ticket = this.tickets.get(token);
    if (!ticket || ticket.bound) {
      return false;
    }
    ticket.bound = true;
    return true;
  }

  /** Release the ticket when its connection closes, so the same process can reconnect. */
  unbind(token: string): void {
    const ticket = this.tickets.get(token);
    if (ticket) {
      ticket.bound = false;
    }
  }

  /** Forget a secret when its process exits. */
  revoke(token: string): void {
    this.tickets.delete(token);
  }
}
