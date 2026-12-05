import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readSetting } from '../config/secrets';
import { networkInterfaces } from 'node:os';
import { Bulb, Client, Device, Plug } from 'tplink-smarthome-api';
import { isPlugSysinfo, isBulbSysinfo } from 'tplink-smarthome-api/lib/device';
import type { device, KasaDiagnosticMethod } from '../interfaces';
import { DeviceCacheService } from '../service/deviceCacheService';

function broadcastTargets() {
  const hosts = new Set<string>();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const nic of addresses ?? []) {
      if (nic.internal || nic.family !== 'IPv4' || !nic.cidr) continue;
      if (Number(nic.cidr.split('/')[1]) >= 31) continue;
      const mask = nic.netmask.split('.').map(Number);
      hosts.add(
        nic.address
          .split('.')
          .map((octet, i) => Number(octet) | (255 ^ mask[i]))
          .join('.'),
      );
    }
  }
  return Array.from(hosts, (host) => ({ host }));
}

export class KasaWrapper {
  readonly vendor = 'kasa';
  private readonly api = new Client();
  private readonly destinations = broadcastTargets();
  private python =
    process.env.TRYGR_KASA_PYTHON ||
    join(homedir(), '.local/share/trygr/kasa-env/bin/python');
  private async modern(args: string[]) {
    const { stdout } = await promisify(execFile)(
      this.python,
      [join(__dirname, '../../scripts/kasa_modern.py'), ...args],
      {
        env: {
          ...process.env,
          KASA_USERNAME: readSetting('KASA_USERNAME'),
          KASA_PASSWORD: readSetting('KASA_PASSWORD'),
        },
        timeout: 90000,
      },
    );
    return JSON.parse(stdout);
  }
  private async scanModern() {
    const result = await this.modern([
      'scan',
      ...broadcastTargets().map((x) => x.host),
    ]);
    for (const row of result.records)
      await this.cache.updateDevice({
        ...row,
        vendor: this.vendor,
        protocol: 'smart',
        lastUpdated: Date.now(),
        hasBrightness: false,
        hasVolume: false,
        onACPower: true,
        onTime: 0,
      });
    if (result.failed_networks)
      console.warn(
        'Kasa discovery networks unavailable:',
        result.failed_networks,
      );
    if (result.locked)
      console.warn(
        'Kasa devices requiring account credentials:',
        result.locked,
      );
    return result.failed_networks || result.locked
      ? 'Some networks or devices were unavailable'
      : 'Discovery complete';
  }
  private scan?: Promise<string>;
  private refreshModern() {
    return (this.scan ??= this.scanModern().finally(() => {
      this.scan = undefined;
    }));
  }
  async refresh() {
    if (existsSync(this.python)) return this.refreshModern();
    const results = await Promise.allSettled(
      [...this.api.devices.values()].map(async (unit) => {
        const on = await unit.getPowerState();
        await this.cache.updateDevice({
          ...this.describe(unit),
          status: on ? 'on' : 'off',
        });
      }),
    );
    return results.some((r) => r.status === 'rejected')
      ? 'Some devices were unavailable'
      : 'Known legacy devices polled';
  }
  private async getDirectUnit(
    target: device,
    client: Client = this.api,
  ): Promise<Plug | Bulb> {
    if (!target.ip) throw Error('Kasa device has no local IP address');
    const sysInfo = await client.getSysInfo(target.ip, target.port);
    if (!isPlugSysinfo(sysInfo) && !isBulbSysinfo(sysInfo))
      throw Error('Unsupported Kasa device type');
    const options = { host: target.ip, port: target.port, sysInfo };
    const unit = await client.getDevice(options);
    if (unit.id === target.id) return unit;
    if (unit instanceof Plug && isPlugSysinfo(sysInfo)) {
      const child = sysInfo.children?.find(
        ({ id }) =>
          (id.length === 2 ? sysInfo.deviceId + id : id) === target.id,
      );
      if (child) return client.getPlug({ ...options, childId: target.id });
    }
    throw Error('Kasa endpoint not found on the device');
  }
  async readDeviceStatus(target: device): Promise<'on' | 'off'> {
    const unit = await this.getDirectUnit(target);
    const status = (await unit.getPowerState()) ? 'on' : 'off';
    await this.cache.updateDevice({ ...this.describe(unit), status });
    return status;
  }
  private async executeDirectAction(
    target: device,
    action: string,
    client: Client,
  ) {
    const unit = await this.getDirectUnit(target, client);
    const desired = action === 'turnOn';
    const noOp = (await unit.getPowerState()) === desired;
    if (!noOp) await unit.setPowerState(desired);
    await this.cache.updateDevice({
      ...this.describe(unit),
      status: desired ? 'on' : 'off',
    });
    return { resultText: unit.alias + ' ' + action, noOp };
  }
  async performDiagnosticAction(
    target: device,
    method: KasaDiagnosticMethod,
    action: 'turnOn' | 'turnOff',
  ) {
    if (!target.ip) throw Error('Kasa device has no local IP address');
    if (method === 'shared-client')
      return this.executeDirectAction(target, action, this.api);
    if (method === 'fresh-client')
      return this.executeDirectAction(target, action, new Client());
    if (method === 'isolated-node') {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          join(__dirname, 'kasaActionWorker.js'),
          target.ip,
          target.id,
          action,
          String(target.port || 9999),
        ],
        { timeout: 15000 },
      );
      const result = JSON.parse(stdout) as {
        noOp: boolean;
        resultText: string;
      };
      await this.cache.updateDevice({
        ...target,
        status: action === 'turnOn' ? 'on' : 'off',
        lastUpdated: Date.now(),
      });
      return result;
    }
    if (method === 'discovered-device') {
      const unit = this.api.devices.get(target.id);
      if (!(unit instanceof Bulb || unit instanceof Plug))
        throw Error('Device is not present in the Node discovery cache');
      const desired = action === 'turnOn';
      const noOp = (await unit.getPowerState()) === desired;
      if (!noOp) await unit.setPowerState(desired);
      await this.cache.updateDevice({
        ...this.describe(unit),
        status: desired ? 'on' : 'off',
      });
      return { resultText: unit.alias + ' ' + action, noOp };
    }
    const result = await this.modern(['action', target.ip, target.id, action]);
    await this.cache.updateDevice({
      ...target,
      status: action === 'turnOn' ? 'on' : 'off',
      lastUpdated: Date.now(),
    });
    return {
      resultText: target.name + ' ' + action + ' via python-kasa',
      noOp: Boolean(result.noOp),
    };
  }
  constructor(private readonly cache: DeviceCacheService) {
    if (existsSync(this.python)) {
      const poll = async () => {
        try {
          await this.refreshModern();
        } catch {
          console.error('Modern Kasa discovery failed');
        } finally {
          setTimeout(poll, 60000);
        }
      };
      void poll();
    }
    const record = (unit: Device) => {
      if (unit instanceof Plug || unit instanceof Bulb) {
        void cache
          .updateDevice(this.describe(unit))
          .catch(() => console.error('Kasa cache update failed'));
      }
    };
    this.api.on('device-new', record).on('device-online', record);
    this.api.startDiscovery({
      devices: this.destinations,
      filterCallback: (s) => isPlugSysinfo(s) || isBulbSysinfo(s),
      breakoutChildren: true,
    });
    // The SDK reads this same list for each UDP discovery round.
    setInterval(() => {
      this.destinations.splice(
        0,
        this.destinations.length,
        ...broadcastTargets(),
      );
    }, 30000).unref();
  }
  private describe(unit: Plug | Bulb): device {
    const bulb = unit instanceof Bulb;
    const powered = bulb
      ? unit.sysInfo.light_state.on_off === 1
      : unit.relayState;
    const brightness = bulb
      ? unit.sysInfo.light_state.brightness
      : unit.sysInfo.brightness;
    return {
      id: unit.id,
      room:
        'roomName' in unit.sysInfo && typeof unit.sysInfo.roomName === 'string'
          ? unit.sysInfo.roomName
          : undefined,
      name: unit.alias,
      ip: unit.host,
      port: unit.port,
      vendor: this.vendor,
      type: unit.model,
      status: powered ? 'on' : 'off',
      hasBrightness: typeof brightness === 'number',
      brightness,
      hasVolume: false,
      onACPower: true,
      onTime: 0,
      lastUpdated: Date.now(),
    };
  }
  async performDeviceAction(target: device, action: string) {
    if (action !== 'turnOn' && action !== 'turnOff')
      throw new Error('Unsupported Kasa action');
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await this.executeDirectAction(target, action, this.api);
      } catch (error) {
        if (attempt === 3) throw error;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(
          'Kasa action %s for %s failed on attempt %d/3; retrying: %s',
          action,
          target.name,
          attempt,
          message,
        );
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    }
    throw new Error('Kasa action retries exhausted');
  }
}
