import * as fs from 'fs/promises';
import * as path from 'path';
import { MessageNotFoundError, StorageError } from '../../errors/AppError';
import { Message, MessageStorageData, GetMessagesParams } from './types/messaging.types';
import { getDataDirectory } from '../../utils/dataDir';
import { LockService } from '../../services/LockService';

export class MessageStorage {
  private readonly dataDir: string;
  private readonly lockService: LockService;

  constructor(dataDir: string = getDataDirectory(), lockService?: LockService) {
    this.dataDir = dataDir;
    this.lockService = lockService || new LockService(dataDir);
  }

  private getMessagesFilePath(roomName: string): string {
    return path.join(this.dataDir, 'rooms', roomName, 'messages.jsonl');
  }

  private async ensureDirectoryExists(dirPath: string): Promise<void> {
    try {
      await fs.mkdir(dirPath, { recursive: true });
    } catch (error) {
      throw new StorageError(
        'createDirectory',
        `Failed to create directory: ${dirPath}`
      );
    }
  }

  async saveMessage(roomName: string, messageData: MessageStorageData): Promise<void> {
    const filePath = this.getMessagesFilePath(roomName);
    const dirPath = path.dirname(filePath);
    
    try {
      await this.lockService.withLock(`rooms/${roomName}/messages.jsonl`, async () => {
        await this.ensureDirectoryExists(dirPath);
        
        const jsonLine = JSON.stringify(messageData) + '\n';
        await fs.appendFile(filePath, jsonLine, 'utf8');
      });
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      throw new StorageError(
        'saveMessage',
        `Failed to save message: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async getMessages(params: GetMessagesParams): Promise<{ messages: Message[]; hasMore: boolean }> {
    const filePath = this.getMessagesFilePath(params.roomName);
    const limit = params.limit ?? 20;
    const offset = params.offset ?? 0;
    
    try {
      // Check if file exists
      try {
        await fs.access(filePath);
      } catch {
        if (params.before) throw new MessageNotFoundError(params.before);
        return { messages: [], hasMore: false };
      }

      const fileContent = await fs.readFile(filePath, 'utf8');
      const lines = fileContent.trim().split('\n').filter(line => line.trim());
      
      // Parse all messages
      const allMessages: Message[] = [];
      for (const line of lines) {
        try {
          const data: MessageStorageData = JSON.parse(line);
          const message: Message = {
            ...data,
            roomName: params.roomName
          };
          allMessages.push(message);
        } catch (parseError) {
          // Skip malformed lines
          continue;
        }
      }

      // Reverse send order first so stable sorting keeps same-millisecond posts newest first.
      const newestFirst = (messages: Message[]) =>
        messages.reverse().sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      let filteredMessages = allMessages;
      if (params.before) {
        const index = newestFirst(allMessages).findIndex(msg => msg.id === params.before);
        if (index < 0) throw new MessageNotFoundError(params.before);
        filteredMessages = allMessages.slice(index + 1);
      }
      if (params.mentionsOnly && params.agentName) {
        filteredMessages = filteredMessages.filter(msg =>
          msg.mentions.includes(params.agentName!)
        );
      }
      if (!params.before) newestFirst(filteredMessages);

      // Apply pagination
      const startIndex = offset;
      const endIndex = startIndex + limit;
      const paginatedMessages = filteredMessages.slice(startIndex, endIndex);
      const hasMore = endIndex < filteredMessages.length;

      return {
        messages: paginatedMessages,
        hasMore
      };
    } catch (error) {
      if (error instanceof StorageError || error instanceof MessageNotFoundError) {
        throw error;
      }
      throw new StorageError(
        'readMessages',
        `Failed to read messages: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async getMessageCount(roomName: string): Promise<number> {
    const filePath = this.getMessagesFilePath(roomName);
    
    try {
      // Check if file exists
      try {
        await fs.access(filePath);
      } catch {
        return 0;
      }

      const fileContent = await fs.readFile(filePath, 'utf8');
      const lines = fileContent.trim().split('\n').filter(line => line.trim());
      return lines.length;
    } catch (error) {
      throw new StorageError(
        'getMessageCount',
        `Failed to count messages: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  async getAllMessages(roomName: string): Promise<Message[]> {
    const filePath = this.getMessagesFilePath(roomName);
    
    try {
      // Check if file exists
      try {
        await fs.access(filePath);
      } catch {
        return [];
      }

      const fileContent = await fs.readFile(filePath, 'utf8');
      const lines = fileContent.trim().split('\n').filter(line => line.trim());
      
      // Parse all messages
      const allMessages: Message[] = [];
      for (const line of lines) {
        try {
          const data: MessageStorageData = JSON.parse(line);
          const message: Message = {
            ...data,
            roomName
          };
          allMessages.push(message);
        } catch (parseError) {
          // Skip malformed lines
          continue;
        }
      }

      // Sort by timestamp (oldest first for read tracking)
      allMessages.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      return allMessages;
    } catch (error) {
      throw new StorageError(
        'getAllMessages',
        `Failed to get all messages: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  get dataDirectory(): string {
    return this.dataDir;
  }
}