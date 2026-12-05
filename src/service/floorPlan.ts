import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import Joi from 'joi';
import type { device } from '../interfaces';

type Point = { x: number; y: number };
type Room = { id: string; name: string; points: Point[] };
export type Level = {
  id: string;
  name: string;
  rooms: Room[];
  pins: (Point & { deviceId: string; roomId?: string })[];
  links: (Point & { levelId: string })[];
  background?: Point & {
    key: string;
    width: number;
    height: number;
    rotation: number;
  };
};
export type Layout = { generated: boolean; levels: Level[] };
const coordinate = Joi.number().integer().min(0).max(100000).required();
const point = { x: coordinate, y: coordinate };
const id = Joi.string().max(256).required();
const title = Joi.string().trim().max(120).required();
const imageKey = /^[a-f0-9]{64}\.(png|jpg)$/;
const schema = Joi.object({
  generated: Joi.boolean().required(),
  levels: Joi.array()
    .min(1)
    .max(100)
    .unique('id')
    .items(
      Joi.object({
        id,
        name: title,
        rooms: Joi.array()
          .unique('id')
          .items(
            Joi.object({
              id,
              name: title,
              points: Joi.array()
                .min(3)
                .max(100)
                .items(Joi.object(point))
                .required(),
            }),
          )
          .required(),
        pins: Joi.array()
          .items(
            Joi.object({
              ...point,
              deviceId: id,
              roomId: Joi.string().max(256),
            }),
          )
          .required(),
        links: Joi.array()
          .items(Joi.object({ ...point, levelId: id }))
          .required(),
        background: Joi.object({
          ...point,
          key: Joi.string().pattern(imageKey).required(),
          width: coordinate.min(1),
          height: coordinate.min(1),
          rotation: Joi.number().min(-360).max(360).required(),
        }),
      }),
    )
    .required(),
}).required();

function shuffled<T>(items: T[]) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export function starter(devices: Pick<device, 'id' | 'room'>[]): Layout {
  const rooms = new Map<string, string[]>();
  const named = devices.some((d) => d.room?.trim());
  for (const d of devices) {
    const room = d.room?.trim() || (named ? 'Unassigned' : 'My space');
    const ids = rooms.get(room) ?? [];
    ids.push(d.id);
    rooms.set(room, ids);
  }
  const main: Level = {
    id: 'main',
    name: 'Main floor',
    rooms: [],
    pins: [],
    links: [],
  };
  let x = 20,
    y = 20,
    rowHeight = 0;
  for (const [name, ids] of shuffled([...rooms])) {
    const cols = Math.ceil(Math.sqrt(ids.length));
    const w = Math.max(250, cols * 156 + 20),
      h = 58 + Math.ceil(ids.length / cols) * 72;
    if (x > 20 && x + w > 1100) {
      x = 20;
      y += rowHeight + 20;
      rowHeight = 0;
    }
    const roomId = randomUUID();
    main.rooms.push({
      id: roomId,
      name,
      points: [
        { x, y },
        { x: x + w, y },
        { x: x + w, y: y + h },
        { x, y: y + h },
      ],
    });
    shuffled(ids).forEach((deviceId, i) =>
      main.pins.push({
        deviceId,
        roomId,
        x: x + 16 + (i % cols) * 156,
        y: y + 46 + Math.floor(i / cols) * 72,
      }),
    );
    x += w + 20;
    rowHeight = Math.max(rowHeight, h);
  }
  return {
    generated: true,
    levels: [
      main,
      { id: 'outside', name: 'Outside', rooms: [], pins: [], links: [] },
    ],
  };
}

export class FloorPlanStore {
  constructor(private readonly directory: string) {}
  private get path() {
    return join(this.directory, 'floor-plan.json');
  }
  private read() {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as {
        revision: string;
        layout: Layout;
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  private write(layout: Layout) {
    const record = { revision: randomUUID(), layout };
    const temp = this.path + '.' + record.revision;
    try {
      writeFileSync(temp, JSON.stringify(record), {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(temp, this.path);
    } finally {
      rmSync(temp, { force: true });
    }
    return record;
  }
  current(devices: Pick<device, 'id' | 'room'>[]) {
    return (
      this.read() ??
      (devices.length
        ? this.write(starter(devices))
        : { revision: null, layout: null })
    );
  }
  save(revision: unknown, input: unknown) {
    const { value: layout, error } = schema.validate(input, {
      convert: false,
    }) as { value: Layout; error?: Error };
    if (error) throw new Error('Invalid floor plan');
    const pinned = new Set<string>(),
      levels = new Set(layout.levels.map((l) => l.id));
    for (const level of layout.levels) {
      if (level.background && !existsSync(this.imagePath(level.background.key)))
        throw Error('Background unavailable');
      const rooms = new Set(level.rooms.map((r) => r.id));
      for (const pin of level.pins) {
        if (pin.roomId && !rooms.has(pin.roomId)) throw Error('Unknown room');
        if (pinned.has(pin.deviceId))
          throw Error('A device can only be placed once');
        pinned.add(pin.deviceId);
      }
      if (
        level.links.some(
          (link) => !levels.has(link.levelId) || link.levelId === level.id,
        )
      )
        throw Error('Invalid level link');
    }
    if ((this.read()?.revision ?? null) !== revision) return null;
    return this.write(layout);
  }
  imagePath(key: string) {
    if (!imageKey.test(key)) throw Error('Invalid image');
    return join(this.directory, 'floor-plan-images', key);
  }
  storeImage(data: Buffer) {
    const png = data
      .subarray(0, 8)
      .equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    if (!png && !data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')))
      throw Error('Choose a PNG or JPEG image');
    const key =
      createHash('sha256').update(data).digest('hex') + (png ? '.png' : '.jpg');
    mkdirSync(join(this.directory, 'floor-plan-images'), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(this.imagePath(key), data, { mode: 0o600 });
    return key;
  }
}
