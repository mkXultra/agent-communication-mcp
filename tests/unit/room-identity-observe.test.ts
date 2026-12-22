// The identity lifetime an event subscription is bound to (RoomIdentity.observeRoom): a subscription needs a
// successful enter_room on this instance, is refused while the room is suspended by a leave/switch, and its lifetime
// ends with that binding, so a later check cannot keep delivering as an identity the room no longer has. The binding
// also carries the epoch of the join response that admitted it: a same-name re-entry into a new generation of the room
// ends the previous lifetime and pins later subscriptions to the new one.

import { describe, expect, it } from 'vitest';
import { RoomIdentityRequiredError } from '../../src/errors/index.js';
import { RoomBindingRecreatedError, RoomIdentity } from '../../src/server/RoomIdentity.js';

/** The rooms adapter surface RoomIdentity uses; `enter_room` and `leave_room` succeed without an agora. */
class FakeRooms {
  readonly users = [{ name: 'alice', status: 'online' }];
  /** The epoch the next join reports: the test changes it to simulate a deleted and recreated room. */
  epoch: string | undefined = 'epoch-1';
  private readonly joined = new Map<string, string>();
  leaveStarted?: () => void;
  private leaveGate?: Promise<void>;
  private releaseLeave?: () => void;

  /** Makes the next leave wait until {@link finishLeave} is called. */
  blockLeave(): Promise<void> {
    const started = new Promise<void>((resolve) => {
      this.leaveStarted = resolve;
    });
    this.leaveGate = new Promise<void>((resolve) => {
      this.releaseLeave = resolve;
    });
    return started;
  }

  finishLeave(): void {
    this.releaseLeave?.();
  }

  async enterRoom(params: { agentName: string; roomName: string }): Promise<{ success: boolean }> {
    if (this.epoch !== undefined) this.joined.set(`${params.roomName}\u0000${params.agentName}`, this.epoch);
    return { success: true };
  }

  /** What the cloud rooms service reports for the last join of the pair in this process. */
  joinedRoomEpoch(roomName: string, agentName: string): string | undefined {
    return this.joined.get(`${roomName}\u0000${agentName}`);
  }

  async leaveRoom(): Promise<{ success: boolean }> {
    this.leaveStarted?.();
    await this.leaveGate;
    return { success: true };
  }

  async listRoomUsers(): Promise<{ roomName: string; users: unknown[]; onlineCount: number }> {
    return { roomName: 'room', users: this.users, onlineCount: this.users.length };
  }
}

function createIdentity(): { identity: RoomIdentity; rooms: FakeRooms } {
  const rooms = new FakeRooms();
  // Only the methods above are reached; the messaging adapter is unused by these transitions.
  const identity = new RoomIdentity(rooms as any, {} as any);
  return { identity, rooms };
}

const ROOM = 'room';

describe('RoomIdentity event observation lifetime', () => {
  it('needs an enter_room on this instance and refuses a room it never entered', () => {
    const { identity } = createIdentity();
    expect(() => identity.observeRoom(ROOM)).toThrow(RoomIdentityRequiredError);
    expect(() => identity.observeRoom('other-room')).toThrow(RoomIdentityRequiredError);
  });

  it('resolves the name enter_room selected and keeps one lifetime for a same-name re-entry', async () => {
    const { identity } = createIdentity();
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });

    const observation = identity.observeRoom(ROOM);
    expect(observation.agentName).toBe('alice');
    expect(observation.signal.aborted).toBe(false);

    // Idempotent re-entry keeps the binding and the lifetime its subscriptions hold.
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    const again = identity.observeRoom(ROOM);
    expect(again.agentName).toBe('alice');
    expect(again.signal).toBe(observation.signal);
    expect(again.signal.aborted).toBe(false);
  });

  it('refuses a room whose selected-name leave is in flight (suspended) and after it completed', async () => {
    const { identity, rooms } = createIdentity();
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });

    const leaveStarted = rooms.blockLeave();
    const leaving = identity.leaveRoom({ agentName: 'alice', roomName: ROOM });
    await leaveStarted;

    // The old name may already be gone server-side: no new subscription may act as it.
    expect(() => identity.observeRoom(ROOM)).toThrow(RoomIdentityRequiredError);

    rooms.finishLeave();
    await leaving;
    expect(() => identity.observeRoom(ROOM)).toThrow(RoomIdentityRequiredError);
  });

  it('pins the epoch of the join that admitted the binding and ends it when a re-entry reaches a new generation', async () => {
    const { identity, rooms } = createIdentity();
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    const observation = identity.observeRoom(ROOM);
    expect(observation.epoch).toBe('epoch-1');

    // The same generation: an idempotent re-entry keeps the binding and its lifetime.
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    const sameGeneration = identity.observeRoom(ROOM);
    expect(sameGeneration.signal).toBe(observation.signal);
    expect(sameGeneration.epoch).toBe('epoch-1');

    // The room was deleted and created again: the re-entry admits a new generation, so the lifetime opened for the
    // previous one ends (with the terminal reason the events layer reports) and later subscriptions see the new epoch.
    rooms.epoch = 'epoch-2';
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    expect(observation.signal.aborted).toBe(true);
    expect(observation.signal.reason).toBeInstanceOf(RoomBindingRecreatedError);
    const nextGeneration = identity.observeRoom(ROOM);
    expect(nextGeneration.signal).not.toBe(observation.signal);
    expect(nextGeneration.signal.aborted).toBe(false);
    expect(nextGeneration.epoch).toBe('epoch-2');
  });

  it('reports local suspension (admission in flight) and clears it once the entry is restored', async () => {
    const { identity, rooms } = createIdentity();
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    const observation = identity.observeRoom(ROOM);
    expect(observation.isSuspended()).toBe(false);

    // This instance's own leave suspends admission before its response arrives: a stream already admitted must see it.
    const leaveStarted = rooms.blockLeave();
    const leaving = identity.leaveRoom({ agentName: 'alice', roomName: ROOM });
    await leaveStarted;
    expect(observation.isSuspended()).toBe(true);

    rooms.finishLeave();
    await leaving;
    expect(observation.signal.aborted).toBe(true);

    // A new binding starts unsuspended and keeps reporting the room's state.
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    expect(identity.observeRoom(ROOM).isSuspended()).toBe(false);
  });

  it('aborts the lifetime when the selected name leaves or the instance shuts down', async () => {    const { identity } = createIdentity();
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    const observation = identity.observeRoom(ROOM);

    await identity.leaveRoom({ agentName: 'alice', roomName: ROOM });
    expect(observation.signal.aborted).toBe(true);

    // A fresh binding gets a fresh lifetime, not the aborted one.
    await identity.enterRoom({ agentName: 'alice', roomName: ROOM });
    const replacement = identity.observeRoom(ROOM);
    expect(replacement.signal).not.toBe(observation.signal);
    expect(replacement.signal.aborted).toBe(false);

    await identity.shutdown();
    expect(replacement.signal.aborted).toBe(true);
  });
});
