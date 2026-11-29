import { createHmac, randomInt } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import axios from 'axios';
import { readSetting } from '../config/secrets';

interface Station {
  sn: string;
  deviceName?: string;
  productName?: string;
  online: number;
}

type Quotas = Record<string, unknown>;

export function batteryReadings(quotas: Quotas) {
  function first(...keys: string[]) {
    for (const key of keys) {
      const value = quotas[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return null;
  }
  return {
    batteryPercent: first('pd.soc', 'bmsMaster.soc', 'bmsBattSoc'),
    solarDcInputWatts: first('mppt.inWatts', 'powGetPv'),
    secondSolarDcInputWatts: first('mppt.pv2InWatts'),
    acOutputWatts: first('inv.outputWatts', 'pd.invOutWatts'),
  };
}

export function ecoflowHeaders(
  accessKey: string,
  secret: string,
  nonce: string,
  timestamp: string,
  sn?: string,
) {
  const payload =
    (sn ? `sn=${sn}&` : '') +
    `accessKey=${accessKey}&nonce=${nonce}&timestamp=${timestamp}`;
  const sign = createHmac('sha256', secret).update(payload).digest('hex');
  return { accessKey, nonce, timestamp, sign };
}

async function readStations(access: string, secret: string, host: string) {
  async function get<T>(path: string, sn?: string) {
    const headers = ecoflowHeaders(
      access,
      secret,
      String(randomInt(100000, 1000000)),
      String(Date.now()),
      sn,
    );
    const { data } = await axios.get<{ code: string | number; data: T }>(
      `https://${host}/iot-open/sign/device/${path}`,
      {
        headers,
        params: sn ? { sn } : undefined,
        timeout: 10000,
        maxRedirects: 0,
      },
    );
    if (String(data.code) !== '0') throw new Error('EcoFlow request rejected');
    return data.data;
  }
  const stations = await get<Station[]>('list');
  return Promise.all(
    stations.map(async (station) => {
      const identity = {
        name: station.deviceName || station.productName || 'EcoFlow',
        model: station.productName,
        online: Number(station.online) === 1,
      };
      if (!identity.online) return { ...identity, telemetry: 'offline' };
      try {
        const quotas = await get<Quotas>('quota/all', station.sn);
        const readings = batteryReadings(quotas);
        return {
          ...identity,
          telemetry: Object.values(readings).some((v) => v !== null)
            ? 'available'
            : 'unmapped',
          ...readings,
        };
      } catch {
        return { ...identity, telemetry: 'unavailable' };
      }
    }),
  );
}

// Share concurrent reads and short-lived results to limit cloud requests.
export class EcoFlowWrapper {
  private pending?: ReturnType<EcoFlowWrapper['refresh']>;
  private expires = 0;
  private async river2(action: 'status' | 'turnOn' | 'turnOff') {
    const accessKey = readSetting('ECOFLOW_ACCESS_KEY');
    const secretKey = readSetting('ECOFLOW_SECRET_KEY');
    const email = readSetting('ECOFLOW_EMAIL');
    const password = readSetting('ECOFLOW_PASSWORD');
    if (!accessKey || !secretKey || !email || !password)
      return { status: 'credentials_required' };
    const root = join(__dirname, '../..');
    const python =
      process.env.TRYGR_ECOFLOW_PYTHON || join(root, 'eufy-env/bin/python');
    const interpreter = existsSync(python)
      ? python
      : join(root, 'eufy-env/bin/python');
    try {
      const { stdout } = await new Promise<{ stdout: string }>(
        (resolve, reject) => {
          const child = execFile(
            interpreter,
            [join(root, 'scripts/ecoflow_river2.py')],
            { timeout: 90000, killSignal: 'SIGKILL' },
            (error, output) => {
              if (error)
                return reject(Error('EcoFlow account adapter unavailable'));
              resolve({ stdout: output });
            },
          );
          child.stdin?.on('error', () =>
            reject(Error('EcoFlow account adapter unavailable')),
          );
          child.stdin?.end(
            JSON.stringify({
              action,
              accessKey,
              secretKey,
              email,
              password,
              region: readSetting('ECOFLOW_REGION') || 'global',
              deviceName: readSetting('ECOFLOW_RIVER2_NAME') || 'RIVER 2-2806',
            }),
          );
        },
      );
      return JSON.parse(stdout) as {
        status: string;
        device?: string;
        acEnabled?: boolean;
      };
    } catch {
      return { status: 'adapter_unavailable' };
    }
  }

  async controlRiver2(action: 'status' | 'turnOn' | 'turnOff') {
    return this.river2(action);
  }

  async performRiver2Action(action: string) {
    if (action !== 'turnOn' && action !== 'turnOff')
      return { resultText: 'Unsupported RIVER 2 action', noOp: true };
    const result = await this.river2(action);
    if (result.status !== 'ready' || typeof result.acEnabled !== 'boolean')
      throw new Error(`EcoFlow action failed: ${result.status}`);
    return {
      resultText: `EcoFlow RIVER 2 AC output turned ${
        result.acEnabled ? 'on' : 'off'
      }`,
      noOp: result.acEnabled === (action === 'turnOn'),
    };
  }

  async snapshot() {
    if (!this.pending || Date.now() >= this.expires) {
      this.expires = Infinity;
      this.pending = this.refresh().finally(() => {
        this.expires = Date.now() + 30000;
      });
    }
    return this.pending;
  }
  private async refresh() {
    const access = readSetting('ECOFLOW_ACCESS_KEY');
    const secret = readSetting('ECOFLOW_SECRET_KEY');
    if (!access || !secret) return { status: 'credentials_required' };
    const region = readSetting('ECOFLOW_REGION') || 'global';
    if (!['global', 'eu'].includes(region)) return { status: 'invalid_region' };
    try {
      const devices = await readStations(
        access,
        secret,
        region === 'eu' ? 'api-e.ecoflow.com' : 'api.ecoflow.com',
      );
      return { status: 'ready', fetchedAt: new Date().toISOString(), devices };
    } catch {
      return { status: 'upstream_unavailable' };
    }
  }
}
