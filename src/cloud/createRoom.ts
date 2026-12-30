import { RoomAlreadyExistsError, RoomNotFoundError } from '../errors/index.js';
import type { CreateRoomInput } from '../schemas/room.schema.js';
import type { CloudApiClient } from './CloudApiClient.js';
import { descriptionValidationError, isValidName, roomNameValidationError } from './validation.js';

export async function roomExists(api: CloudApiClient, roomName: string, signal?: AbortSignal): Promise<boolean> {
  if (!isValidName(roomName)) return false;
  try {
    await api.listMembers(roomName, false, { signal });
    return true;
  } catch (error) {
    if (error instanceof RoomNotFoundError) return false;
    throw error;
  }
}

export async function createRoom(api: CloudApiClient, params: CreateRoomInput, signal?: AbortSignal) {
  const invalid = roomNameValidationError(params.roomName) ?? descriptionValidationError(params.description);
  if (invalid) {
    // File mode reports an existing room before it validates the input.
    if (await roomExists(api, params.roomName, signal)) {
      throw new RoomAlreadyExistsError(params.roomName);
    }
    throw invalid;
  }
  const result = await api.createRoom(params.roomName, params.description, { ephemeral: params.ephemeral, signal });
  // D22: a server older than 0.11.0 does not return the flag; a missing value means false.
  return { success: result.success, roomName: result.roomName, ephemeral: result.ephemeral ?? false };
}
