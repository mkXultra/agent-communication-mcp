import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MessageService } from '../../../src/features/messaging/MessageService';
import { RoomService } from '../../../src/features/rooms/room/RoomService';
import { LockService } from '../../../src/services/LockService';
import { ValidationError, RoomNotFoundError, AgentNotInRoomError, WaitCancelledError } from '../../../src/errors/AppError';
import { promises as fs } from 'fs';
import * as path from 'path';

describe('WaitForMessages', () => {
  let messageService: MessageService;
  let roomService: RoomService;
  let lockService: LockService;
  const testDataDir = './test-data-wait';

  beforeEach(async () => {
    // Clean up test data directory before each test
    try {
      await fs.rm(testDataDir, { recursive: true, force: true });
    } catch {
      // Ignore if doesn't exist
    }
    
    lockService = new LockService(testDataDir);
    messageService = new MessageService(testDataDir, undefined, lockService);
    roomService = new RoomService(testDataDir, lockService);
    
    // Create a test room and add agents
    await roomService.createRoom({ roomName: 'test-room', description: 'Test room' });
    await roomService.enterRoom({ agentName: 'alice', roomName: 'test-room' });
    await roomService.enterRoom({ agentName: 'bob', roomName: 'test-room' });
    await roomService.enterRoom({ agentName: 'charlie', roomName: 'test-room' });
  });

  afterEach(async () => {
    // Clean up test data directory after each test
    try {
      await fs.rm(testDataDir, { recursive: true, force: true });
    } catch {
      // Ignore if doesn't exist
    }
  });

  describe('Basic functionality', () => {
    it('should wait for new messages with default timeout', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room'
      };

      // Since no messages are sent, this should timeout
      const result = await messageService.waitForMessages({
        ...params,
        timeout: 1000 // Use shorter timeout for test
      });
      
      expect(result.hasNewMessages).toBe(false);
      expect(result.messages).toHaveLength(0);
      expect(result.timedOut).toBe(true);
    });

    it('should return immediately if there are unread messages', async () => {
      // Send a message first
      await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: 'Hello Alice!'
      });

      const params = {
        agentName: 'alice',
        roomName: 'test-room'
      };

      const result = await messageService.waitForMessages(params);
      
      expect(result.hasNewMessages).toBe(true);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].message).toBe('Hello Alice!');
      expect(result.timedOut).toBe(false);
    });

    it('should wait and return new messages when they arrive', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      };

      // Start waiting for messages
      const waitPromise = messageService.waitForMessages(params);

      // Send a message after a short delay
      setTimeout(async () => {
        await messageService.sendMessage({
          agentName: 'bob',
          roomName: 'test-room',
          message: 'Delayed message'
        });
      }, 100);

      const result = await waitPromise;
      
      expect(result.hasNewMessages).toBe(true);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].message).toBe('Delayed message');
      expect(result.timedOut).toBe(false);
    });

    it('should timeout if no new messages arrive', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 1000
      };

      const startTime = Date.now();
      const result = await messageService.waitForMessages(params);
      const endTime = Date.now();
      
      expect(result.hasNewMessages).toBe(false);
      expect(result.messages).toHaveLength(0);
      expect(result.timedOut).toBe(true);
      expect(endTime - startTime).toBeGreaterThanOrEqual(1000);
      expect(endTime - startTime).toBeLessThan(1500);
    });
  });

  describe('Read/unread status management', () => {
    it('should track read status per agent', async () => {
      // Send multiple messages
      await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: 'Message 1'
      });
      
      const message2 = await messageService.sendMessage({
        agentName: 'charlie',
        roomName: 'test-room',
        message: 'Message 2'
      });

      // Alice reads the first message
      await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room'
      });

      // Send another message
      await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: 'Message 3'
      });

      // Alice should only get the new unread message
      const result = await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room'
      });

      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].message).toBe('Message 3');
    });

    it('should update read status after returning messages', async () => {
      const sentMessage = await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: 'Test message'
      });

      // Alice reads the message
      await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room'
      });

      // Check read status file
      const readStatusPath = path.join(testDataDir, 'rooms', 'test-room', 'read_status.json');
      const readStatusContent = await fs.readFile(readStatusPath, 'utf-8');
      const readStatus = JSON.parse(readStatusContent);

      expect(readStatus.alice).toBeDefined();
      expect(readStatus.alice.lastReadMessageId).toBe(sentMessage.messageId);
      expect(readStatus.alice.lastReadTimestamp).toBeDefined();
    });

    it('should handle multiple agents with different read statuses', async () => {
      // Send messages
      await messageService.sendMessage({
        agentName: 'alice',
        roomName: 'test-room',
        message: 'Message from Alice'
      });

      await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: 'Message from Bob'
      });

      // Bob reads all messages
      const bobResult = await messageService.waitForMessages({
        agentName: 'bob',
        roomName: 'test-room'
      });
      expect(bobResult.messages).toHaveLength(1); // Only Alice's message

      // Charlie hasn't read any messages
      const charlieResult = await messageService.waitForMessages({
        agentName: 'charlie',
        roomName: 'test-room'
      });
      expect(charlieResult.messages).toHaveLength(2); // Both messages

      // Alice only sees Bob's message
      const aliceResult = await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room'
      });
      expect(aliceResult.messages).toHaveLength(1); // Only Bob's message
    });
  });

  describe('Waiting agents tracking', () => {
    it('should track waiting agents in waiting_agents.json', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      };

      // Start waiting
      const waitPromise = messageService.waitForMessages(params);

      // Check waiting agents file after a short delay
      await new Promise(resolve => setTimeout(resolve, 100));
      
      const waitingAgentsPath = path.join(testDataDir, 'rooms', 'test-room', 'waiting_agents.json');
      const waitingAgentsContent = await fs.readFile(waitingAgentsPath, 'utf-8');
      const waitingAgents = JSON.parse(waitingAgentsContent);

      expect(waitingAgents).toHaveLength(1);
      expect(waitingAgents[0].agentName).toBe('alice');
      expect(waitingAgents[0].startTime).toBeDefined();
      expect(waitingAgents[0].timeout).toBe(5000);

      // Send message to complete the wait
      await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: 'Wake up!'
      });

      await waitPromise;

      // Check that agent is removed from waiting list
      const updatedWaitingAgentsContent = await fs.readFile(waitingAgentsPath, 'utf-8');
      const updatedWaitingAgents = JSON.parse(updatedWaitingAgentsContent);
      expect(updatedWaitingAgents).toHaveLength(0);
    });

    it('should send system message when agent starts waiting', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 2000
      };

      // Start waiting
      const waitPromise = messageService.waitForMessages(params);

      // Check for system message
      await new Promise(resolve => setTimeout(resolve, 100));
      
      const messages = await messageService.getMessages({
        roomName: 'test-room'
      });

      const systemMessage = messages.messages.find(m => 
        m.agentName === 'system' && 
        m.message.includes('alice is waiting for new messages')
      );

      expect(systemMessage).toBeDefined();

      // Send message to complete the wait
      await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: 'Hello!'
      });

      await waitPromise;
    });

    it('should send system message when agent stops waiting', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 1000
      };

      // Wait for timeout
      await messageService.waitForMessages(params);

      // Check for system messages
      const messages = await messageService.getMessages({
        roomName: 'test-room'
      });

      const stopMessage = messages.messages.find(m => 
        m.agentName === 'system' && 
        m.message.includes('alice stopped waiting')
      );

      expect(stopMessage).toBeDefined();
    });

    it('should not return those system messages to waiting agents, and get_messages lists them only without mentionsOnly', async () => {
      // Unlike cloud mode, which returns the server notices agora posts as `system`: these would wake every other waiter
      const alice = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 2500 });
      const bob = await messageService.waitForMessages({ agentName: 'bob', roomName: 'test-room', timeout: 1000 });
      expect(bob).toMatchObject({ messages: [], hasNewMessages: false, timedOut: true });
      expect(await alice).toMatchObject({ messages: [], hasNewMessages: false, timedOut: true });

      // Waiting and stopped waiting, for alice and for bob
      const all = await messageService.getMessages({ roomName: 'test-room', agentName: 'alice' });
      expect(all.messages.map(m => m.agentName)).toEqual(['system', 'system', 'system', 'system']);
      const mentioned = await messageService.getMessages({ roomName: 'test-room', agentName: 'alice', mentionsOnly: true });
      expect(mentioned.messages).toEqual([]);
    });
  });

  describe('Deadlock detection', () => {
    it('should detect deadlock when 2 agents wait simultaneously', async () => {
      // Both agents start waiting
      const alicePromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      });

      await new Promise(resolve => setTimeout(resolve, 100));

      const bobPromise = messageService.waitForMessages({
        agentName: 'bob',
        roomName: 'test-room',
        timeout: 5000
      });

      // Bob should get a warning about deadlock
      const bobResult = await bobPromise;
      expect(bobResult.warning).toContain('deadlock');
      expect(bobResult.waitingAgents).toContain('alice');

      // Send message to wake up Alice
      await messageService.sendMessage({
        agentName: 'charlie',
        roomName: 'test-room',
        message: 'Breaking deadlock'
      });

      await alicePromise;
    });

    it('should include all waiting agents in deadlock warning', async () => {
      // Three agents start waiting
      const alicePromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      });

      await new Promise(resolve => setTimeout(resolve, 50));

      const bobPromise = messageService.waitForMessages({
        agentName: 'bob',
        roomName: 'test-room',
        timeout: 5000
      });

      await new Promise(resolve => setTimeout(resolve, 50));

      const charliePromise = messageService.waitForMessages({
        agentName: 'charlie',
        roomName: 'test-room',
        timeout: 5000
      });

      // Charlie should get warning with both Alice and Bob
      const charlieResult = await charliePromise;
      expect(charlieResult.warning).toContain('deadlock');
      expect(charlieResult.waitingAgents).toHaveLength(2);
      expect(charlieResult.waitingAgents).toContain('alice');
      expect(charlieResult.waitingAgents).toContain('bob');

      // Clean up by sending a message
      await roomService.enterRoom({ agentName: 'dave', roomName: 'test-room' });
      await messageService.sendMessage({
        agentName: 'dave',
        roomName: 'test-room',
        message: 'Breaking deadlock'
      });

      await Promise.all([alicePromise, bobPromise]);
    });
  });

  describe('Timeout handling', () => {
    it('should validate timeout range', async () => {
      // Timeout too low
      await expect(messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 500
      })).rejects.toThrow(ValidationError);

      // Timeout too high (the tool allows 7200 seconds)
      await expect(messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 7_200_001
      })).rejects.toThrow("Validation failed for field 'timeout': Timeout cannot exceed 7200000ms");

      // Negative
      await expect(messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: -1000
      })).rejects.toThrow(ValidationError);

      // Valid timeout should work
      const validPromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      });

      // Send message to complete
      setTimeout(async () => {
        await messageService.sendMessage({
          agentName: 'bob',
          roomName: 'test-room',
          message: 'Valid timeout test'
        });
      }, 100);

      await expect(validPromise).resolves.toBeDefined();
    });

    it('should use default timeout when not specified', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room'
      };

      const startTime = Date.now();
      
      // Start waiting without timeout (should use default 30000ms, the tool default)
      const waitPromise = messageService.waitForMessages(params);

      await new Promise(resolve => setTimeout(resolve, 50));
      const waitingAgentsPath = path.join(testDataDir, 'rooms', 'test-room', 'waiting_agents.json');
      const waitingAgents = JSON.parse(await fs.readFile(waitingAgentsPath, 'utf-8'));
      expect(waitingAgents).toEqual([expect.objectContaining({ agentName: 'alice', timeout: 30000 })]);

      // Send message after 100ms to not wait for full default timeout
      setTimeout(async () => {
        await messageService.sendMessage({
          agentName: 'bob',
          roomName: 'test-room',
          message: 'Quick message'
        });
      }, 100);

      const result = await waitPromise;
      const endTime = Date.now();

      expect(result.hasNewMessages).toBe(true);
      expect(endTime - startTime).toBeLessThan(1000);
    });

    it('should accept the maximum timeout of 7200000ms', async () => {
      const waitPromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 7_200_000
      });

      await new Promise(resolve => setTimeout(resolve, 50));
      const waitingAgentsPath = path.join(testDataDir, 'rooms', 'test-room', 'waiting_agents.json');
      const waitingAgents = JSON.parse(await fs.readFile(waitingAgentsPath, 'utf-8'));
      expect(waitingAgents).toEqual([expect.objectContaining({ agentName: 'alice', timeout: 7_200_000 })]);

      await messageService.sendMessage({ agentName: 'bob', roomName: 'test-room', message: 'Within two hours' });
      const result = await waitPromise;
      expect(result.messages.map(m => m.message)).toEqual(['Within two hours']);
      expect(result.timedOut).toBe(false);
    });
  });

  describe('Waiting without a time limit (timeout 0)', () => {
    const waitingAgentsPath = () => path.join(testDataDir, 'rooms', 'test-room', 'waiting_agents.json');
    const readWaitingAgents = async () => JSON.parse(await fs.readFile(waitingAgentsPath(), 'utf-8'));

    it('should keep waiting until a message arrives', async () => {
      let settled = false;
      const startTime = Date.now();
      const waitPromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 0
      }).finally(() => { settled = true; });

      await new Promise(resolve => setTimeout(resolve, 3000));
      expect(settled).toBe(false);
      expect(await readWaitingAgents()).toEqual([expect.objectContaining({ agentName: 'alice', timeout: 0 })]);
      const messages = await messageService.getMessages({ roomName: 'test-room' });
      expect(messages.messages.map(m => m.message)).toContain('alice is waiting for new messages (timeout: none)');

      await messageService.sendMessage({ agentName: 'bob', roomName: 'test-room', message: 'After three seconds' });
      const result = await waitPromise;
      expect(Date.now() - startTime).toBeGreaterThanOrEqual(3000);
      expect(result).toEqual({
        messages: [expect.objectContaining({ agentName: 'bob', message: 'After three seconds' })],
        hasNewMessages: true,
        timedOut: false,
        warning: undefined,
        waitingAgents: undefined
      });
      expect(await readWaitingAgents()).toEqual([]);
    });

    it('should end at once when the signal aborts, removing the waiting entry and consuming nothing', async () => {
      const controller = new AbortController();
      const waitPromise = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 0 }, controller.signal);
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect(await readWaitingAgents()).toHaveLength(1);

      const abortedAt = Date.now();
      controller.abort();
      await expect(waitPromise).rejects.toThrow(WaitCancelledError);
      expect(Date.now() - abortedAt).toBeLessThan(500);
      expect(await readWaitingAgents()).toEqual([]);
      await expect(fs.readFile(path.join(testDataDir, 'rooms', 'test-room', 'read_status.json'), 'utf-8')).rejects.toThrow();

      // Nothing keeps polling for alice: the next message is left for her next call.
      await messageService.sendMessage({ agentName: 'bob', roomName: 'test-room', message: 'For the next call' });
      await new Promise(resolve => setTimeout(resolve, 1500));
      const next = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 1000 });
      expect(next.messages.map(m => m.message)).toEqual(['For the next call']);
    });

    it('should not start when the signal has already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 5000 }, controller.signal)
      ).rejects.toThrow(WaitCancelledError);
      await expect(fs.readFile(waitingAgentsPath(), 'utf-8')).rejects.toThrow();
    });

    it('should be taken over by a newer wait for the same agent and room', async () => {
      const first = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 0 });
      const firstOutcome = first.then(() => 'resolved', (error: unknown) => error);
      await new Promise(resolve => setTimeout(resolve, 300));

      const second = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 5000 });
      const error = await firstOutcome;
      expect(error).toBeInstanceOf(WaitCancelledError);
      expect((error as Error).message).toBe(
        'Waiting for messages ended without a result: a newer wait_for_messages call for the same agent and room took over'
      );

      // The first wait removed its entry before the second one added its own.
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(await readWaitingAgents()).toEqual([expect.objectContaining({ agentName: 'alice', timeout: 5000 })]);

      await messageService.sendMessage({ agentName: 'bob', roomName: 'test-room', message: 'For the newer call' });
      const result = await second;
      expect(result.messages.map(m => m.message)).toEqual(['For the newer call']);
    });

    it('should not take over from a wait for another agent, or from a wait with a time limit', async () => {
      const aliceWithoutLimit = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 0 });
      const bobWithLimit = messageService.waitForMessages({ agentName: 'bob', roomName: 'test-room', timeout: 3000 });
      await new Promise(resolve => setTimeout(resolve, 200));
      // Two waits with a time limit for the same agent run side by side, as before (the first to see a message marks it read).
      const bobAgain = messageService.waitForMessages({ agentName: 'bob', roomName: 'test-room', timeout: 3000 });
      await new Promise(resolve => setTimeout(resolve, 200));

      await messageService.sendMessage({ agentName: 'charlie', roomName: 'test-room', message: 'For everyone' });
      const [alice, ...bob] = await Promise.all([aliceWithoutLimit, bobWithLimit, bobAgain]);
      expect(alice.messages.map(m => m.message)).toEqual(['For everyone']);
      expect(bob.flatMap(result => result.messages.map(m => m.message))).toContain('For everyone');
    });
  });

  describe('Waiting only for mentions (mentionsOnly)', () => {
    const roomDir = () => path.join(testDataDir, 'rooms', 'test-room');
    const readWaitingAgents = async () => JSON.parse(await fs.readFile(path.join(roomDir(), 'waiting_agents.json'), 'utf-8'));
    const lastReadMessageId = async (agentName: string): Promise<string | undefined> => {
      const readStatus = await fs.readFile(path.join(roomDir(), 'read_status.json'), 'utf-8').catch(() => '{}');
      return JSON.parse(readStatus)[agentName]?.lastReadMessageId;
    };
    const send = (agentName: string, message: string) => messageService.sendMessage({ agentName, roomName: 'test-room', message });
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    it('should wait through messages that do not mention the agent, marking them read, and return the one that does', async () => {
      let settled = false;
      const startTime = Date.now();
      const waitPromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 10000,
        mentionsOnly: true
      }).finally(() => { settled = true; });

      await sleep(100);
      await send('bob', 'A question for anyone');
      const forBob = await send('charlie', 'Over to you @bob');
      await send('alice', 'A note to myself @alice');
      await sleep(1500);
      // Passed over and marked read (the agent's own message is never returned), still waiting
      expect(settled).toBe(false);
      expect(await lastReadMessageId('alice')).toBe(forBob.messageId);
      expect(await readWaitingAgents()).toEqual([expect.objectContaining({ agentName: 'alice', timeout: 10000 })]);

      const mention = await send('bob', '@alice can you take a look?');
      const result = await waitPromise;
      expect(Date.now() - startTime).toBeGreaterThanOrEqual(1600);
      expect(result).toEqual({
        messages: [expect.objectContaining({ id: mention.messageId, agentName: 'bob', message: '@alice can you take a look?', mentions: ['alice'] })],
        hasNewMessages: true,
        timedOut: false,
        warning: undefined,
        waitingAgents: undefined
      });
      expect(await lastReadMessageId('alice')).toBe(mention.messageId);
      expect(await readWaitingAgents()).toEqual([]);

      // What it passed over is not returned again
      const next = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 1000 });
      expect(next).toMatchObject({ messages: [], hasNewMessages: false, timedOut: true });
    });

    it('should return at once only the mentions among the unread messages, and mark all of them read', async () => {
      await send('bob', 'Before: for anyone');
      const first = await send('charlie', '@alice first');
      const second = await send('bob', 'Also for @charlie and @alice');
      const last = await send('charlie', 'After: for anyone');

      const startTime = Date.now();
      const result = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 5000, mentionsOnly: true });
      expect(Date.now() - startTime).toBeLessThan(1000);
      expect(result.messages.map(m => m.id)).toEqual([first.messageId, second.messageId]);
      expect(result.timedOut).toBe(false);
      // Read up to the last unread message it looked at, the one after the mentions included
      expect(await lastReadMessageId('alice')).toBe(last.messageId);

      const next = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 1000 });
      expect(next.messages).toEqual([]);
    });

    it('should time out with only messages that do not mention the agent, returning none and leaving them read', async () => {
      const startTime = Date.now();
      const waitPromise = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 2000, mentionsOnly: true });
      await sleep(200);
      await send('bob', 'For anyone');
      const last = await send('charlie', 'For @bob');

      const result = await waitPromise;
      expect(Date.now() - startTime).toBeGreaterThanOrEqual(2000);
      expect(result).toEqual({ messages: [], hasNewMessages: false, timedOut: true, warning: undefined, waitingAgents: undefined });
      expect(await lastReadMessageId('alice')).toBe(last.messageId);
      expect(await readWaitingAgents()).toEqual([]);

      const next = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 1000 });
      expect(next).toMatchObject({ messages: [], hasNewMessages: false, timedOut: true });
    });

    it('should return every unread message when mentionsOnly is false or left out', async () => {
      await send('bob', 'For anyone');
      const explicit = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 1000, mentionsOnly: false });
      expect(explicit.messages.map(m => m.message)).toEqual(['For anyone']);

      await send('charlie', 'Also for anyone');
      const leftOut = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 1000 });
      expect(leftOut.messages.map(m => m.message)).toEqual(['Also for anyone']);
    });

    it('should keep waiting without a time limit (timeout 0) until a message mentions the agent', async () => {
      let settled = false;
      const waitPromise = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 0, mentionsOnly: true })
        .finally(() => { settled = true; });
      await sleep(200);
      const forAnyone = await send('bob', 'Not for alice');
      await sleep(2000);
      expect(settled).toBe(false);
      expect(await lastReadMessageId('alice')).toBe(forAnyone.messageId);
      expect(await readWaitingAgents()).toEqual([expect.objectContaining({ agentName: 'alice', timeout: 0 })]);

      const mention = await send('charlie', 'Finally, @alice');
      const result = await waitPromise;
      expect(result.messages.map(m => m.id)).toEqual([mention.messageId]);
    });

    it('should stay in the waiting list while it passes over messages, so that others get the deadlock warning', async () => {
      const alicePromise = messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 10000, mentionsOnly: true });
      await sleep(100);
      const forAnyone = await send('charlie', 'For anyone');
      for (let i = 0; i < 30 && (await lastReadMessageId('alice')) !== forAnyone.messageId; i++) await sleep(100);
      expect(await lastReadMessageId('alice')).toBe(forAnyone.messageId);

      const bobResult = await messageService.waitForMessages({ agentName: 'bob', roomName: 'test-room', timeout: 5000 });
      expect(bobResult.messages.map(m => m.message)).toEqual(['For anyone']);
      expect(bobResult.waitingAgents).toEqual(['alice']);
      expect(bobResult.warning).toBe('Potential deadlock detected: 1 other agent(s) are also waiting for messages');

      await send('bob', 'Done, @alice');
      const aliceResult = await alicePromise;
      expect(aliceResult.messages.map(m => m.message)).toEqual(['Done, @alice']);
      expect(aliceResult.warning).toBeUndefined();
    });

    it('should leave read what it passed over when the signal aborts, and the next mention for the next call', async () => {
      const controller = new AbortController();
      const waitPromise = messageService.waitForMessages(
        { agentName: 'alice', roomName: 'test-room', timeout: 0, mentionsOnly: true },
        controller.signal
      );
      await sleep(100);
      const forAnyone = await send('bob', 'Not for alice');
      for (let i = 0; i < 30 && (await lastReadMessageId('alice')) !== forAnyone.messageId; i++) await sleep(100);
      expect(await lastReadMessageId('alice')).toBe(forAnyone.messageId);

      controller.abort();
      await expect(waitPromise).rejects.toThrow(WaitCancelledError);
      expect(await readWaitingAgents()).toEqual([]);

      const mention = await send('charlie', '@alice after the cancel');
      const next = await messageService.waitForMessages({ agentName: 'alice', roomName: 'test-room', timeout: 1000 });
      expect(next.messages.map(m => m.id)).toEqual([mention.messageId]);
    });
  });

  describe('Error cases', () => {
    it('should throw RoomNotFoundError for non-existent room', async () => {
      await expect(messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'non-existent-room'
      })).rejects.toThrow(RoomNotFoundError);
    });

    it.skip('should throw AgentNotInRoomError if agent is not in room', async () => {
      // Note: AgentNotInRoomError should be thrown by the adapter layer, not MessageService
      // MessageService doesn't have access to room membership data
      // This validation is done in MessagingAdapter before calling MessageService
      await expect(messageService.waitForMessages({
        agentName: 'dave',
        roomName: 'test-room'
      })).rejects.toThrow(AgentNotInRoomError);
    });

    it('should throw ValidationError for empty agent name', async () => {
      await expect(messageService.waitForMessages({
        agentName: '',
        roomName: 'test-room'
      })).rejects.toThrow(ValidationError);
    });

    it('should throw ValidationError for empty room name', async () => {
      await expect(messageService.waitForMessages({
        agentName: 'alice',
        roomName: ''
      })).rejects.toThrow(ValidationError);
    });

    it('should throw ValidationError for invalid agent name format', async () => {
      await expect(messageService.waitForMessages({
        agentName: 'invalid@agent',
        roomName: 'test-room'
      })).rejects.toThrow(ValidationError);
    });

    it('should throw ValidationError for invalid room name format', async () => {
      await expect(messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'invalid room!'
      })).rejects.toThrow(ValidationError);
    });
  });

  describe('Concurrent access', () => {
    it('should handle multiple agents waiting concurrently', async () => {
      // Multiple agents start waiting
      const waitPromises = [
        messageService.waitForMessages({
          agentName: 'alice',
          roomName: 'test-room',
          timeout: 5000
        }),
        messageService.waitForMessages({
          agentName: 'bob',
          roomName: 'test-room',
          timeout: 5000
        })
      ];

      // Send a message after a delay
      setTimeout(async () => {
        await messageService.sendMessage({
          agentName: 'charlie',
          roomName: 'test-room',
          message: 'Message for all'
        });
      }, 100);

      const results = await Promise.all(waitPromises);

      // Both should receive the message
      results.forEach(result => {
        expect(result.hasNewMessages).toBe(true);
        expect(result.messages).toHaveLength(1);
        expect(result.messages[0].message).toBe('Message for all');
      });
    });

    it('should handle rapid message sending while agents are waiting', async () => {
      // Send messages sequentially to ensure order
      for (let i = 0; i < 5; i++) {
        await messageService.sendMessage({
          agentName: 'bob',
          roomName: 'test-room',
          message: `Rapid message ${i + 1}`
        });
      }

      // Now wait for messages - should get all 5 immediately
      const result = await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      });

      // Should receive all messages
      expect(result.hasNewMessages).toBe(true);
      expect(result.messages).toHaveLength(5);
      
      // Check messages are from bob and contain expected content
      const messageTexts = result.messages.map(m => m.message);
      expect(messageTexts).toContain('Rapid message 1');
      expect(messageTexts).toContain('Rapid message 2');
      expect(messageTexts).toContain('Rapid message 3');
      expect(messageTexts).toContain('Rapid message 4');
      expect(messageTexts).toContain('Rapid message 5');
    });

    it('should handle file locking correctly during concurrent operations', async () => {
      const operations = [];

      // Mix of waiting and sending operations
      for (let i = 0; i < 3; i++) {
        operations.push(
          messageService.waitForMessages({
            agentName: i % 2 === 0 ? 'alice' : 'bob',
            roomName: 'test-room',
            timeout: 2000
          })
        );

        operations.push(
          messageService.sendMessage({
            agentName: 'charlie',
            roomName: 'test-room',
            message: `Concurrent message ${i + 1}`
          })
        );
      }

      // All operations should complete without errors
      await expect(Promise.all(operations)).resolves.toBeDefined();
    });
  });

  describe('Cleanup functionality', () => {
    it('should clean up waiting agents on timeout', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 1000
      };

      await messageService.waitForMessages(params);

      // Check that agent is removed from waiting list
      const waitingAgentsPath = path.join(testDataDir, 'rooms', 'test-room', 'waiting_agents.json');
      const waitingAgentsContent = await fs.readFile(waitingAgentsPath, 'utf-8');
      const waitingAgents = JSON.parse(waitingAgentsContent);

      expect(waitingAgents).toHaveLength(0);
    });

    it('should clean up waiting agents when receiving messages', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      };

      const waitPromise = messageService.waitForMessages(params);

      // Send message to wake up
      setTimeout(async () => {
        await messageService.sendMessage({
          agentName: 'bob',
          roomName: 'test-room',
          message: 'Wake up message'
        });
      }, 100);

      await waitPromise;

      // Check that agent is removed from waiting list
      const waitingAgentsPath = path.join(testDataDir, 'rooms', 'test-room', 'waiting_agents.json');
      const waitingAgentsContent = await fs.readFile(waitingAgentsPath, 'utf-8');
      const waitingAgents = JSON.parse(waitingAgentsContent);

      expect(waitingAgents).toHaveLength(0);
    });

    it('should handle cleanup errors gracefully', async () => {
      const params = {
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 1000
      };

      // Mock file system error during cleanup
      const originalReadFile = fs.readFile;
      let shouldFail = false;
      
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath, ...args) => {
        if (shouldFail && filePath.toString().includes('waiting_agents.json')) {
          throw new Error('Mock file system error');
        }
        return originalReadFile.call(fs, filePath, ...args);
      });

      const waitPromise = messageService.waitForMessages(params);
      
      // Trigger error during cleanup
      shouldFail = true;
      
      // Should complete despite cleanup error
      await expect(waitPromise).resolves.toBeDefined();
      
      vi.restoreAllMocks();
    });
  });

  describe('Edge cases', () => {
    it('should handle messages sent by the waiting agent itself', async () => {
      // Alice sends a message
      await messageService.sendMessage({
        agentName: 'alice',
        roomName: 'test-room',
        message: 'My own message'
      });

      // Alice waits for messages - should not receive her own message
      const result = await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 1000
      });

      expect(result.hasNewMessages).toBe(false);
      expect(result.messages).toHaveLength(0);
      expect(result.timedOut).toBe(true);
    });

    it.skip('should handle agent leaving room while waiting', async () => {
      // Note: MessageService doesn't check agent membership during polling
      // This check would need to be implemented in the adapter layer
      // For now, we skip this test as it requires adapter-level validation
      const waitPromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      });

      // Alice leaves the room while waiting
      setTimeout(async () => {
        await roomService.leaveRoom({
          agentName: 'alice',
          roomName: 'test-room'
        });
      }, 100);

      // Should handle gracefully (might throw or return with error)
      await expect(waitPromise).rejects.toThrow();
    });

    it('should handle room deletion while agents are waiting', async () => {
      const waitPromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      });

      // Delete the room directory while waiting
      setTimeout(async () => {
        const roomPath = path.join(testDataDir, 'rooms', 'test-room');
        await fs.rm(roomPath, { recursive: true, force: true });
      }, 100);

      // Should handle gracefully
      await expect(waitPromise).rejects.toThrow();
    });

    it('should handle corrupted read_status.json file', async () => {
      // Create corrupted read_status.json
      const readStatusPath = path.join(testDataDir, 'rooms', 'test-room', 'read_status.json');
      await fs.mkdir(path.dirname(readStatusPath), { recursive: true });
      await fs.writeFile(readStatusPath, 'invalid json content');

      // Should handle gracefully and treat as no read status
      const result = await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 1000
      });

      expect(result.timedOut).toBe(true);
    });

    it('should handle very long message content', async () => {
      // Message validator has a 10000 character limit
      const longMessage = 'x'.repeat(10000);
      
      await messageService.sendMessage({
        agentName: 'bob',
        roomName: 'test-room',
        message: longMessage
      });

      const result = await messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room'
      });

      expect(result.hasNewMessages).toBe(true);
      expect(result.messages[0].message).toBe(longMessage);
    });
  });

  describe('Integration with message sending', () => {
    it('should wake up waiting agents when new message arrives', async () => {
      let aliceReceived = false;
      let bobReceived = false;

      // Both agents start waiting
      const alicePromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'test-room',
        timeout: 5000
      }).then(result => {
        aliceReceived = result.hasNewMessages;
        return result;
      });

      const bobPromise = messageService.waitForMessages({
        agentName: 'bob',
        roomName: 'test-room',
        timeout: 5000
      }).then(result => {
        bobReceived = result.hasNewMessages;
        return result;
      });

      // Wait a bit to ensure both are waiting
      await new Promise(resolve => setTimeout(resolve, 100));

      // Charlie sends a message
      await messageService.sendMessage({
        agentName: 'charlie',
        roomName: 'test-room',
        message: 'Wake up everyone!'
      });

      // Both should receive the message
      await Promise.all([alicePromise, bobPromise]);

      expect(aliceReceived).toBe(true);
      expect(bobReceived).toBe(true);
    });

    it('should only wake up agents in the specific room', async () => {
      // Create another room
      await roomService.createRoom({ roomName: 'other-room', description: 'Other room' });
      await roomService.enterRoom({ agentName: 'alice', roomName: 'other-room' });

      // Alice waits in other-room
      const otherRoomPromise = messageService.waitForMessages({
        agentName: 'alice',
        roomName: 'other-room',
        timeout: 2000
      });

      // Bob waits in test-room
      const testRoomPromise = messageService.waitForMessages({
        agentName: 'bob',
        roomName: 'test-room',
        timeout: 2000
      });

      // Send message to test-room only
      await messageService.sendMessage({
        agentName: 'charlie',
        roomName: 'test-room',
        message: 'Message for test-room'
      });

      const [otherResult, testResult] = await Promise.all([otherRoomPromise, testRoomPromise]);

      // Alice in other-room should timeout
      expect(otherResult.hasNewMessages).toBe(false);
      expect(otherResult.timedOut).toBe(true);

      // Bob in test-room should receive the message
      expect(testResult.hasNewMessages).toBe(true);
      expect(testResult.messages).toHaveLength(1);
    });
  });
});