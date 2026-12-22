import { LockService } from '../services/LockService.js';
import { RoomNotFoundError, RoomAlreadyExistsError, AgentNotInRoomError, ValidationError } from '../errors/index.js';
import { Room } from '../types/index.js';
import type { IRoomsAPI } from '../features/rooms/index.js';
import { getDataDirectory } from '../utils/dataDir.js';
import { getCloudBackend, type CloudBackend } from '../cloud/index.js';

export class RoomsAdapter {
  private api?: IRoomsAPI;
  private messageAdapter?: any; // Will be injected to get message counts
  // Cloud mode (AGENT_COMM_TOKEN set) replaces the features/ implementation and LockService with HTTP calls
  private readonly cloud: CloudBackend | null = getCloudBackend();
  
  constructor(
    private readonly lockService: LockService
  ) {}
  
  setMessageAdapter(messageAdapter: any) {
    this.messageAdapter = messageAdapter;
  }
  
  async initialize(): Promise<void> {
    if (this.cloud) {
      return;
    }
    
    // Dynamic import to avoid circular dependencies
    const { RoomsAPI } = await import('../features/rooms/index.js');
    // Use the dataDir from lockService instead of getDataDirectory()
    const dataDir = (this.lockService as any).dataDir;
    this.api = new RoomsAPI(dataDir);
  }
  
  async listRooms(agentName?: string): Promise<{ rooms: Room[] }> {
    if (this.cloud) {
      return this.cloud.rooms.listRooms();
    }
    
    if (!this.api) {
      await this.initialize();
    }
    
    // LockService is now handled in the storage layer
    const result = await this.api!.listRooms(agentName);
    // Convert RoomListItem[] to Room[]
    const rooms: Room[] = result.rooms.map(item => ({
      name: item.name,
      description: item.description,
      createdAt: new Date().toISOString(), // Since RoomListItem doesn't have createdAt
      messageCount: item.messageCount,
      userCount: item.userCount
    }));
    return { rooms };
  }
  
  async createRoom(params: {
    roomName: string;
    description?: string;
    ephemeral?: boolean;
  }): Promise<{ success: boolean; roomName: string; ephemeral?: boolean }> {
    if (this.cloud) {
      return this.cloud.rooms.createRoom(params);
    }

    // Ephemeral rooms are deleted by the agora server (docs/api.yaml 0.11.0, D22): there is no file-mode counterpart.
    if (params.ephemeral === true) {
      throw new ValidationError('ephemeral', 'ephemeral rooms are only available in cloud mode');
    }

    if (!this.api) {
      await this.initialize();
    }
    
    // Check if room already exists
    const exists = await this.roomExists(params.roomName);
    if (exists) {
      throw new RoomAlreadyExistsError(params.roomName);
    }
    
    // LockService is now handled in the storage layer
    const result = await this.api!.createRoom(params.roomName, params.description);
    return { success: result.success, roomName: result.roomName };
  }
  
  async enterRoom(params: { agentName: string; roomName: string; profile?: any }): Promise<{ success: boolean }> {
    if (this.cloud) {
      return this.cloud.rooms.enterRoom(params);
    }
    
    if (!this.api) {
      await this.initialize();
    }
    
    // Check if room exists
    const exists = await this.roomExists(params.roomName);
    if (!exists) {
      throw new RoomNotFoundError(params.roomName);
    }
    
    // LockService is now handled in the storage layer
    const result = await this.api!.enterRoom(params.agentName, params.roomName, params.profile);
    return { success: result.success };
  }
  
  async leaveRoom(params: { agentName: string; roomName: string }): Promise<{ success: boolean }> {
    if (this.cloud) {
      return this.cloud.rooms.leaveRoom(params);
    }
    
    if (!this.api) {
      await this.initialize();
    }
    
    // Check if room exists
    const exists = await this.roomExists(params.roomName);
    if (!exists) {
      throw new RoomNotFoundError(params.roomName);
    }
    
    // Check if agent is in room
    const isInRoom = await this.api!.isUserInRoom(params.roomName, params.agentName);
    if (!isInRoom) {
      throw new AgentNotInRoomError(params.agentName, params.roomName);
    }
    
    // LockService is now handled in the storage layer
    const result = await this.api!.leaveRoom(params.agentName, params.roomName);
    return { success: result.success };
  }

  /**
   * Cloud mode only: close the WebSocket this instance may still hold for a room x name. When a failed leave has
   * already taken effect on the server, the local binding is cleared before CloudRoomsService reaches its own
   * disconnect, so the identity layer releases the instance-local transport resource here instead of leaving it for
   * the shared backend. File mode has no such connection.
   */
  releaseSocket(roomName: string, agentName: string): void {
    this.cloud?.waits.disconnect(roomName, agentName);
  }

  /**
   * Cloud mode only: the epoch of the join response that admitted `roomName` x `agentName` in this process, or
   * undefined when this process did not join that pair (or the server reports no epoch). It is the generation the
   * binding belongs to: agora restarts `seq` when a room is deleted and created again, so a name alone cannot tell two
   * generations apart. File mode keeps no epoch.
   */
  joinedRoomEpoch(roomName: string, agentName: string): string | undefined {
    return this.cloud?.rooms.joinedEpoch(roomName, agentName);
  }
  
  async listRoomUsers(params: { roomName: string }): Promise<{ roomName: string; users: any[]; onlineCount: number }> {
    if (this.cloud) {
      return this.cloud.rooms.listRoomUsers(params);
    }
    
    if (!this.api) {
      await this.initialize();
    }
    
    // Check if room exists
    const exists = await this.roomExists(params.roomName);
    if (!exists) {
      throw new RoomNotFoundError(params.roomName);
    }
    
    return await this.lockService.withLock(
      `rooms/${params.roomName}/presence.json`,
      async () => {
        const result = await this.api!.getRoomUsers(params.roomName);
        return result;
      }
    );
  }
  
  async roomExists(roomName: string): Promise<boolean> {
    if (this.cloud) {
      return this.cloud.rooms.roomExists(roomName);
    }
    
    if (!this.api) {
      await this.initialize();
    }
    
    return this.api!.roomExists(roomName);
  }
  
  async getRoomUsers(roomName: string): Promise<string[]> {
    if (this.cloud) {
      return this.cloud.rooms.getRoomUsers(roomName);
    }
    
    if (!this.api) {
      await this.initialize();
    }
    
    const result = await this.api!.getRoomUsers(roomName);
    return result.users.map((user: any) => user.name);
  }
}