import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { performBrmeshAction } from '../model/brmeshWrapper';
import FSDB from 'file-system-db';
import type { device, KasaDiagnosticMethod } from '../interfaces';
import { DeviceCacheService } from '../service/deviceCacheService';
import { MailService } from './mailService';
import { getLogger } from '../service/loggingService';
import Logger from 'bunyan';
import { solarWindow } from '../model/solar';
import { readSetting } from '../config/secrets';
import type { EcoFlowWrapper } from '../model/ecoflowWrapper';

// TODO: move to interfaces file when ready

type DeviceTriggerType =
  | 'device'
  | 'absoluteTime'
  | 'relativeTime'
  | 'minTemp'
  | 'maxTemp';

export interface Trigger {
  affectedDeviceId: string; // device related to this trigger
  triggerType: DeviceTriggerType;
  triggerValue: string | number; // number or device id related to trigger type
  triggerOffset?: number; // used for relative time
  action: string; // action to be performed
  actionValue: string | number; // value associated with action
  durationSeconds?: number; // turn the target off this long after a device event
  nightOnly?: boolean; // require the local solar window to be nighttime
  chainDeviceId?: string; // next trigger to perform when this is complete
  notify: string[];
}

interface FSDbEntry {
  ID: string;
  data: Trigger;
}

export function ruleRevision(data: Trigger) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

interface ActionAdapter {
  vendor: string;
  performDeviceAction(
    device: device,
    action: string,
    value: string | number,
  ): Promise<{ resultText: string; noOp: boolean }>;
  readDeviceStatus?(device: device): Promise<'on' | 'off'>;
  performDiagnosticAction?(
    device: device,
    method: KasaDiagnosticMethod,
    action: 'turnOn' | 'turnOff',
  ): Promise<{ resultText: string; noOp: boolean }>;
}

const dbName = 'triggerDb';

/*
 * I originally wanted to use mongodb, a tried and true system for this
 * Unforunately, I plan to run this on a raspberry pi clone, and all older hardware of
 * this type runs on ARMv7l CPUs, which are 32 bit.  Mongo does NOT support this.
 * Because the expected size and complexity of this database is very minimal, using
 * a much simpler json based data store will have to be sufficient.
 *
 * This is certainly NOT scalable, but for a system where you would expect
 * maybe a max of 100 triggers, it's okay.
 */
export class TriggerService {
  db: FSDB<Trigger>;
  dayStart: number;
  dayEnd: number;
  deviceCache: DeviceCacheService;
  wrappers: ActionAdapter[];
  notification: MailService;
  private solarCoordinates?: [number, number];
  setSolarLocation(latitude: number, longitude: number) {
    if (solarWindow(latitude, longitude))
      this.solarCoordinates = [latitude, longitude];
  }
  getSolarWindow() {
    if (this.solarCoordinates) return solarWindow(...this.solarCoordinates);
  }
  motionTimers: Map<string, NodeJS.Timeout>;
  logger: Logger;

  // TODO: fix ts for wrappers.  Wrappers should extend a base class,
  // and TS should be an array of instances of the wrapper base class?
  constructor(
    deviceCache: DeviceCacheService,
    wrappers: ActionAdapter[],
    private matter?: {
      performDeviceAction(
        target: Pick<device, 'id'>,
        action: string,
      ): Promise<{ resultText: string; noOp: boolean }>;
      getDeviceStatus(id: string): Promise<'on' | 'off'>;
    },
    private ecoflow?: Pick<EcoFlowWrapper, 'performRiver2Action'>,
  ) {
    this.logger = getLogger('Trigger Service');
    this.dayStart = 0;
    this.dayEnd = 0;
    this.#setDayLimits();
    this.db = new FSDB(`./${dbName}.json`);
    this.deviceCache = deviceCache;
    this.wrappers = wrappers;
    this.notification = new MailService();
    const lat = readSetting('LATITUDE'),
      lon = readSetting('LONGITUDE');
    if (lat && lon) this.setSolarLocation(Number(lat), Number(lon));
    this.motionTimers = new Map();
  }

  listTriggers = () => {
    return this.db.all();
  };

  // note: setHours(...) uses the current timezone
  #setDayLimits = () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    this.dayStart = Math.floor(start.getTime() / 1000);

    const end = new Date();
    end.setHours(24, 0, 0, 0);
    this.dayEnd = Math.floor(end.getTime() / 1000);
  };

  // note: don't use . in naming, it breaks FSDB
  #createTriggerId = (triggerType: Trigger['triggerType']) => {
    const ids = new Set(this.db.all().map((entry) => entry.ID));
    let next = ids.size + 1;
    let id: string;
    do {
      id = `${triggerType}:${String(next++).padStart(4, '0')}`;
    } while (ids.has(id));
    return id;
  };

  createTrigger = (trigger: Trigger) => {
    // TODO: add some logic to prevent duplicate triggers
    const id = this.#createTriggerId(trigger.triggerType);
    this.db.set(id, trigger);
    return id;
  };

  updateTrigger = (triggerId: string, trigger: Trigger) => {
    if (!this.db.all().some((entry: FSDbEntry) => entry.ID === triggerId))
      return false;
    this.db.set(triggerId, trigger);
    return true;
  };

  deleteTrigger = (triggerId: string) => {
    this.db.delete(triggerId);
  };

  deleteReviewedRules(selection: { id: string; revision: string }[]) {
    const path = this.db.path;
    const saved: Record<string, Trigger> = JSON.parse(
      readFileSync(path, 'utf8'),
    );
    for (const { id, revision } of selection) {
      if (!Object.hasOwn(saved, id) || ruleRevision(saved[id]) !== revision)
        return false;
    }
    for (const { id } of selection) delete saved[id];
    // Commit the entire selection together, including when the disk is full.
    const temp = path + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(saved), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    return true;
  }

  getTriggersByTime() {}

  // This only applies to time related and any triggers that can ONLY trigger once a day
  // 🤔
  // #filterTriggered = (triggers: Trigger[]) => {
  //   this.#setDayLimits;
  //   return triggers.filter((t: Trigger) => {
  //     if (t.lastTriggered > this.dayStart) return false;
  //     return true;
  //   });
  // };

  #handleHitActions = async (hits: Trigger[]) => {
    for (const hit of hits) {
      try {
        const target = await this.resolveAction(hit.affectedDeviceId);
        if (!target) continue;
        const { resultText, noOp } = await target.perform(
          hit.action,
          hit.actionValue,
        );
        this.logger.info(resultText);
        if (!noOp && hit.notify && hit.notify?.length) {
          await this.notification.sendNotification(hit.notify, resultText);
        }
      } catch {
        this.logger.error(
          'Trigger action failed for device %s',
          hit.affectedDeviceId,
        );
      }
    }
  };

  // TODO: there is probably a better way to do this
  #handleStringOrNumber = (value: string | number): number => {
    if (typeof value === 'number') {
      return value;
    } else {
      return parseInt(value, 10);
    }
  };

  getTemperatureHits = async (temperature: number) => {
    const triggers = this.db.all();

    return triggers
      .filter((entry: FSDbEntry) => {
        const { triggerType, triggerValue } = entry.data;

        switch (triggerType) {
          case 'minTemp':
            return temperature <= this.#handleStringOrNumber(triggerValue);
          case 'maxTemp':
            return temperature >= this.#handleStringOrNumber(triggerValue);
          default:
            return false;
        }
      })
      .map((entry: FSDbEntry) => {
        return {
          ...entry.data,
        };
      });
  };

  triggerByTemperature = async (temperature: number) => {
    this.logger.debug('triggering by temperature, getting hits...');
    const hits = await this.getTemperatureHits(temperature);
    this.logger.debug(hits);
    await this.#handleHitActions(hits);
  };

  triggerFrontDoorMotion = async (cameraName: string) => {
    if (cameraName !== 'Front Door') return;
    if (!this.getSolarWindow()?.nighttime) return;
    const light = this.db
      .all()
      .find(
        (entry: FSDbEntry) =>
          entry.data.action === 'turnOn' &&
          entry.data.triggerValue === 'ring-motion:Front Door' &&
          !entry.data.durationSeconds,
      );
    if (!light) return;
    const target = await this.resolveAction(light.data.affectedDeviceId);
    if (target) await this.runMotionTimer(target.id, target.perform);
  };

  triggerRingCameraMotion = async (cameraName: string) => {
    this.logger.info('Ring motion event received from camera %s', cameraName);
    if (cameraName === 'Front Door')
      await this.triggerFrontDoorMotion(cameraName);
    await this.triggerTimedDeviceEvent(
      `ring-motion:${cameraName}`,
      `camera ${cameraName}`,
    );
  };

  triggerRingMotionSensor = async (sensorName: string) => {
    this.logger.info('Ring motion event received from sensor %s', sensorName);
    await this.triggerTimedDeviceEvent(
      `ring-motion-sensor:${sensorName}`,
      `sensor ${sensorName}`,
    );
  };

  async triggerRingContactOpen(id: string, name: string) {
    this.logger.info('Ring contact opened: %s', name);
    await this.triggerTimedDeviceEvent('ring-contact-open:' + id, name);
  }

  private async triggerTimedDeviceEvent(event: string, source: string) {
    const matches = this.db
      .all()
      .filter(
        (entry: FSDbEntry) =>
          entry.data.triggerType === 'device' &&
          entry.data.triggerValue === event &&
          entry.data.action === 'turnOn' &&
          Number.isFinite(entry.data.durationSeconds) &&
          (entry.data.durationSeconds ?? 0) > 0,
      );
    if (!matches.length) {
      this.logger.info('No timed device rule matches %s', source);
      return;
    }
    for (const entry of matches) {
      if (entry.data.nightOnly && !this.getSolarWindow()?.nighttime) {
        this.logger.info(
          'Timed device rule for %s skipped outside nighttime window',
          source,
        );
        continue;
      }
      const target = await this.resolveAction(entry.data.affectedDeviceId);
      if (target) {
        this.logger.info(
          'Activating timed device rule for target %s',
          target.id,
        );
        await this.runMotionTimer(
          target.id,
          target.perform,
          (entry.data.durationSeconds ?? 0) * 1000,
        );
      }
    }
  }

  bindWalkway(id: string) {
    const matches = this.db
      .all()
      .filter(
        (entry: FSDbEntry) =>
          entry.data.action === 'turnOn' &&
          entry.data.triggerValue === 'ring-motion:Front Door' &&
          !entry.data.durationSeconds,
      );
    if (matches.length !== 1) throw Error('Expected one Front Door rule');
    const [entry] = matches;
    this.db.set(entry.ID, { ...entry.data, affectedDeviceId: id });
  }

  private async resolveAction(id: string) {
    if (id === 'ecoflow:river2' && this.ecoflow)
      return {
        id,
        perform: (action: string) => this.ecoflow!.performRiver2Action(action),
      };
    if (id.startsWith('brmesh:'))
      return {
        id,
        perform: (action: string) => performBrmeshAction(id, action),
      };
    const matter = this.matter;
    if (id.startsWith('matter:')) {
      if (matter)
        return {
          id,
          perform: (action: string) =>
            matter.performDeviceAction({ id }, action),
        };
      return;
    }
    const device = id.startsWith('kasa-name:')
      ? await this.deviceCache.findKasaDevice(id.slice(10))
      : await this.deviceCache.getDeviceById(id);
    const adapter = this.wrappers.find((w) => w.vendor === device?.vendor);
    if (device && adapter)
      return {
        id: device.id,
        perform: (action: string, value: string | number) =>
          adapter.performDeviceAction(device, action, value),
      };
    this.logger.warn('Lighting target unavailable or ambiguous');
  }

  supportsSwitchControl(device: device) {
    return (
      this.supportsSwitchLock(device) &&
      !(
        device.vendor === 'kasa' &&
        device.protocol === 'smart' &&
        /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(device.id)
      )
    );
  }

  supportsSwitchLock(device: device) {
    if (device.id.startsWith('matter:')) return Boolean(this.matter);
    const adapter = this.wrappers.find(
      (wrapper) => wrapper.vendor === device.vendor,
    );
    return Boolean(adapter?.readDeviceStatus);
  }

  async getDeviceSwitchState(id: string): Promise<'on' | 'off'> {
    if (id.startsWith('matter:') && this.matter)
      return this.matter.getDeviceStatus(id);
    const target = await this.deviceCache.getDeviceById(id);
    const adapter = this.wrappers.find(
      (wrapper) => wrapper.vendor === target.vendor,
    );
    if (!adapter?.readDeviceStatus)
      throw Error('Live switch status is unavailable');
    return adapter.readDeviceStatus(target);
  }

  async setDeviceState(id: string, state: 'on' | 'off') {
    const target = await this.resolveAction(id);
    if (!target) throw Error('Switch device is unavailable');
    await target.perform(
      state === 'on' ? 'turnOn' : 'turnOff',
      state === 'on' ? 1 : 0,
    );
  }

  async testKasaAction(
    id: string,
    method: KasaDiagnosticMethod,
    action: 'turnOn' | 'turnOff',
  ) {
    const target = await this.deviceCache.getDeviceById(id);
    if (target.vendor !== 'kasa') throw Error('Selected device is not Kasa');
    const adapter = this.wrappers.find((wrapper) => wrapper.vendor === 'kasa');
    if (!adapter?.performDiagnosticAction)
      throw Error('Kasa diagnostic controls are unavailable');
    this.logger.info(
      'Kasa manual test started: method=%s device=%s id=%s ip=%s action=%s',
      method,
      target.name,
      target.id,
      target.ip || 'unknown',
      action,
    );
    try {
      const result = await adapter.performDiagnosticAction(
        target,
        method,
        action,
      );
      this.logger.info(
        'Kasa manual test succeeded: method=%s device=%s action=%s noOp=%s',
        method,
        target.name,
        action,
        result.noOp,
      );
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        'Kasa manual test failed: method=%s device=%s action=%s error=%s',
        method,
        target.name,
        action,
        message,
      );
      throw Error(message);
    }
  }

  private async runMotionTimer(
    id: string,
    perform: (action: string, value: number) => Promise<unknown>,
    durationMs = 15 * 60 * 1000,
  ) {
    const triggeredAt = Date.now();
    await perform('turnOn', 1);
    const priorTimer = this.motionTimers.get(id);
    if (priorTimer) clearTimeout(priorTimer);
    const timer = setTimeout(async () => {
      let turnedOff = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await perform('turnOff', 0);
          turnedOff = true;
          this.logger.info('Timed device rule turned off target %s', id);
          break;
        } catch (error) {
          const message =
            error instanceof Error ? error.message : 'unknown error';
          this.logger.warn(
            'Timed shutoff attempt %d/3 failed for %s: %s',
            attempt,
            id,
            message,
          );
          if (attempt < 3)
            await new Promise((resolve) => setTimeout(resolve, 5000));
        }
      }
      if (!turnedOff)
        this.logger.error('Timed device shutoff exhausted retries for %s', id);
      if (this.motionTimers.get(id) === timer) this.motionTimers.delete(id);
    }, Math.max(0, durationMs - (Date.now() - triggeredAt)));
    this.motionTimers.set(id, timer);
  }

  getTriggersBySourceDevice() {}
}
