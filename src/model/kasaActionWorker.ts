import { Bulb, Client, Plug } from 'tplink-smarthome-api';
import { isBulbSysinfo, isPlugSysinfo } from 'tplink-smarthome-api/lib/device';

async function main() {
  const [host, id, action, portValue] = process.argv.slice(2);
  if (!host || !id || !['turnOn', 'turnOff'].includes(action || ''))
    throw Error('Expected host, device ID, and turnOn or turnOff');
  const port = Number(portValue) || 9999;
  const client = new Client();
  const sysInfo = await client.getSysInfo(host, port);
  if (!isPlugSysinfo(sysInfo) && !isBulbSysinfo(sysInfo))
    throw Error('Unsupported Kasa device type');
  const options = { host, port, sysInfo };
  const unit = await client.getDevice(options);
  let target: Plug | Bulb = unit;
  if (unit.id !== id) {
    if (!(unit instanceof Plug) || !isPlugSysinfo(sysInfo))
      throw Error('Kasa endpoint not found on the device');
    const child = sysInfo.children?.find(
      ({ id: childId }) =>
        (childId.length === 2 ? sysInfo.deviceId + childId : childId) === id,
    );
    if (!child) throw Error('Kasa outlet not found on the device');
    target = client.getPlug({ ...options, childId: id });
  }
  const desired = action === 'turnOn';
  const noOp = (await target.getPowerState()) === desired;
  if (!noOp) await target.setPowerState(desired);
  process.stdout.write(
    JSON.stringify({ resultText: target.alias + ' ' + action, noOp }),
  );
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
