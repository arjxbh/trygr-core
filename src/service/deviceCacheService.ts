import Redis from 'ioredis';
import Logger from 'bunyan';
import { device } from '../interfaces';
import { getLogger } from './loggingService';

// TODO: should devices expire after an hour? 30 minutes? less?
export class DeviceCacheService {
  cache: Redis;
  logger: Logger;
  private readonly switchLockPrefix = 'trygr:switch-lock:';

  constructor() {
    this.logger = getLogger('Device Cache');
    this.cache = new Redis();
  }

  async updateDevice(device: device) {
    const payload = JSON.stringify(device);
    this.logger.info(`Updating device ${device.id} with ${payload}`);
    // TODO: do trigger here??
    return await this.cache.set(device.id, payload);
  }

  async addDevice(device: device) {
    return await this.updateDevice(device);
  }

  async getDeviceById(deviceId: device['id']) {
    this.logger.info(`getting device details for ${deviceId}`);
    const payload = await this.cache.get(deviceId);
    this.logger.debug(payload);
    return JSON.parse(payload || '');
  }

  async listDevices(): Promise<device[]> {
    let cursor = '0';
    const matches = new Map<string, device>();
    do {
      const [next, keys] = await this.cache.scan(cursor, 'COUNT', 100);
      cursor = next;
      if (!keys.length) continue;
      for (const payload of await this.cache.mget(keys)) {
        if (!payload) continue;
        let row;
        try {
          row = JSON.parse(payload);
        } catch {
          continue;
        }
        if (
          typeof row?.id === 'string' &&
          typeof row.name === 'string' &&
          typeof row.vendor === 'string'
        )
          matches.set(row.id, row);
      }
    } while (cursor !== '0');
    return [...matches.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  }

  async setSwitchLock(id: string, lock: unknown) {
    return this.cache.set(this.switchLockPrefix + id, JSON.stringify(lock));
  }

  async getSwitchLock<T>(id: string): Promise<T | undefined> {
    const payload = await this.cache.get(this.switchLockPrefix + id);
    return payload ? (JSON.parse(payload) as T) : undefined;
  }

  async deleteSwitchLock(id: string) {
    return this.cache.del(this.switchLockPrefix + id);
  }

  async listSwitchLocks<T>(): Promise<T[]> {
    let cursor = '0';
    const locks: T[] = [];
    do {
      const [next, keys] = await this.cache.scan(
        cursor,
        'MATCH',
        this.switchLockPrefix + '*',
        'COUNT',
        100,
      );
      cursor = next;
      if (keys.length)
        for (const payload of await this.cache.mget(keys)) {
          if (!payload) continue;
          try {
            locks.push(JSON.parse(payload) as T);
          } catch {
            // Ignore malformed persisted lock entries.
          }
        }
    } while (cursor !== '0');
    return locks;
  }

  async findKasaDevice(name: string): Promise<device | undefined> {
    const matches = (await this.listDevices()).filter(
      (row) =>
        row.vendor === 'kasa' &&
        row.name.trim().toLowerCase() === name.trim().toLowerCase() &&
        Date.now() - row.lastUpdated < 180000,
    );
    if (matches.length === 1) return matches[0];
  }

  async closeConnection() {
    this.cache.disconnect();
  }
}
