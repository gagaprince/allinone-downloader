import type { LiveSession, LiveSubscription } from '@downloader/shared';
import { readJsonFile, writeJsonFileAtomic } from '../storage';

export class LiveStore {
  constructor(
    private readonly subscriptionsPath: string,
    private readonly sessionsPath: string,
  ) {}

  async loadSubscriptions(): Promise<LiveSubscription[]> {
    const value = await readJsonFile<LiveSubscription[]>(this.subscriptionsPath);
    if (!Array.isArray(value)) return [];
    return value.filter((item) => item && typeof item.id === 'string' && typeof item.inputUrl === 'string');
  }

  async loadSessions(): Promise<LiveSession[]> {
    const value = await readJsonFile<LiveSession[]>(this.sessionsPath);
    if (!Array.isArray(value)) return [];
    return value.filter((item) => item && typeof item.id === 'string' && typeof item.subscriptionId === 'string');
  }

  async saveSubscriptions(subscriptions: LiveSubscription[]): Promise<void> {
    await writeJsonFileAtomic(this.subscriptionsPath, subscriptions);
  }

  async saveSessions(sessions: LiveSession[]): Promise<void> {
    await writeJsonFileAtomic(this.sessionsPath, sessions.slice(0, 500));
  }
}
