'use strict';
(() => {
  const byId = (id) => document.getElementById(id);
  const panel = byId('fp-panel'),
    canvas = byId('fp-canvas'),
    picker = byId('fp-level');
  let layout = null,
    revision = null,
    levelId = '',
    inventory = [],
    editing = false,
    busy = false,
    loading = false;
  let selected = '',
    roomId = '',
    tool = null,
    history = [],
    scale = 1,
    dragging = null,
    suppressClick = false;
  const status = (message) => {
    byId('fp-status').textContent = message;
  };
  const level = () => layout?.levels.find((l) => l.id === levelId);
  const device = (id) => inventory.find((d) => d.id === id);
  const room = () => level()?.rooms.find((r) => r.id === roomId);
  const pin = (id) =>
    layout?.levels.flatMap((l) => l.pins).find((p) => p.deviceId === id);
  const uid = () =>
    Array.from(crypto.getRandomValues(new Uint32Array(4)), (v) =>
      v.toString(16).padStart(8, '0'),
    ).join('');
  function element(tag, text, cls) {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  }
  function button(label, fn) {
    const b = element('button', label);
    b.type = 'button';
    b.disabled = busy;
    b.onclick = fn;
    return b;
  }
  function select(label, entries, current, onChange) {
    const field = element('label', label),
      input = element('select');
    for (const [id, text] of entries) {
      const opt = element('option', text);
      opt.value = id;
      input.append(opt);
    }
    input.value = current;
    input.onchange = () => onChange(input.value);
    field.append(input);
    return field;
  }
  async function api(path, options) {
    const r = await fetch(path, options);
    if (!r.ok)
      throw Error(
        (await r.json().catch(() => ({}))).error ||
          'Request failed (' + r.status + ').',
      );
    return r.json();
  }
  const post = (path, body) =>
    api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trygr-Map': '1' },
      body: JSON.stringify(body),
    });
  function reported(d) {
    if (!d) return 'Unavailable';
    if (d.type === 'sensor.contact' && ['fault', 'normal'].includes(d.status))
      return d.status === 'fault' ? 'Open' : 'Closed';
    return d.status
      ? d.status.charAt(0).toUpperCase() + d.status.slice(1)
      : 'Unknown';
  }
  function remember() {
    history.push(structuredClone(layout));
    if (history.length > 30) history.shift();
  }
  function apply(fn) {
    remember();
    fn();
    tool = null;
    render();
  }
  function choose(id) {
    levelId = id;
    selected = '';
    roomId = '';
    tool = null;
    byId('fp-scroll').scrollTo(0, 0);
    render();
  }
  function activate(kind, extra = {}) {
    tool = { kind, ...extra };
    render();
  }
  function pickName(label, value = '') {
    return window.prompt(label, value)?.trim().slice(0, 120);
  }
  function stateDetails() {
    if (!selected) return;
    const d = device(selected);
    panel.append(
      element('h3', d?.name || selected),
      element('p', reported(d), 'fp-detail'),
    );
    if (d)
      panel.append(
        element(
          'p',
          d.vendor +
            ' · ' +
            (d.lastUpdated
              ? 'Last seen ' + new Date(d.lastUpdated).toLocaleString()
              : 'Last seen unknown'),
          'fp-detail',
        ),
      );
    if (!editing && d?.switchable) {
      const actions = element('div', '', 'fp-actions');
      for (const state of ['on', 'off'])
        actions.append(
          button('Turn ' + state, async () => {
            busy = true;
            render();
            status('Sending command…');
            try {
              const result = await post('/floor-plan/switch', {
                id: d.id,
                state,
              });
              inventory = await api('/devices');
              status(d.name + ' reported ' + result.state + '.');
            } catch (e) {
              status(e.message);
            } finally {
              busy = false;
              render();
            }
          }),
        );
      panel.append(actions);
    }
  }
  function actions(...buttons) {
    const row = element('div', '', 'fp-actions');
    row.append(...buttons);
    panel.append(row);
  }
  function editor(l) {
    panel.append(element('h3', 'Layout editor'));
    actions(
      button('Add level', () => {
        const name = pickName('Level name');
        if (name)
          apply(() => {
            levelId = uid();
            layout.levels.push({
              id: levelId,
              name,
              rooms: [],
              pins: [],
              links: [],
            });
            selected = roomId = '';
          });
      }),
      button('Rename level', () => {
        const name = pickName('Level name', l.name);
        if (name) apply(() => (l.name = name));
      }),
      button('Undo', () => {
        if (history.length) {
          layout = history.pop();
          tool = null;
          if (!level()) levelId = layout.levels[0].id;
          render();
        }
      }),
    );
    if (tool) {
      const hints = {
        place: 'Tap the map to place the device.',
        room: 'Tap two opposite corners of the room.',
        vertex: 'Tap a corner, then tap its new position.',
        corner: 'Tap a room edge to insert a corner.',
        moveRoom: 'Tap where the top-left of the room should go.',
        link: 'Tap the position of the doorway or stairs.',
        background: 'Tap the new top-left of the background.',
      };
      panel.append(
        element('p', hints[tool.kind], 'fp-hint'),
        button('Cancel tool', () => {
          tool = null;
          render();
        }),
      );
    }
    panel.append(element('h4', 'Devices'));
    const available = inventory.filter((d) => !pin(d.id));
    panel.append(
      select(
        'Unplaced devices',
        [
          ['', 'Choose a device (' + available.length + ')'],
          ...available.map((d) => [d.id, d.name + ' · ' + d.vendor]),
        ],
        !pin(selected) ? selected : '',
        (id) => {
          selected = id;
          if (id) activate('place');
          else {
            tool = null;
            render();
          }
        },
      ),
    );
    stateDetails();
    if (selected && pin(selected)) {
      actions(
        button('Move device', () => activate('place')),
        button('Remove pin', () =>
          apply(() => {
            for (const floor of layout.levels)
              floor.pins = floor.pins.filter((p) => p.deviceId !== selected);
            selected = '';
          }),
        ),
      );
      if (layout.levels.length > 1)
        panel.append(
          select(
            'Move to level',
            [
              ['', 'Choose level'],
              ...layout.levels
                .filter((f) => f.id !== levelId)
                .map((f) => [f.id, f.name]),
            ],
            '',
            (id) => {
              if (id) {
                levelId = id;
                roomId = '';
                activate('place');
              }
            },
          ),
        );
    }
    panel.append(
      element('h4', 'Rooms'),
      select(
        'Selected room',
        [['', 'Choose room'], ...l.rooms.map((r) => [r.id, r.name])],
        roomId,
        (id) => {
          roomId = id;
          tool = null;
          render();
        },
      ),
    );
    actions(
      button('Draw room', () => {
        const name = pickName('Room name');
        if (name) activate('room', { name });
      }),
    );
    if (room()) {
      actions(
        button('Rename room', () => {
          const name = pickName('Room name', room().name);
          if (name) apply(() => (room().name = name));
        }),
        button('Move room', () => activate('moveRoom')),
        button('Move corner', () => activate('vertex')),
        button('Add corner', () => activate('corner')),
        button('Remove outline', () =>
          apply(() => {
            l.rooms = l.rooms.filter((r) => r.id !== roomId);
            for (const p of l.pins) if (p.roomId === roomId) delete p.roomId;
            roomId = '';
          }),
        ),
      );
    }
    panel.append(element('h4', 'Background'));
    const file = element('input');
    file.type = 'file';
    file.accept = 'image/jpeg,image/png';
    file.setAttribute('aria-label', 'Upload a plan image');
    file.onchange = () => {
      if (file.files[0]) void background(file.files[0]);
    };
    panel.append(file);
    for (const d of inventory.filter(
      (d) => d.mapUpdated && /^eufy:[a-f0-9]{64}$/.test(d.id),
    ))
      actions(
        button('Use ' + d.name + ' map', () =>
          background('/eufy/maps/' + d.id.slice(5)),
        ),
      );
    if (l.background) {
      const b = l.background;
      actions(
        button('Move image', () => activate('background')),
        button('Rotate 90°', () =>
          apply(() => (b.rotation = (b.rotation + 90) % 360)),
        ),
        button('Resize image', () => {
          const width = Number(
            window.prompt('Image width in map units', String(b.width)),
          );
          if (width > 0 && width <= 100000)
            apply(() => {
              b.height = Math.max(1, Math.round((b.height * width) / b.width));
              b.width = Math.round(width);
            });
        }),
        button('Remove image', () => apply(() => delete l.background)),
      );
    }
    if (layout.levels.length > 1)
      panel.append(
        select(
          'Add a passage to another level',
          [
            ['', 'Choose destination'],
            ...layout.levels
              .filter((f) => f.id !== l.id)
              .map((f) => [f.id, f.name]),
          ],
          '',
          (id) => {
            if (id) activate('link', { id });
          },
        ),
      );
  }
  async function background(source) {
    busy = true;
    render();
    status('Saving background…');
    try {
      let blob = source;
      if (typeof source === 'string') {
        const r = await fetch(source);
        if (!r.ok) throw Error('Eufy snapshot unavailable.');
        blob = await r.blob();
      }
      if (blob.size > 8 * 1024 * 1024)
        throw Error('Choose a PNG or JPEG smaller than 8 MB.');
      const bitmap = await createImageBitmap(blob);
      const width = 800,
        height = Math.max(
          1,
          Math.round((width * bitmap.height) / bitmap.width),
        );
      bitmap.close();
      const { key } = await api('/floor-plan/images', {
        method: 'POST',
        headers: { 'X-Trygr-Map': '1', 'Content-Type': blob.type },
        body: blob,
      });
      apply(
        () =>
          (level().background = {
            key,
            x: 0,
            y: 0,
            width,
            height,
            rotation: 0,
          }),
      );
      status('Background added. Save layout to keep it.');
    } catch (e) {
      status(e.message);
    } finally {
      busy = false;
      render();
    }
  }
  function svgShape(tag, attrs) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs))
      n.setAttribute(key, String(value));
    return n;
  }
  function position(n, x, y) {
    n.style.left = x + 'px';
    n.style.top = y + 'px';
  }
  function draw(l) {
    const bg = l.background;
    const points = l.rooms.flatMap((r) => r.points);
    let width = Math.max(
        620,
        Math.floor(byId('fp-scroll').clientWidth / scale),
      ),
      height = 400;
    for (const p of points) {
      width = Math.max(width, p.x + 60);
      height = Math.max(height, p.y + 60);
    }
    for (const p of [...l.pins, ...l.links]) {
      width = Math.max(width, p.x + 180);
      height = Math.max(height, p.y + 90);
    }
    if (bg) {
      width = Math.max(width, bg.x + bg.width + 80);
      height = Math.max(height, bg.y + bg.height + 80);
    }
    if (editing) {
      width += 200;
      height += 150;
    }
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    canvas.style.transform = 'scale(' + scale + ')';
    byId('fp-world').style.width = Math.ceil(width * scale) + 'px';
    byId('fp-world').style.height = Math.ceil(height * scale) + 'px';
    canvas.classList.toggle('fp-background', !!bg);
    if (bg) {
      const img = element('img');
      img.alt = 'Level background';
      img.src = '/floor-plan/images/' + bg.key;
      img.draggable = false;
      position(img, bg.x, bg.y);
      img.width = bg.width;
      img.height = bg.height;
      img.style.transform = 'rotate(' + bg.rotation + 'deg)';
      canvas.append(img);
    }
    const svg = svgShape('svg', { width, height, 'aria-hidden': 'true' });
    canvas.append(svg);
    for (const r of l.rooms) {
      const polygon = svgShape('polygon', {
        points: r.points.map((p) => p.x + ',' + p.y).join(' '),
        class: 'fp-room',
      });
      polygon.dataset.room = r.id;
      svg.append(polygon);
      const x = Math.min(...r.points.map((p) => p.x)),
        y = Math.min(...r.points.map((p) => p.y));
      const name = svgShape('text', {
        x: x + 12,
        y: y + 25,
        class: 'fp-room-name',
        'pointer-events': 'none',
      });
      name.textContent = r.name;
      svg.append(name);
      if (editing && roomId === r.id)
        for (const p of r.points)
          svg.append(
            svgShape('circle', { cx: p.x, cy: p.y, r: 6, fill: '#315fd1' }),
          );
    }
    if (tool?.first)
      svg.append(
        svgShape('circle', {
          cx: tool.first.x,
          cy: tool.first.y,
          r: 6,
          fill: '#315fd1',
        }),
      );
    for (const p of l.links) {
      const name = layout.levels.find((f) => f.id === p.levelId)?.name;
      const b = button('↗ ' + name, () => {
        if (tool) return;
        if (editing) {
          if (window.confirm('Remove passage to ' + name + '?'))
            apply(() => (l.links = l.links.filter((link) => link !== p)));
        } else choose(p.levelId);
      });
      b.className = 'fp-link';
      position(b, p.x, p.y);
      canvas.append(b);
    }
    for (const p of l.pins) {
      const d = device(p.deviceId),
        state = reported(d),
        name = d?.name || p.deviceId;
      const b = element('button', '', 'fp-pin');
      b.type = 'button';
      b.dataset.id = p.deviceId;
      b.dataset.active = String(
        ['On', 'Open', 'Online', 'Fault'].includes(state),
      );
      b.setAttribute('aria-pressed', String(selected === p.deviceId));
      b.title = name + ' · ' + state;
      const age = d?.lastUpdated
        ? Math.floor((Date.now() - d.lastUpdated) / 3600000)
        : 0;
      b.append(
        element('strong', name),
        element(
          'small',
          age >= 1
            ? state +
                ' · seen ' +
                (age < 24 ? age + 'h' : Math.floor(age / 24) + 'd') +
                ' ago'
            : state,
        ),
      );
      position(b, p.x, p.y);
      canvas.append(b);
    }
  }
  function render() {
    if (layout && !level()) levelId = layout.levels[0].id;
    const l = level();
    picker.replaceChildren(
      ...(layout?.levels || []).map((f) => new Option(f.name, f.id)),
    );
    picker.value = levelId;
    picker.disabled = busy;
    byId('fp-origin').textContent = layout?.generated
      ? 'Generated layout · approximate positions'
      : '';
    byId('fp-edit').hidden = editing;
    byId('fp-edit').textContent = layout ? 'Edit layout' : 'Create layout';
    for (const id of ['fp-save', 'fp-cancel']) {
      byId(id).hidden = !editing;
      byId(id).disabled = busy;
    }
    byId('fp-zoom').textContent = Math.round(scale * 100) + '%';
    panel.replaceChildren();
    canvas.replaceChildren();
    if (!l) {
      panel.append(
        element('h3', 'No devices placed'),
        element(
          'p',
          'Refresh device discovery or create a layout to start mapping.',
        ),
        button('Refresh devices', async () => {
          try {
            await api('/devices/refresh', {
              method: 'POST',
              headers: { 'X-Trygr-Refresh': '1' },
            });
            await refresh();
          } catch (e) {
            status(e.message);
          }
        }),
      );
      return;
    }
    draw(l);
    if (editing) editor(l);
    else if (selected) stateDetails();
    else
      panel.append(
        element('h3', l.name),
        element(
          'p',
          l.rooms.length + ' rooms · ' + l.pins.length + ' devices',
          'fp-detail',
        ),
        element(
          'p',
          l.pins.length
            ? 'Select a device to see its state and available controls.'
            : 'Edit the layout to place devices on this level.',
          'fp-hint',
        ),
      );
    if (busy)
      panel
        .querySelectorAll('button,input,select')
        .forEach((n) => (n.disabled = true));
  }
  function coords(e) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.round((e.clientX - rect.left) / scale)),
      y: Math.max(0, Math.round((e.clientY - rect.top) / scale)),
    };
  }
  function movePin(id, p) {
    for (const f of layout.levels)
      f.pins = f.pins.filter((pin) => pin.deviceId !== id);
    const svg = canvas.querySelector('svg');
    const pos = svg.createSVGPoint();
    Object.assign(pos, p);
    const outline = [...svg.querySelectorAll('.fp-room')]
      .reverse()
      .find((shape) => shape.isPointInFill(pos));
    level().pins.push({ ...p, deviceId: id, roomId: outline?.dataset.room });
  }
  function mapClick(e) {
    if (busy || suppressClick) {
      suppressClick = false;
      return;
    }
    const p = coords(e),
      l = level();
    if (!l) return;
    if (editing && tool) {
      const t = tool,
        r = room();
      if (t.kind === 'place') apply(() => movePin(selected, p));
      if (t.kind === 'background') apply(() => Object.assign(l.background, p));
      if (t.kind === 'link') apply(() => l.links.push({ ...p, levelId: t.id }));
      if (t.kind === 'room') {
        if (!t.first) {
          t.first = p;
          render();
          return;
        }
        const a = t.first;
        if (Math.abs(a.x - p.x) < 30 || Math.abs(a.y - p.y) < 30) {
          status('Choose a larger room outline.');
          return;
        }
        apply(() => {
          roomId = uid();
          l.rooms.push({
            id: roomId,
            name: t.name,
            points: [a, { x: p.x, y: a.y }, p, { x: a.x, y: p.y }],
          });
        });
      }
      if (t.kind === 'moveRoom' && r) {
        const dx = p.x - Math.min(...r.points.map((q) => q.x)),
          dy = p.y - Math.min(...r.points.map((q) => q.y));
        apply(() => {
          for (const q of [
            ...r.points,
            ...l.pins.filter((p) => p.roomId === r.id),
          ]) {
            q.x += dx;
            q.y += dy;
          }
        });
      }
      if (t.kind === 'vertex' && r) {
        if (t.index === undefined) {
          t.index = r.points.reduce(
            (best, q, i) =>
              Math.hypot(q.x - p.x, q.y - p.y) <
              Math.hypot(r.points[best].x - p.x, r.points[best].y - p.y)
                ? i
                : best,
            0,
          );
          t.first = r.points[t.index];
          render();
        } else apply(() => (r.points[t.index] = p));
      }
      if (t.kind === 'corner' && r) {
        const distance = (q) => Math.hypot(q.x - p.x, q.y - p.y);
        let best = 0,
          min = Infinity;
        r.points.forEach((q, i) => {
          const next = r.points[(i + 1) % r.points.length];
          const cost =
            distance(q) +
            distance(next) -
            Math.hypot(q.x - next.x, q.y - next.y);
          if (cost < min) {
            min = cost;
            best = i;
          }
        });
        apply(() => r.points.splice(best + 1, 0, p));
      }
      return;
    }
    const b = e.target.closest('.fp-pin');
    if (b) {
      selected = b.dataset.id;
      render();
    } else if (editing && e.target.dataset.room) {
      roomId = e.target.dataset.room;
      render();
    }
  }
  canvas.onclick = mapClick;
  canvas.onpointerdown = (e) => {
    const b = e.target.closest('.fp-pin');
    if (!editing || tool || busy || !b) return;
    dragging = {
      b,
      id: b.dataset.id,
      x: e.clientX,
      y: e.clientY,
      start: { ...pin(b.dataset.id) },
    };
    b.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = (e) => {
    if (!dragging) return;
    const { x, y, b, start } = dragging,
      dx = (e.clientX - x) / scale,
      dy = (e.clientY - y) / scale;
    if (Math.hypot(dx, dy) > 4) dragging.moved = true;
    if (dragging.moved) {
      dragging.pos = {
        x: Math.max(0, Math.round(start.x + dx)),
        y: Math.max(0, Math.round(start.y + dy)),
      };
      position(b, dragging.pos.x, dragging.pos.y);
    }
  };
  canvas.onpointerup = () => {
    if (dragging?.moved) {
      selected = dragging.id;
      suppressClick = true;
      apply(() => movePin(selected, dragging.pos));
      setTimeout(() => (suppressClick = false), 0);
    }
    dragging = null;
  };
  canvas.onpointercancel = () => {
    dragging = null;
    render();
  };
  picker.onchange = () => choose(picker.value);
  byId('fp-plus').onclick = () => {
    scale = Math.min(2, scale + 0.25);
    render();
  };
  byId('fp-minus').onclick = () => {
    scale = Math.max(0.5, scale - 0.25);
    render();
  };
  byId('fp-edit').onclick = () => {
    if (busy || loading) return;
    if (!layout)
      layout = {
        generated: false,
        levels: [
          { id: 'main', name: 'Main floor', rooms: [], pins: [], links: [] },
          { id: 'outside', name: 'Outside', rooms: [], pins: [], links: [] },
        ],
      };
    editing = true;
    history = [];
    canvas.classList.add('fp-editing');
    status('');
    render();
  };
  byId('fp-save').onclick = async () => {
    busy = true;
    render();
    try {
      const saved = await post('/floor-plan', { revision, layout });
      revision = saved.revision;
      layout = saved.layout;
      editing = false;
      canvas.classList.remove('fp-editing');
      tool = null;
      history = [];
      status('Layout saved.');
    } catch (e) {
      status(e.message);
    } finally {
      busy = false;
      render();
    }
  };
  byId('fp-cancel').onclick = async () => {
    try {
      busy = true;
      render();
      const record = await api('/floor-plan');
      layout = record.layout;
      revision = record.revision;
      editing = false;
      canvas.classList.remove('fp-editing');
      history = [];
      tool = null;
      selected = '';
      status('');
    } catch (e) {
      status(e.message);
    } finally {
      busy = false;
      render();
    }
  };
  async function refresh() {
    if (loading || busy || editing || byId('floor-plan').hidden) return;
    loading = true;
    try {
      const [record, devices] = await Promise.all([
        api('/floor-plan'),
        api('/devices'),
      ]);
      if (editing || busy) return;
      // Preserve keyboard focus and open selectors while the snapshot is unchanged.
      if (
        layout &&
        revision === record.revision &&
        JSON.stringify(inventory) === JSON.stringify(devices)
      )
        return;
      layout = record.layout;
      revision = record.revision;
      inventory = devices;
      const focused = canvas.contains(document.activeElement)
        ? document.activeElement.closest('.fp-pin')?.dataset.id
        : null;
      render();
      if (focused)
        [...canvas.querySelectorAll('.fp-pin')]
          .find((b) => b.dataset.id === focused)
          ?.focus({ preventScroll: true });
    } catch (e) {
      status(e.message);
    } finally {
      loading = false;
    }
  }
  document.addEventListener('trygr-map-open', refresh);
  setInterval(() => {
    if (!document.hidden) void refresh();
  }, 5000);
})();
