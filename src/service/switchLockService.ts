import type { device } from '../interfaces';
import type { TriggerService } from './triggerService';
import { getLogger } from './loggingService';

export const SWITCH_LOCK_PERIODS = {
  '1m': { durationMs: 60_000, intervalMs: 5_000 },
  '5m': { durationMs: 5 * 60_000, intervalMs: 15_000 },
  '30m': { durationMs: 30 * 60_000, intervalMs: 30_000 },
  '1h': { durationMs: 60 * 60_000, intervalMs: 60_000 },
  '1d': { durationMs: 24 * 60 * 60_000, intervalMs: 2 * 60_000 },
  '1w': { durationMs: 7 * 24 * 60 * 60_000, intervalMs: 5 * 60_000 },
  permanent: { durationMs: null, intervalMs: 5 * 60_000 },
} as const;

export type SwitchLockPeriod = keyof typeof SWITCH_LOCK_PERIODS;
export type SwitchState = 'on' | 'off';

export interface SwitchLock {
  deviceId: string;
  state: SwitchState;
  period: SwitchLockPeriod;
  createdAt: number;
  expiresAt: number | null;
}

export class SwitchLockService {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly logger = getLogger('Switch Lock');

  constructor(private readonly triggers: TriggerService) {
    void this.restore();
  }

  supports(device: device) {
    return this.triggers.supportsSwitchLock(device);
  }

  async list() {
    const locks = await this.triggers.deviceCache.listSwitchLocks<SwitchLock>();
    return locks.filter(
      (lock) =>
        this.timers.has(lock.deviceId) ||
        lock.expiresAt === null ||
        lock.expiresAt > Date.now(),
    );
  }

  async create(deviceId: string, state: SwitchState, period: SwitchLockPeriod) {
    const target = await this.triggers.deviceCache.getDeviceById(deviceId);
    if (!this.supports(target))
      throw Error('Device does not support switch locks');
    const timing = SWITCH_LOCK_PERIODS[period];
    if (!timing) throw Error('Invalid lock period');

    const lock: SwitchLock = {
      deviceId,
      state,
      period,
      createdAt: Date.now(),
      expiresAt:
        timing.durationMs === null ? null : Date.now() + timing.durationMs,
    };
    await this.triggers.deviceCache.setSwitchLock(deviceId, lock);
    this.schedule(lock);
    let pending = false;
    try {
      const actual = await this.triggers.getDeviceSwitchState(deviceId);
      if (actual !== state) await this.triggers.setDeviceState(deviceId, state);
    } catch (error) {
      pending = true;
      this.logger.warn(
        'Lock saved for device %s; initial enforcement will retry: %s',
        deviceId,
        error instanceof Error ? error.message : 'unknown error',
      );
    }
    return { ...lock, pending };
  }

  async release(deviceId: string) {
    this.clearTimer(deviceId);
    await this.triggers.deviceCache.deleteSwitchLock(deviceId);
  }

  private async restore() {
    const locks = await this.triggers.deviceCache.listSwitchLocks<SwitchLock>();
    for (const lock of locks) {
      if (lock.expiresAt !== null && lock.expiresAt <= Date.now()) {
        await this.triggers.deviceCache.deleteSwitchLock(lock.deviceId);
        continue;
      }
      this.schedule(lock);
    }
  }

  private schedule(lock: SwitchLock) {
    this.clearTimer(lock.deviceId);
    const delay =
      lock.expiresAt === null
        ? SWITCH_LOCK_PERIODS[lock.period].intervalMs
        : Math.min(
            SWITCH_LOCK_PERIODS[lock.period].intervalMs,
            Math.max(0, lock.expiresAt - Date.now()),
          );
    const timer = setTimeout(() => void this.enforce(lock), delay);
    timer.unref();
    this.timers.set(lock.deviceId, timer);
  }

  private clearTimer(deviceId: string) {
    const timer = this.timers.get(deviceId);
    if (timer) clearTimeout(timer);
    this.timers.delete(deviceId);
  }

  private async enforce(lock: SwitchLock) {
    this.timers.delete(lock.deviceId);
    try {
      if (lock.expiresAt !== null && lock.expiresAt <= Date.now()) {
        await this.triggers.deviceCache.deleteSwitchLock(lock.deviceId);
        this.logger.info('Lock expired for device %s', lock.deviceId);
        return;
      }
      const actual = await this.triggers.getDeviceSwitchState(lock.deviceId);
      if (actual !== lock.state) {
        await this.triggers.setDeviceState(lock.deviceId, lock.state);
        this.logger.info(
          'Restored locked %s state for device %s',
          lock.state,
          lock.deviceId,
        );
      }
    } catch (error) {
      this.logger.warn(
        'Could not enforce switch lock for device %s: %s',
        lock.deviceId,
        error instanceof Error ? error.message : 'unknown error',
      );
    }
    this.schedule(lock);
  }
}
