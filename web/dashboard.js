'use strict';
const el = (id) => document.getElementById(id);
function node(tag, value = '') {
  const n = document.createElement(tag);
  n.textContent = value;
  return n;
}
async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const error = await response
      .json()
      .then((body) => body.error)
      .catch(() => '');
    throw Error(error || `Request failed (${response.status})`);
  }
  return response.json();
}
let names = new Map();
let locks = new Map();
const kasaMethods = [
  {
    id: 'shared-client',
    label: 'Shared Node client',
    detail: 'Trygr’s direct SDK path using its discovery client.',
  },
  {
    id: 'fresh-client',
    label: 'Fresh Node client',
    detail: 'Direct SDK request from a new, undiscovered client.',
  },
  {
    id: 'discovered-device',
    label: 'Discovered device',
    detail: 'Reuse the device object from Node discovery, if available.',
  },
  {
    id: 'isolated-node',
    label: 'One-shot Node worker',
    detail: 'Run a separate Node process for a direct TCP command.',
  },
  {
    id: 'python-kasa',
    label: 'python-kasa helper',
    detail: 'Use the existing Python integration and stored credentials.',
  },
];
async function devices() {
  try {
    const [data, lockData] = await Promise.all([
      request('/devices'),
      request('/switch-locks'),
    ]);
    locks = new Map(lockData.map((lock) => [lock.deviceId, lock]));
    names = new Map(data.map((d) => [d.id, d.name]));
    const kasaDevices = data.filter((d) => d.vendor === 'kasa');
    const picker = el('kasa-device');
    const selected = picker.value;
    picker.replaceChildren(
      ...kasaDevices.map((d) => {
        const option = node('option', `${d.name} · ${d.status || 'unknown'}`);
        option.value = d.id;
        return option;
      }),
    );
    if (kasaDevices.some((d) => d.id === selected)) picker.value = selected;
    picker.disabled = kasaDevices.length === 0;
    el('kasa-methods').replaceChildren(
      ...kasaMethods.map((method) => {
        const row = node('tr');
        const methodCell = node('td');
        methodCell.append(
          node('strong', method.label),
          node('small', method.detail),
        );
        row.append(methodCell);
        for (const action of ['turnOn', 'turnOff']) {
          const cell = node('td');
          const button = node('button', action === 'turnOn' ? 'On' : 'Off');
          button.type = 'button';
          button.className = action === 'turnOn' ? 'bench-on' : 'bench-off';
          button.setAttribute(
            'aria-label',
            `${
              action === 'turnOn' ? 'Turn on' : 'Turn off'
            } selected Kasa switch via ${method.label}`,
          );
          button.disabled = picker.disabled;
          button.addEventListener('click', () =>
            runKasaTest(method.id, action, button),
          );
          cell.append(button);
          row.append(cell);
        }
        return row;
      }),
    );
    el('kasa-message').textContent = kasaDevices.length
      ? ''
      : 'No Kasa devices are in the cache. Refresh the cache to discover devices.';
    el('rows').replaceChildren(
      ...data.map((d) => {
        const row = node('tr'),
          label = node('td', d.name || d.id);
        label.append(node('small', d.type));
        if (
          d.vendor === 'eufy' &&
          d.mapUpdated &&
          /^eufy:[a-f0-9]{64}$/.test(d.id)
        ) {
          const link = node('a', 'View map');
          link.href = '/eufy/maps/' + d.id.slice(5);
          label.append(
            link,
            node(
              'small',
              'Map received ' + new Date(d.mapUpdated).toLocaleString(),
            ),
          );
        }
        const status = node('span', d.status || 'Unknown');
        status.className = 'state';
        if (['online', 'on', 'normal'].includes(d.status))
          status.classList.add('active');
        if (['fault', 'offline'].includes(d.status))
          status.classList.add('fault');
        const cell = node('td');
        cell.append(status);
        if (Number.isFinite(d.batteryPercent))
          cell.append(node('small', d.batteryPercent + '% battery'));
        const stamp = new Date(d.lastUpdated);
        const lockCell = node('td');
        if (d.lockable) {
          const lock = locks.get(d.id);
          if (lock) {
            lockCell.append(
              node(
                'span',
                `Locked ${lock.state.toUpperCase()} · ${
                  lock.expiresAt
                    ? new Date(lock.expiresAt).toLocaleString()
                    : 'permanent'
                }`,
              ),
            );
            const release = node('button', 'Unlock');
            release.type = 'button';
            release.addEventListener('click', () =>
              changeLock('/switch-locks/release', { deviceId: d.id }),
            );
            lockCell.append(release);
          } else {
            const state = document.createElement('select');
            state.setAttribute('aria-label', `Locked state for ${d.name}`);
            for (const value of ['on', 'off']) {
              const option = node('option', value.toUpperCase());
              option.value = value;
              option.selected = d.status === value;
              state.append(option);
            }
            const period = document.createElement('select');
            period.setAttribute('aria-label', `Lock duration for ${d.name}`);
            for (const [value, label] of [
              ['1m', '1 minute'],
              ['5m', '5 minutes'],
              ['30m', '30 minutes'],
              ['1h', '1 hour'],
              ['1d', '1 day'],
              ['1w', '1 week'],
              ['permanent', 'Permanent'],
            ]) {
              const option = node('option', label);
              option.value = value;
              period.append(option);
            }
            const apply = node('button', 'Lock');
            apply.type = 'button';
            apply.addEventListener('click', () =>
              changeLock('/switch-locks', {
                deviceId: d.id,
                state: state.value,
                period: period.value,
              }),
            );
            lockCell.append(state, period, apply);
          }
        } else {
          lockCell.textContent = 'Unavailable';
        }
        row.append(
          label,
          node('td', d.vendor),
          cell,
          node(
            'td',
            d.lastUpdated && Number.isFinite(+stamp)
              ? stamp.toLocaleString(undefined, {
                  dateStyle: 'short',
                  timeStyle: 'short',
                })
              : 'Unknown',
          ),
          lockCell,
        );
        return row;
      }),
    );
    el('device-count').textContent = data.length;
    el('device-message').textContent = data.length
      ? ''
      : 'The cache is empty. Refresh to look for devices.';
  } catch {
    el('device-message').textContent =
      'Could not read the device cache. Retry with Refresh cache.';
  }
}
async function runKasaTest(method, action, button) {
  button.disabled = true;
  const deviceId = el('kasa-device').value;
  const deviceName = names.get(deviceId) || deviceId;
  el('feedback').textContent = `Sending ${
    action === 'turnOn' ? 'On' : 'Off'
  } to ${deviceName} via ${method}…`;
  try {
    const result = await request('/kasa-test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Trygr-Kasa-Test': '1',
      },
      body: JSON.stringify({ deviceId, method, action }),
    });
    el('feedback').textContent = `${deviceName}: ${result.resultText}${
      result.noOp ? ' (already in that state)' : ''
    }. See Live logs for the attempt.`;
  } catch (error) {
    el('feedback').textContent = `${deviceName}: ${
      error instanceof Error ? error.message : 'Kasa command failed'
    }. See Live logs for details.`;
  } finally {
    await load();
    button.disabled = false;
  }
}
async function changeLock(path, body) {
  el('feedback').textContent = 'Updating switch lock…';
  try {
    const result = await request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trygr-Lock': '1' },
      body: JSON.stringify(body),
    });
    el('feedback').textContent = result.pending
      ? 'Lock saved. The device is not responding yet; Trygr will retry.'
      : 'Switch lock updated.';
  } catch (error) {
    el('feedback').textContent =
      error instanceof Error ? error.message : 'Could not update switch lock.';
  }
  await load();
}
async function rules() {
  try {
    const data = await request('/trygrs');
    el('rules').replaceChildren(
      ...data.map((r) => {
        const box = node('article');
        box.className = 'rule';
        const fields = node('dl');
        const entries = [
          ['Condition', r.condition],
          ['When', r.value],
          ['Only at night', r.nightOnly ? 'Yes' : undefined],
          ['Action', r.action],
          ['Target', names.get(r.target) || r.target],
          ['Action value', r.actionValue],
          [
            'Turn off after',
            r.durationSeconds ? `${r.durationSeconds} seconds` : undefined,
          ],
          ['Offset', r.offset],
          ['Next device', r.chain],
        ];
        for (const [label, value] of entries) {
          if (value == null || value === '') continue;
          const field = node('div');
          field.append(node('dt', label), node('dd', value));
          fields.append(field);
        }
        box.append(node('h3', r.id), fields);
        return box;
      }),
    );
    el('rule-count').textContent = data.length;
    el('rule-message').textContent = data.length ? '' : 'No Trygrs defined.';
  } catch {
    el('rule-message').textContent =
      'Could not read rules. Reload to try again.';
  }
}
async function load() {
  await devices();
  await rules();
}
el('refresh').addEventListener('click', async () => {
  el('refresh').disabled = true;
  el('feedback').textContent = 'Refreshing device observations…';
  try {
    const { results } = await request('/devices/refresh', {
      method: 'POST',
      headers: { 'X-Trygr-Refresh': '1' },
    });
    el('feedback').textContent = results.join('  /  ');
  } catch {
    el('feedback').textContent = 'Refresh request failed. Try again.';
  } finally {
    await load();
    el('refresh').disabled = false;
  }
});
const logLines = el('log-lines');
const logStatus = el('log-status');
let followLogs = true;
const logFilter = el('log-filter');
logFilter.addEventListener('input', () => {
  const query = logFilter.value.trim().toLowerCase();
  for (const row of logLines.children)
    row.hidden =
      query.length > 0 && !row.textContent.toLowerCase().includes(query);
});
el('log-follow').addEventListener('click', (event) => {
  followLogs = !followLogs;
  event.currentTarget.textContent = followLogs
    ? 'Pause follow'
    : 'Resume follow';
  if (followLogs) logLines.scrollTop = logLines.scrollHeight;
});
const logStream = new EventSource('/logs/stream');
logStream.onopen = () => {
  logStatus.textContent = 'Connected';
  logStatus.classList.add('connected');
};
logStream.onmessage = (event) => {
  try {
    const item = JSON.parse(event.data);
    const row = node('div', `[${item.source}] ${item.line}`);
    row.className = 'log-line ' + (item.source === 'error' ? 'log-error' : '');
    const query = logFilter.value.trim().toLowerCase();
    row.hidden =
      query.length > 0 && !row.textContent.toLowerCase().includes(query);
    logLines.append(row);
    while (logLines.childElementCount > 1200)
      logLines.firstElementChild.remove();
    if (followLogs) logLines.scrollTop = logLines.scrollHeight;
  } catch {
    logStatus.textContent = 'Could not parse log event';
  }
};
logStream.onerror = () => {
  logStatus.textContent = 'Reconnecting…';
  logStatus.classList.remove('connected');
};
void load();
