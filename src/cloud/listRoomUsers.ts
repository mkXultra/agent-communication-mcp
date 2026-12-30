import { RoomNotFoundError } from '../errors/index.js';
import type { AgentProfile } from '../types/entities.js';
import type { CloudApiClient } from './CloudApiClient.js';
import { isValidName } from './validation.js';

export interface CloudRoomUser {
  name: string;
  status: 'online' | 'offline';
  messageCount: number;
  profile?: AgentProfile;
}

export async function listRoomUsers(api: CloudApiClient, { roomName }: { roomName: string }, signal?: AbortSignal) {
  if (!isValidName(roomName)) throw new RoomNotFoundError(String(roomName));
  const list = await api.listMembers(roomName, true, { signal });
  const users = list.members
    .map(
      (member): CloudRoomUser => ({
        name: member.agentName,
        status: member.status,
        // Presence.messageCount is never incremented by the file mode either.
        messageCount: 0,
        ...(member.profile !== undefined ? { profile: member.profile } : {}),
      }),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  return { roomName, users, onlineCount: list.onlineCount };
}
