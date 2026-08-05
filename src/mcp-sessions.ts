export interface ClosableMcpTransport {
  close(): Promise<void>;
}

export interface McpSessionCloseResult {
  sessionId: string;
  error?: unknown;
}

export interface McpSessionReservation {
  id: string;
  evictedCloseResults: Promise<McpSessionCloseResult[]>;
}

interface McpSessionEntry<TTransport> {
  transport: TTransport;
  lastActivityAt: number;
  inFlight: number;
  initializing: boolean;
  handshakeDeadlineAt?: number;
}

interface McpSessionReservationEntry<TTransport> {
  transport?: TTransport;
  handshakeDeadlineAt: number;
}

export interface McpSessionRegistryOptions {
  now?: () => number;
  maxSessions?: number;
  handshakeTimeoutMs?: number;
}

export class McpSessionRegistry<TTransport extends ClosableMcpTransport> {
  private readonly sessions = new Map<string, McpSessionEntry<TTransport>>();
  private readonly reservations = new Map<string, McpSessionReservationEntry<TTransport>>();
  private readonly now: () => number;
  private readonly configuredMaxSessions: number;
  private readonly handshakeTimeoutMs: number;
  private nextReservationId = 0;

  constructor(options: McpSessionRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.configuredMaxSessions = options.maxSessions ?? 128;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 30_000;
  }

  get size(): number {
    return this.sessions.size;
  }

  get pendingReservations(): number {
    return this.reservations.size;
  }

  get occupiedCapacity(): number {
    return this.sessions.size + this.reservations.size;
  }

  get maxSessions(): number {
    return this.configuredMaxSessions;
  }

  get activeRequests(): number {
    let count = 0;
    for (const entry of this.sessions.values()) count += entry.inFlight;
    return count;
  }

  get initializingSessions(): number {
    let count = 0;
    for (const entry of this.sessions.values()) {
      if (entry.initializing) count += 1;
    }
    return count;
  }

  get atCapacity(): boolean {
    return this.occupiedCapacity >= this.configuredMaxSessions;
  }

  tryReserveSlot(): McpSessionReservation | undefined {
    let evicted: Array<{ sessionId: string; transport: TTransport }> = [];
    if (this.atCapacity) {
      const oldestIdle = Array.from(this.sessions, ([sessionId, entry]) => ({
        sessionId,
        ...entry,
      }))
        .filter((entry) => entry.inFlight === 0 && !entry.initializing)
        .sort((left, right) => left.lastActivityAt - right.lastActivityAt)[0];
      if (!oldestIdle) return undefined;

      this.sessions.delete(oldestIdle.sessionId);
      evicted = [{
        sessionId: oldestIdle.sessionId,
        transport: oldestIdle.transport,
      }];
    }

    const id = `mcp_reservation_${++this.nextReservationId}`;
    this.reservations.set(id, {
      handshakeDeadlineAt: this.now() + this.handshakeTimeoutMs,
    });
    return {
      id,
      evictedCloseResults: closeSessions(evicted),
    };
  }

  attachReservationTransport(reservationId: string, transport: TTransport): void {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) {
      throw new Error(`Unknown or consumed MCP session reservation: ${reservationId}`);
    }
    reservation.transport = transport;
  }

  commitReservation(
    reservationId: string,
    sessionId: string,
    transport: TTransport,
  ): void {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) {
      throw new Error(`Unknown or consumed MCP session reservation: ${reservationId}`);
    }
    if (this.sessions.has(sessionId)) {
      throw new Error(`MCP session already exists: ${sessionId}`);
    }
    this.reservations.delete(reservationId);

    const now = this.now();
    this.sessions.set(sessionId, {
      transport: reservation.transport ?? transport,
      lastActivityAt: now,
      inFlight: 1,
      initializing: true,
      handshakeDeadlineAt: now + this.handshakeTimeoutMs,
    });
  }

  releaseReservation(reservationId: string): boolean {
    return this.reservations.delete(reservationId);
  }

  markActive(sessionId: string): TTransport | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;

    entry.inFlight += 1;
    entry.lastActivityAt = this.now();
    return entry.transport;
  }

  markIdle(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    if (entry.inFlight === 0) {
      throw new Error(`MCP session activity underflow: ${sessionId}`);
    }

    entry.inFlight -= 1;
    entry.lastActivityAt = this.now();
    return true;
  }

  completeHandshake(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;

    entry.initializing = false;
    entry.handshakeDeadlineAt = undefined;
    entry.lastActivityAt = this.now();
    return true;
  }

  remove(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  async closeStaleHandshakes(): Promise<McpSessionCloseResult[]> {
    const now = this.now();
    const stale = this.takeSessions((entry) =>
      entry.initializing
      && entry.handshakeDeadlineAt !== undefined
      && entry.handshakeDeadlineAt <= now
    );
    for (const [reservationId, reservation] of this.reservations) {
      if (reservation.handshakeDeadlineAt > now) continue;
      this.reservations.delete(reservationId);
      if (reservation.transport) {
        stale.push({
          sessionId: reservationId,
          transport: reservation.transport,
        });
      }
    }
    return closeSessions(stale);
  }

  async closeIdle(idleTimeoutMs: number): Promise<McpSessionCloseResult[]> {
    const cutoff = this.now() - idleTimeoutMs;
    const idle = this.takeSessions((entry) =>
      entry.inFlight === 0
      && !entry.initializing
      && entry.lastActivityAt <= cutoff
    );
    return closeSessions(idle);
  }

  async closeExcess(maxSessions = this.configuredMaxSessions): Promise<McpSessionCloseResult[]> {
    const excessCount = Math.max(0, this.sessions.size - maxSessions);
    if (excessCount === 0) return [];

    const oldestIdle = Array.from(this.sessions, ([sessionId, entry]) => ({
      sessionId,
      ...entry,
    }))
      .filter((entry) => entry.inFlight === 0 && !entry.initializing)
      .sort((left, right) => left.lastActivityAt - right.lastActivityAt)
      .slice(0, excessCount);

    for (const entry of oldestIdle) this.sessions.delete(entry.sessionId);
    return closeSessions(oldestIdle);
  }

  async closeAll(): Promise<McpSessionCloseResult[]> {
    const sessions = Array.from(this.sessions, ([sessionId, entry]) => ({
      sessionId,
      transport: entry.transport,
    }));
    for (const [reservationId, reservation] of this.reservations) {
      if (reservation.transport) {
        sessions.push({
          sessionId: reservationId,
          transport: reservation.transport,
        });
      }
    }
    this.sessions.clear();
    this.reservations.clear();
    return closeSessions(sessions);
  }

  private takeSessions(
    predicate: (entry: McpSessionEntry<TTransport>) => boolean,
  ): Array<{ sessionId: string; transport: TTransport }> {
    const selected: Array<{ sessionId: string; transport: TTransport }> = [];
    for (const [sessionId, entry] of this.sessions) {
      if (!predicate(entry)) continue;
      this.sessions.delete(sessionId);
      selected.push({ sessionId, transport: entry.transport });
    }
    return selected;
  }
}

async function closeSessions<TTransport extends ClosableMcpTransport>(
  sessions: Array<{ sessionId: string; transport: TTransport }>,
): Promise<McpSessionCloseResult[]> {
  return Promise.all(
    sessions.map(async ({ sessionId, transport }) => {
      try {
        await transport.close();
        return { sessionId };
      } catch (error) {
        return { sessionId, error };
      }
    }),
  );
}
