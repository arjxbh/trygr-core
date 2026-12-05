import { FloorPlanStore } from './floorPlan';
import { readFile } from 'node:fs/promises';
import { open, stat } from 'node:fs/promises';
import { eufyStateDir } from '../model/eufyWrapper';
import Koa from 'koa';
import Router from '@koa/router';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ruleRevision, type TriggerService } from './triggerService';
import type { KasaDiagnosticMethod } from '../interfaces';
import {
  chatInventory,
  planChat,
  planDeletion,
  validHistory,
  validateChatRule,
} from './triggerChat';
import { koaBody } from 'koa-body';
import {
  SWITCH_LOCK_PERIODS,
  SwitchLockService,
  type SwitchLockPeriod,
  type SwitchState,
} from './switchLockService';

const LOG_FILES = [
  { name: 'bridge', file: 'bridge.log' },
  { name: 'error', file: 'error.log' },
];
const INITIAL_LOG_BYTES = 48 * 1024;
const MAX_LOG_LINE = 6000;

interface LogCursor {
  source: string;
  path: string;
  offset: number;
  pending: string;
  initial: string[];
}

function stripAnsi(line: string) {
  let cleaned = '';
  for (let index = 0; index < line.length; index++) {
    if (line.charCodeAt(index) === 27 && line[index + 1] === '[') {
      index += 2;
      while (index < line.length && !/[\x40-\x7e]/.test(line[index])) index++;
      continue;
    }
    cleaned += line[index];
  }
  return cleaned;
}

function safeLogLine(line: string) {
  return stripAnsi(line)
    .replace(
      /(["']?(?:authorization|password|secret|refreshToken|certificatePassword|accessKey|token)["']?\s*[=:]\s*["'])[^"']*(["'])/gi,
      '$1[REDACTED]$2',
    )
    .replace(
      /(["']?(?:authorization|password|secret|refreshToken|certificatePassword|accessKey|token)["']?\s*[=:]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,}]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b(Bearer|Basic)\s+[^\s,]+/gi, '$1 [REDACTED]')
    .slice(0, MAX_LOG_LINE);
}

async function makeLogCursor(source: string, path: string): Promise<LogCursor> {
  try {
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      const start = Math.max(0, info.size - INITIAL_LOG_BYTES);
      const buffer = Buffer.alloc(info.size - start);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      const lines = buffer
        .subarray(0, bytesRead)
        .toString('utf8')
        .split(/\r?\n/);
      if (start > 0) lines.shift();
      const pending = lines.pop() || '';
      return {
        source,
        path,
        offset: info.size,
        pending,
        initial: lines.slice(-150),
      };
    } finally {
      await file.close();
    }
  } catch {
    return { source, path, offset: 0, pending: '', initial: [] };
  }
}

function sendLogLine(
  response: import('node:http').ServerResponse,
  source: string,
  line: string,
) {
  if (line && !response.destroyed)
    response.write(
      `data: ${JSON.stringify({ source, line: safeLogLine(line) })}\n\n`,
    );
}

async function readNewLogLines(
  cursor: LogCursor,
  response: import('node:http').ServerResponse,
) {
  try {
    const info = await stat(cursor.path);
    if (info.size < cursor.offset) {
      cursor.offset = 0;
      cursor.pending = '';
    }
    const length = Math.min(info.size - cursor.offset, INITIAL_LOG_BYTES);
    if (length <= 0) return;
    const file = await open(cursor.path, 'r');
    let content: string;
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, cursor.offset);
      cursor.offset += bytesRead;
      content = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await file.close();
    }
    const lines = (cursor.pending + content).split(/\r?\n/);
    cursor.pending = lines.pop() || '';
    for (const line of lines) sendLogLine(response, cursor.source, line);
  } catch {
    // The log file may not exist until the LaunchAgent creates it.
  }
}

export function startDashboard(
  triggers: TriggerService,
  sources: Record<string, () => Promise<string>>,
  switchLocks: SwitchLockService,
) {
  const router = new Router();
  const floorPlans = new FloorPlanStore(process.cwd());
  for (const [route, file, type] of [
    ['/', 'index.html', 'html'],
    ['/floor-plan.js', 'floor-plan.js', 'application/javascript'],
    ['/floor-plan.css', 'floor-plan.css', 'css'],
    ['/dashboard.js', 'dashboard.js', 'application/javascript'],
    ['/dashboard.css', 'dashboard.css', 'css'],
  ]) {
    const body = readFileSync(join(__dirname, '../../web', file), 'utf8');
    router.get(route, (ctx) => {
      ctx.type = type;
      ctx.body = body;
    });
  }
  router.get('/logs/stream', async (ctx) => {
    const logDir =
      process.env.TRYGR_LOG_DIR || join(homedir(), '.local/share/trygr/logs');
    const cursors = await Promise.all(
      LOG_FILES.map(({ name, file }) =>
        makeLogCursor(name, join(logDir, file)),
      ),
    );
    ctx.respond = false;
    const response = ctx.res;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.write(': log stream connected\n\n');
    for (const cursor of cursors)
      for (const line of cursor.initial)
        sendLogLine(response, cursor.source, line);

    let polling = false;
    const poll = async () => {
      if (polling || response.destroyed) return;
      polling = true;
      try {
        for (const cursor of cursors) await readNewLogLines(cursor, response);
      } finally {
        polling = false;
      }
    };
    const pollTimer = setInterval(() => void poll(), 500);
    const heartbeat = setInterval(() => {
      if (!response.destroyed) response.write(': keep-alive\n\n');
    }, 15000);
    response.on('close', () => {
      clearInterval(pollTimer);
      clearInterval(heartbeat);
    });
  });
  router.get('/eufy/maps/:key', async (ctx) => {
    if (!/^[a-f0-9]{64}$/.test(ctx.params.key)) ctx.throw(404);
    try {
      ctx.body = await readFile(join(eufyStateDir, ctx.params.key + '.png'));
      ctx.type = 'image/png';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') ctx.throw(404);
      throw error;
    }
  });
  router.use('/floor-plan', async (ctx, next) => {
    if (
      ctx.method === 'POST' &&
      (ctx.get('X-Trygr-Map') !== '1' ||
        (ctx.get('Origin') && ctx.get('Origin') !== ctx.origin))
    )
      ctx.throw(403);
    await next();
  });
  router.get('/floor-plan', async (ctx) => {
    ctx.body = floorPlans.current(await triggers.deviceCache.listDevices());
  });
  router.post('/floor-plan', (ctx) => {
    const body = (
      ctx.request as { body?: { revision?: string | null; layout?: unknown } }
    ).body;
    try {
      const saved = floorPlans.save(body?.revision, body?.layout);
      if (!saved) {
        ctx.status = 409;
        ctx.body = {
          error:
            'Another browser saved changes. Cancel these edits to load the latest layout.',
        };
        return;
      }
      ctx.body = saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error;
      ctx.status = 400;
      ctx.body = {
        error: error instanceof Error ? error.message : 'Invalid layout',
      };
    }
  });
  router.post('/floor-plan/images', async (ctx) => {
    if (!ctx.is('image/png', 'image/jpeg')) return ctx.throw(415);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of ctx.req) {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) return ctx.throw(413);
      chunks.push(Buffer.from(chunk));
    }
    try {
      ctx.body = { key: floorPlans.storeImage(Buffer.concat(chunks)) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error;
      ctx.throw(400, 'Invalid image');
    }
  });
  router.get('/floor-plan/images/:key', async (ctx) => {
    if (!/^[a-f0-9]{64}\.(jpg|png)$/.test(ctx.params.key))
      return ctx.throw(404);
    try {
      ctx.body = await readFile(floorPlans.imagePath(ctx.params.key));
      ctx.type = ctx.params.key.endsWith('png') ? 'png' : 'jpg';
      ctx.set('Cache-Control', 'private, max-age=31536000, immutable');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') ctx.throw(404);
      throw error;
    }
  });
  router.post('/floor-plan/switch', async (ctx) => {
    const { id, state } =
      (ctx.request as { body?: { id?: string; state?: 'on' | 'off' } }).body ??
      {};
    if (typeof id !== 'string' || (state !== 'on' && state !== 'off'))
      return ctx.throw(400);
    const device = (await triggers.deviceCache.listDevices()).find(
      (d) => d.id === id,
    );
    if (!device || !triggers.supportsSwitchControl(device))
      return ctx.throw(400, 'Switch unavailable');
    if (
      (await switchLocks.list()).some(
        (lock) => lock.deviceId === id && lock.state !== state,
      )
    ) {
      ctx.status = 409;
      ctx.body = { error: 'Release the switch lock in Device cache first.' };
      return;
    }
    try {
      await triggers.setDeviceState(id, state);
      ctx.body = { state: await triggers.getDeviceSwitchState(id) };
    } catch {
      ctx.status = 502;
      ctx.body = {
        error:
          'Could not confirm the switch state. Check the device connection.',
      };
    }
  });
  router.get('/devices', async (ctx) => {
    ctx.body = (await triggers.deviceCache.listDevices()).map((device) => ({
      id: device.id,
      name: device.name,
      vendor: device.vendor,
      type: device.type,
      status: device.status,
      lastUpdated: device.lastUpdated,
      batteryPercent: device.batteryPercent,
      mapUpdated: device.mapUpdated,
      switchable: triggers.supportsSwitchControl(device),
      room: device.room,
      lockable: switchLocks.supports(device),
    }));
  });
  router.post('/kasa-test', async (ctx) => {
    if (
      ctx.get('X-Trygr-Kasa-Test') !== '1' ||
      (ctx.get('Origin') && ctx.get('Origin') !== ctx.origin)
    )
      ctx.throw(403);
    const body = (ctx.request as typeof ctx.request & { body?: unknown })
      .body as Record<string, unknown>;
    const { deviceId, method, action } = body || {};
    const methods: KasaDiagnosticMethod[] = [
      'shared-client',
      'fresh-client',
      'discovered-device',
      'isolated-node',
      'python-kasa',
    ];
    if (
      typeof deviceId !== 'string' ||
      !methods.includes(method as KasaDiagnosticMethod) ||
      (action !== 'turnOn' && action !== 'turnOff')
    ) {
      ctx.status = 400;
      ctx.body = { error: 'Invalid Kasa test request' };
      return;
    }
    try {
      ctx.body = await triggers.testKasaAction(
        deviceId,
        method as KasaDiagnosticMethod,
        action,
      );
    } catch (error) {
      ctx.status = 502;
      ctx.body = {
        error: error instanceof Error ? error.message : 'Kasa action failed',
      };
    }
  });
  router.get('/switch-locks', async (ctx) => {
    ctx.body = await switchLocks.list();
  });
  router.post('/switch-locks', async (ctx) => {
    if (
      ctx.get('X-Trygr-Lock') !== '1' ||
      (ctx.get('Origin') && ctx.get('Origin') !== ctx.origin)
    )
      ctx.throw(403);
    const body = (ctx.request as typeof ctx.request & { body?: unknown })
      .body as Record<string, unknown>;
    const { deviceId, state, period } = body || {};
    if (
      typeof deviceId !== 'string' ||
      !['on', 'off'].includes(String(state)) ||
      !Object.hasOwn(SWITCH_LOCK_PERIODS, String(period))
    ) {
      ctx.status = 400;
      ctx.body = { error: 'Invalid switch lock' };
      return;
    }
    try {
      ctx.body = await switchLocks.create(
        deviceId as string,
        state as SwitchState,
        period as SwitchLockPeriod,
      );
    } catch (error) {
      ctx.status = 400;
      ctx.body = {
        error: error instanceof Error ? error.message : 'Could not set lock',
      };
    }
  });
  router.post('/switch-locks/release', async (ctx) => {
    if (
      ctx.get('X-Trygr-Lock') !== '1' ||
      (ctx.get('Origin') && ctx.get('Origin') !== ctx.origin)
    )
      ctx.throw(403);
    const body = (ctx.request as typeof ctx.request & { body?: unknown })
      .body as { deviceId?: unknown } | undefined;
    const deviceId = body?.deviceId;
    if (typeof deviceId !== 'string' || !deviceId) ctx.throw(400);
    await switchLocks.release(deviceId as string);
    ctx.body = { released: true };
  });
  router.use('/trygrs', async (ctx, next) => {
    if (
      ctx.method === 'POST' &&
      (ctx.get('X-Trygr-Chat') !== '1' ||
        (ctx.get('Origin') && ctx.get('Origin') !== ctx.origin))
    )
      ctx.throw(403);
    await next();
  });
  router.post('/trygrs/chat', async (ctx) => {
    const messages = validHistory(
      (ctx.request as { body?: { messages?: unknown } }).body?.messages,
    );
    if (!messages) return ctx.throw(400, 'Invalid conversation');
    const deletion = planDeletion(
      messages[messages.length - 1].content,
      triggers.listTriggers(),
    );
    if (deletion) {
      ctx.body = deletion;
      return;
    }
    const inventory = await chatInventory(triggers);
    try {
      ctx.body = await planChat(messages, inventory);
    } catch {
      ctx.status = 502;
      ctx.body = {
        error:
          'Qwen could not prepare a reply. Check Ollama on the Mac mini, or rephrase and retry.',
      };
    }
  });
  router.post('/trygrs/create', async (ctx) => {
    const inventory = await chatInventory(triggers);
    let rule;
    try {
      rule = validateChatRule(
        (ctx.request as { body?: { rule?: unknown } }).body?.rule,
        inventory,
      ).rule;
    } catch {
      ctx.status = 400;
      ctx.body = {
        error:
          'This rule is no longer available. Describe it again to check the current devices.',
      };
      return;
    }
    const data = {
      ...rule,
      actionValue: rule.action === 'turnOn' ? 1 : 0,
      notify: [],
    };
    const existing = triggers
      .listTriggers()
      .find(
        ({ data: t }) =>
          t.triggerType === data.triggerType &&
          t.triggerValue === data.triggerValue &&
          t.action === data.action &&
          t.affectedDeviceId === data.affectedDeviceId &&
          t.durationSeconds === data.durationSeconds &&
          Boolean(t.nightOnly) === Boolean(data.nightOnly) &&
          !t.notify?.length &&
          !t.chainDeviceId &&
          t.actionValue === data.actionValue,
      );
    ctx.status = existing ? 200 : 201;
    ctx.body = {
      id: existing?.ID ?? triggers.createTrigger(data),
      existing: Boolean(existing),
    };
  });
  router.post('/trygrs/delete', (ctx) => {
    const selection = (ctx.request as { body?: { selection?: unknown } }).body
      ?.selection;
    if (
      !Array.isArray(selection) ||
      !selection.length ||
      !selection.every(
        (r) =>
          typeof r?.id === 'string' &&
          typeof r.revision === 'string' &&
          /^[a-f0-9]{64}$/.test(r.revision),
      )
    ) {
      ctx.status = 400;
      ctx.body = { error: 'Select saved Trygrs to delete.' };
      return;
    }
    if (!triggers.deleteReviewedRules(selection)) {
      ctx.status = 409;
      ctx.body = {
        error:
          'The saved rules have changed. Review the current list and select again.',
      };
      return;
    }
    ctx.body = { deleted: selection.map((r) => r.id) };
  });
  router.get('/trygrs', (ctx) => {
    ctx.body = triggers.listTriggers().map(({ ID, data }) => ({
      id: ID,
      revision: ruleRevision(data),
      condition: data.triggerType,
      value: data.triggerValue,
      action: data.action,
      target: data.affectedDeviceId,
      actionValue: data.actionValue,
      durationSeconds: data.durationSeconds,
      nightOnly: data.nightOnly,
      offset: data.triggerOffset,
      chain: data.chainDeviceId,
    }));
  });
  let refreshing: Promise<string[]> | undefined;
  router.post('/devices/refresh', async (ctx) => {
    if (
      ctx.get('X-Trygr-Refresh') !== '1' ||
      (ctx.get('Origin') && ctx.get('Origin') !== ctx.origin)
    )
      ctx.throw(403);
    refreshing ??= Promise.all(
      Object.entries(sources).map(async ([name, refresh]) => {
        try {
          return name + ' · ' + (await refresh());
        } catch {
          return name + ' · Refresh failed';
        }
      }),
    ).finally(() => {
      refreshing = undefined;
    });
    ctx.body = { results: await refreshing };
  });
  const app = new Koa();
  app.use(koaBody({ jsonLimit: '192kb', multipart: false, urlencoded: false }));
  app.use(async (ctx, next) => {
    ctx.set('Cache-Control', 'no-store');
    ctx.set(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    await next();
  });
  app.use(router.routes()).use(router.allowedMethods());
  return app.listen(
    Number(process.env.TRYGR_DASHBOARD_PORT || 3334),
    process.env.TRYGR_DASHBOARD_HOST || '0.0.0.0',
  );
}
