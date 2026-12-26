import type { Room } from '../types/entities.js';
import type { CloudApiClient } from './CloudApiClient.js';

/** list_rooms: GET /rooms (all pages), sorted by name like RoomService.listRooms. */
export async function listRooms(api: CloudApiClient, signal?: AbortSignal): Promise<{ rooms: Room[]; total: number }> {
  const rooms = (await api.listRooms(signal))
    .map(
      (room): Room => ({
        name: room.name,
        // The API stores a missing description as ''; the file mode leaves it out.
        ...(room.description ? { description: room.description } : {}),
        createdAt: room.createdAt,
        // §5.2: the counts only exist on RoomStatus; list_rooms returns 0.
        messageCount: 0,
        userCount: 0,
        // §5.2 (D16): the last post time the API copied into the room list; left out while the API returns null.
        ...(room.lastMessageAt ? { lastMessageAt: room.lastMessageAt } : {}),
        // D22: the API returns the room's ephemeral flag; a server older than 0.11.0 omits it, meaning false.
        ephemeral: room.ephemeral ?? false,
      }),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  // §5.2: `total` is the API's `count` (all pages are merged, so it is the number of rooms).
  return { rooms, total: rooms.length };
}
