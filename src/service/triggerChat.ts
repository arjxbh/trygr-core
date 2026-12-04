import joi from 'joi';
import {
  ruleRevision,
  type Trigger,
  type TriggerService,
} from './triggerService';
import { readSetting } from '../config/secrets';

export async function chatInventory(triggers: TriggerService) {
  const devices = await triggers.deviceCache.listDevices();
  const targets = devices
    .filter(
      (d) =>
        triggers.supportsSwitchLock(d) &&
        // The Node Kasa controller checks the native endpoint ID. MAC-only
        // records from Python discovery cannot pass that check.
        !(
          d.vendor === 'kasa' &&
          d.protocol === 'smart' &&
          /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(d.id)
        ),
    )
    .map(({ id, name }) => ({ id, name }));
  const events = devices
    .filter((d) => d.vendor === 'ring')
    .flatMap((d) => {
      if (d.type === 'sensor.contact')
        return [
          {
            id: 'ring-contact-open:' + d.id,
            name: d.name,
            when: d.name + ' opens',
          },
        ];
      if (d.type !== 'sensor.motion' && !d.id.startsWith('camera:')) return [];
      const prefix = d.id.startsWith('camera:')
        ? 'ring-motion:'
        : 'ring-motion-sensor:';
      return [
        { id: prefix + d.name, name: d.name, when: 'motion at ' + d.name },
      ];
    });
  return { targets, events };
}

type Inventory = Awaited<ReturnType<typeof chatInventory>>;

export function validateChatRule(input: unknown, inventory: Inventory) {
  const schema = joi
    .object<Trigger>({
      affectedDeviceId: joi.string().required(),
      action: joi.string().valid('turnOn', 'turnOff').required(),
      triggerType: joi
        .string()
        .valid('minTemp', 'maxTemp', 'device')
        .required(),
      triggerValue: joi.when('triggerType', {
        is: 'device',
        then: joi.string().required(),
        otherwise: joi.number().integer().required(),
      }),
      durationSeconds: joi.when('triggerType', {
        is: 'device',
        then: joi.number().integer().min(1).max(86400).required(),
        otherwise: joi.forbidden(),
      }),
      nightOnly: joi.when('triggerType', {
        is: 'device',
        then: joi.boolean(),
        otherwise: joi.forbidden(),
      }),
    })
    .required();
  const { value, error } = schema.validate(input, { convert: false });
  const target = inventory.targets.find(
    (d) => d.id === value?.affectedDeviceId,
  );
  const event = inventory.events.find((e) => e.id === value?.triggerValue);
  if (
    error ||
    !target ||
    (value.triggerType === 'device' && (value.action !== 'turnOn' || !event))
  )
    throw Error('This rule needs a supported condition, device and action.');
  const condition =
    value.triggerType === 'device'
      ? event?.when + (value.nightOnly ? ' at night' : '')
      : 'outdoor temperature is ' +
        value.triggerValue +
        '°F or ' +
        (value.triggerType === 'maxTemp' ? 'higher' : 'lower');
  const message =
    'When ' +
    condition +
    ', turn ' +
    (value.action === 'turnOn' ? 'on ' : 'off ') +
    target.name +
    ' (' +
    target.id +
    ')' +
    (value.durationSeconds
      ? ' for ' + value.durationSeconds + ' seconds'
      : '') +
    '.';
  return { rule: value, message };
}

const historySchema = joi
  .array()
  .items(
    joi.object({
      role: joi.string().valid('user', 'assistant').required(),
      content: joi.string().trim().min(1).max(1600).required(),
    }),
  )
  .min(1)
  .max(20)
  .required();

export function validHistory(input: unknown) {
  const { value, error } = historySchema.validate(input);
  return !error &&
    value.every(
      (m: { role: string }, i: number) =>
        m.role === (i % 2 ? 'assistant' : 'user'),
    ) &&
    value.length % 2
    ? value
    : undefined;
}

export function planDeletion(
  message: string,
  saved: ReturnType<TriggerService['listTriggers']>,
) {
  const command = /^(?:please\s+)?(?:delete|remove)\b\s*(.*)$/is.exec(
    message.trim(),
  );
  if (!command) return;
  const args = command[1]
    .replace(/^(?:the\s+)?(?:trygrs?|triggers?|rules?)\b\s*/i, '')
    .replace(/[.!?]$/, '')
    .trim();
  const ids = [...new Set(args.split(/(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s+)/i))];
  if (!ids.every((id) => /^[a-z]+:\d+$/i.test(id)))
    return {
      message:
        'Which saved Trygr IDs should I delete? Use the IDs shown on the rule cards.',
    };
  const selection = [];
  for (const id of ids) {
    const entry = saved.find(
      (row) => row.ID.toLowerCase() === id.toLowerCase(),
    );
    if (!entry)
      return {
        message:
          'No saved Trygr has ID ' +
          id +
          '. Check the rule cards and send the IDs again.',
      };
    selection.push({ id: entry.ID, revision: ruleRevision(entry.data) });
  }
  return {
    selection,
    message: 'Delete ' + selection.map((r) => r.id).join(', ') + '?',
  };
}

export async function planChat(
  messages: { role: string; content: string }[],
  inventory: Inventory,
) {
  const prompt =
    `Help create one home automation using the inventory below. Return JSON only.
For ambiguous devices, missing details, unsupported requests or questions, return {"message":"brief question or explanation"}. Never invent IDs, silently drop conditions or claim a rule has been saved.
For a complete supported request return {"rule":{"triggerType":"maxTemp","triggerValue":80,"action":"turnOn","affectedDeviceId":"exact target id"}}.
The bridge supplies outdoor temperature from its built-in weather service. An outdoor sensor is never needed. If the user says "hot" or "cold" without a threshold, ask what temperature in °F. Inventory targets are output switches, and events are Ring sources. Match a door opening to its contact-open event by name. Match motion only to motion events. Use the event id yourself. Never ask the user for an internal event string. If a source is missing, suggest Refresh cache.
minTemp means at or below, maxTemp at or above (whole degrees Fahrenheit). Actions are turnOn or turnOff.
For timed Ring motion or contact openings use triggerType "device", exact inventory event id as triggerValue, action "turnOn", durationSeconds (1-86400), and optional nightOnly boolean. Ask for duration if missing. Time schedules are unavailable.
Inventory: ` + JSON.stringify(inventory);
  const response = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: readSetting('TRYGR_QWEN_MODEL') || 'qwen3.5:9b',
      stream: false,
      think: false,
      format: 'json',
      options: { temperature: 0, num_predict: 512 },
      messages: [{ role: 'system', content: prompt }, ...messages],
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!response.ok) throw Error('Model unavailable');
  const result = JSON.parse((await response.json()).message.content);
  if (result.rule) return validateChatRule(result.rule, inventory);
  if (
    typeof result.message !== 'string' ||
    !result.message.trim() ||
    result.message.length > 1600
  )
    throw Error('Invalid model reply');
  return { message: result.message as string };
}
