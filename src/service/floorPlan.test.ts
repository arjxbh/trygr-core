import { expect, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FloorPlanStore, starter } from './floorPlan';

test('places each device in its reported room and reserves distinct positions', () => {
  const devices = [
    { id: 'door', room: 'Garage' },
    { id: 'plug', room: 'Garage' },
    { id: 'lamp', room: 'Bedroom' },
    { id: 'vacuum' },
  ];
  const floor = starter(devices).levels[0];
  expect(floor.rooms.map((r) => r.name).sort()).toEqual([
    'Bedroom',
    'Garage',
    'Unassigned',
  ]);
  expect(floor.pins.map((p) => p.deviceId).sort()).toEqual([
    'door',
    'lamp',
    'plug',
    'vacuum',
  ]);
  for (const d of devices) {
    const r = floor.rooms.find((r) => r.name === (d.room || 'Unassigned'))!;
    const p = floor.pins.find((p) => p.deviceId === d.id)!;
    expect(p.x).toBeGreaterThan(r.points[0].x);
    expect(p.y).toBeGreaterThan(r.points[0].y);
    expect(p.x + 140).toBeLessThanOrEqual(r.points[2].x);
    expect(p.y + 44).toBeLessThanOrEqual(r.points[2].y);
  }
  expect(new Set(floor.pins.map((p) => p.x + ',' + p.y)).size).toBe(4);
});

test('creates once on discovery, persists edits and rejects stale or invalid layouts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trygr-floor-'));
  try {
    const store = new FloorPlanStore(dir);
    expect(store.current([]).layout).toBeNull();
    const first = store.current([{ id: 'light' }]);
    const layout = first.layout!;
    expect(layout.levels[0].rooms[0].name).toBe('My space');
    layout.levels[0].pins[0].x = 345;
    const saved = store.save(first.revision, layout);
    expect(store.save(first.revision, layout)).toBeNull();
    expect(new FloorPlanStore(dir).current([{ id: 'later' }])).toEqual(saved);
    layout.levels[1].pins.push({
      ...layout.levels[0].pins[0],
      roomId: undefined,
    });
    expect(() => store.save(saved!.revision, layout)).toThrow('once');
    expect(() => store.imagePath('../other')).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
