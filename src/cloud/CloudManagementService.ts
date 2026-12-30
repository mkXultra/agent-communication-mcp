// Agent Communication MCP Server - management tools in cloud mode
// get_status -> GET /status, clear_room_messages -> DELETE /rooms/{roomName}/messages (D2).

import { RoomNotFoundError } from '../errors/index.js';
import { CloudApiClient } from './CloudApiClient.js';
import { CloudWaitService } from './CloudWaitService.js';
import { getStatus } from './getStatus.js';
import { isValidName } from './validation.js';

export type { CloudRoomStats } from './getStatus.js';

export class CloudManagementService {
  constructor(
    private readonly api: CloudApiClient,
    private readonly waits: CloudWaitService,
  ) {}

  getStatus(_params?: { roomName?: string }) {
    return getStatus(this.api);
  }

  /** clear_room_messages. `confirm=true` is only sent when confirmed (400 -> ConfirmationRequiredError). */
  async clearRoomMessages(params: {
    roomName: string;
    confirm: boolean;
  }): Promise<{ success: boolean; roomName: string; clearedCount: number }> {
    const { roomName } = params;
    if (!isValidName(roomName)) throw new RoomNotFoundError(String(roomName));
    const result = await this.api.clearRoomMessages(roomName, Boolean(params.confirm));
    this.waits.invalidateRoom(roomName);
    return { success: result.success, roomName: result.roomName, clearedCount: result.clearedCount };
  }
}
