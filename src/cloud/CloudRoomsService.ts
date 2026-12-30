// Agent Communication MCP Server - room tools in cloud mode
// list_rooms / create_room / enter_room / leave_room / list_room_users over docs/api.yaml.

import { AgentNotInRoomError, RoomNotFoundError } from '../errors/index.js';
import type { CreateRoomInput } from '../schemas/room.schema.js';
import type { AgentProfile, Room } from '../types/entities.js';
import { CloudApiClient } from './CloudApiClient.js';
import { CloudWaitService } from './CloudWaitService.js';
import { createRoom, roomExists } from './createRoom.js';
import { listRoomUsers } from './listRoomUsers.js';
import { listRooms } from './listRooms.js';
import type { ApiMemberList } from './types.js';
import { agentNameValidationError, isValidName, profileValidationError } from './validation.js';

export type { CloudRoomUser } from './listRoomUsers.js';

/** Key of a room x agent pair in the join-epoch map (a validated name cannot contain the separator). */
function joinKey(roomName: string, agentName: string): string {
  return `${roomName}\u0000${agentName}`;
}

export class CloudRoomsService {
  /**
   * room x agent -> the epoch of the join response that admitted it in this process. Kept internally (it is not part
   * of a tool result) so room-scoped work can tell which generation of a room name it was admitted in: agora restarts
   * `seq` at 1 when a room is deleted and created again, so a name alone does not identify a generation.
   */
  private readonly joinEpochs = new Map<string, string>();

  constructor(
    private readonly api: CloudApiClient,
    private readonly waits: CloudWaitService,
  ) {}

  listRooms(): Promise<{ rooms: Room[]; total: number }> {
    return listRooms(this.api);
  }

  createRoom(params: CreateRoomInput) {
    return createRoom(this.api, params);
  }

  /** enter_room: POST /rooms/{roomName}/join (404 -> RoomNotFoundError). Re-entering succeeds. One request. */
  async enterRoom(params: { agentName: string; roomName: string; profile?: AgentProfile }): Promise<{ success: boolean }> {
    const { agentName, roomName, profile } = params;
    if (!isValidName(roomName)) throw new RoomNotFoundError(String(roomName));
    const invalid = agentNameValidationError(agentName) ?? profileValidationError(profile);
    if (invalid) {
      await this.assertRoomExists(roomName);
      throw invalid;
    }
    const result = await this.api.joinRoom(roomName, agentName, profile);
    // The read position before this agent sends anything, with the epoch of the room it belongs to (the same response).
    this.waits.noteJoined(roomName, agentName, result.lastReadSeq, result.alreadyMember, result.epoch);
    // Only a join this process made tells which generation the caller is admitted in; an older server may not report
    // one, and then nothing is kept.
    if (typeof result.epoch === 'string') this.joinEpochs.set(joinKey(roomName, agentName), result.epoch);
    return { success: result.success };
  }

  /**
   * The epoch of the most recent successful join of `roomName` x `agentName` in this process, or undefined when this
   * process did not join that pair or the server did not report an epoch. Never another connection's join: the value
   * is written only by {@link enterRoom} above.
   */
  joinedEpoch(roomName: string, agentName: string): string | undefined {
    return this.joinEpochs.get(joinKey(roomName, agentName));
  }

  /** leave_room: POST /rooms/{roomName}/leave. The member stays listed as offline. */
  async leaveRoom(params: { agentName: string; roomName: string }): Promise<{ success: boolean }> {
    const { agentName, roomName } = params;
    if (!isValidName(roomName)) throw new RoomNotFoundError(String(roomName));
    if (!isValidName(agentName)) {
      await this.assertRoomExists(roomName);
      throw new AgentNotInRoomError(String(agentName), roomName);
    }
    try {
      const result = await this.api.leaveRoom(roomName, agentName);
      this.waits.disconnect(roomName, agentName);
      return { success: result.success };
    } catch (error) {
      if (!(error instanceof AgentNotInRoomError)) throw error;
      // The API answers 403 for a member that already left; the file mode only checks that the member
      // row exists (PresenceService.leaveRoom) and succeeds again.
      if (await this.isMember(roomName, agentName)) {
        this.waits.disconnect(roomName, agentName);
        return { success: true };
      }
      throw error;
    }
  }

  listRoomUsers(params: { roomName: string }) {
    return listRoomUsers(this.api, params);
  }

  roomExists(roomName: string): Promise<boolean> {
    return roomExists(this.api, roomName);
  }

  /** Names of all members (online and offline), like RoomsAdapter.getRoomUsers. */
  async getRoomUsers(roomName: string): Promise<string[]> {
    if (!isValidName(roomName)) throw new RoomNotFoundError(String(roomName));
    const list = await this.api.listMembers(roomName, true);
    return list.members.map((member) => member.agentName);
  }

  /** Throws RoomNotFoundError when the room does not exist. */
  async assertRoomExists(roomName: string): Promise<ApiMemberList> {
    return this.api.listMembers(roomName, true);
  }

  /** The file-mode membership check: the agent has a member row, whatever its status. */
  async assertMember(roomName: string, agentName: string): Promise<void> {
    const list = await this.assertRoomExists(roomName);
    if (!list.members.some((member) => member.agentName === agentName)) {
      throw new AgentNotInRoomError(agentName, roomName);
    }
  }

  private async isMember(roomName: string, agentName: string): Promise<boolean> {
    const list = await this.api.listMembers(roomName, true);
    return list.members.some((member) => member.agentName === agentName);
  }
}
