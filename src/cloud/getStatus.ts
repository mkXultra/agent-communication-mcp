import { RoomNotFoundError } from '../errors/index.js';
import type { CloudApiClient } from './CloudApiClient.js';
import type { ApiStatus } from './types.js';

const MEMBER_LOOKUP_CONCURRENCY = 5;

export interface CloudRoomStats {
  name: string;
  onlineUsers: number;
  totalMessages: number;
  storageSize: number;
}

export async function getStatus(api: CloudApiClient, signal?: AbortSignal): Promise<{
  rooms: CloudRoomStats[];
  totalRooms: number;
  totalOnlineUsers: number;
  totalMessages: number;
}> {
  const status = await api.getStatus(signal);
  return {
    rooms: status.rooms.map((room) => ({
      name: room.roomName,
      onlineUsers: room.onlineCount,
      totalMessages: room.messageCount,
      storageSize: room.storageBytes ?? 0,
    })),
    totalRooms: status.totalRooms,
    totalOnlineUsers: await countOnlineAgents(api, status, signal),
    totalMessages: status.totalMessages,
  };
}

// Count each online name once across rooms. Only incomplete lists need a separate request.
async function countOnlineAgents(api: CloudApiClient, status: ApiStatus, signal?: AbortSignal): Promise<number> {
  const rooms = status.rooms.filter((room) => room.onlineCount > 0);
  if (rooms.length <= 1) return rooms[0]?.onlineCount ?? 0;

  const names = new Set<string>();
  const queue = [...rooms];
  const worker = async (): Promise<void> => {
    for (let room = queue.shift(); room; room = queue.shift()) {
      try {
        const members = room.members && !room.membersTruncated
          ? room.members
          : (await api.listMembers(room.roomName, false, { signal })).members;
        for (const member of members) {
          if (member.status === 'online') names.add(member.agentName);
        }
      } catch (error) {
        // A room deleted since GET /status has nobody online any more.
        if (!(error instanceof RoomNotFoundError)) throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MEMBER_LOOKUP_CONCURRENCY, rooms.length) }, worker));
  return names.size;
}
